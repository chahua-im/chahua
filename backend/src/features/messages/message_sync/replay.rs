use std::{collections::HashMap, sync::Arc};

use chrono::{DateTime, Utc};
use diesel::{prelude::*, sql_types::Bool};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    errors::AppError,
    features::{
        identity::{avatars::AvatarService, user::load_chat_viewer},
        media::storage::MediaStore,
        messages::{
            core::{hydrate_messages, HydrationMode},
            dto::message_sync::{
                MessageSyncChange as Change, MessageSyncResetReason as ResetReason,
            },
            message_visibility::MessageVisibility,
        },
    },
    models::{GroupKind, GroupRole, MembershipMessageVisibility},
    schema::{
        group_membership as gm, groups, message_sync_change as change, message_sync_head as head,
        message_sync_meta as meta, user_extra,
    },
    services::{sync_cursor::CursorKey, sync_projection::check_projection},
    state::DbPool,
};

use super::cursor::Position;

const REPLAY_LIMIT: i64 = 1024;

diesel::define_sql_function! {
    #[aggregate]
    fn bool_or(value: Bool) -> Bool;
}

#[derive(Clone)]
pub struct ReplayService {
    pub(super) pool: DbPool,
    pub(super) media: MediaStore,
    pub(super) avatars: Arc<AvatarService>,
    pub(super) key: CursorKey,
    // Each SyncDriver owns its own clone. Never enable activity on the shared service.
    pub(super) discovery_chat: Option<i64>,
}

#[derive(Debug)]
pub(crate) enum Advance {
    Revoked,
    Reset {
        cursor: String,
        reason: ResetReason,
        messages_unchanged: bool,
    },
    Unchanged,
    Batch {
        to: String,
        changes: Vec<Change>,
    },
}

pub(super) enum ResumeCheck {
    Complete(Advance),
    Replay,
}

fn fingerprint(
    joined_at: DateTime<Utc>,
    created_at: DateTime<Utc>,
    role: GroupRole,
    policy: MembershipMessageVisibility,
    show_membership_messages: bool,
    kind: GroupKind,
) -> [u8; 16] {
    // A DM remains readable between friendships. Only group re-entry changes access.
    let access_since = if kind == GroupKind::Dm {
        created_at
    } else {
        joined_at
    };
    // Only the resulting timeline visibility affects replay. Keep the original
    // tuple encoding for existing default-policy member and DM checkpoints.
    let visible = kind == GroupKind::Dm || (show_membership_messages && policy.allows(Some(&role)));
    let bytes = serde_json::to_vec(&(
        access_since.timestamp_micros(),
        GroupRole::Member,
        MembershipMessageVisibility::Members,
        visible,
        kind,
    ))
    .expect("chat visibility fingerprint is serializable");
    Sha256::digest(bytes)[..16].try_into().unwrap()
}

impl ReplayService {
    pub(crate) fn new(
        pool: DbPool,
        media: MediaStore,
        avatars: Arc<AvatarService>,
        jwt_signing_key: &[u8],
    ) -> Self {
        Self {
            pool,
            media,
            avatars,
            discovery_chat: None,
            key: CursorKey::new(jwt_signing_key, b"chahua.message-sync.cursor.v1"),
        }
    }

    pub(crate) async fn advance(
        &self,
        uid: i32,
        chat_id: i64,
        cursor: Option<String>,
    ) -> Result<Advance, AppError> {
        self.snapshot(move |service, conn| {
            service.advance_in_snapshot(conn, uid, chat_id, cursor.as_deref())
        })
        .await
    }

    pub(super) async fn snapshot<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&Self, &mut PgConnection) -> Result<T, AppError> + Send + 'static,
    ) -> Result<T, AppError> {
        let service = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = service.pool.get()?;
            conn.build_transaction()
                .read_only()
                .repeatable_read()
                .run(|conn| operation(&service, conn))
        })
        .await
        .map_err(|error| {
            tracing::error!(?error, "message sync database worker failed");
            AppError::Internal("Message sync database worker failed")
        })?
    }

    /// Check only metadata here. Never hold a connection while sending frames
    /// or buffer a batch of fully hydrated message histories.
    pub(super) fn resume_positions(
        conn: &mut PgConnection,
        uid: i32,
        ids: &[i64],
    ) -> QueryResult<HashMap<i64, (Position, i64)>> {
        let (epoch, show) = meta::table
            .left_join(user_extra::table.on(user_extra::uid.eq(uid)))
            .filter(meta::singleton.eq(true))
            .select((meta::epoch, user_extra::show_membership_messages.nullable()))
            .first::<(Uuid, Option<bool>)>(conn)?;
        let heads: HashMap<_, _> = head::table
            .filter(head::chat_id.eq_any(ids))
            .select((head::chat_id, (head::head, head::retained_after)))
            .load::<(i64, (i64, i64))>(conn)?
            .into_iter()
            .collect();
        let members = gm::table
            .inner_join(groups::table)
            .filter(gm::uid.eq(uid))
            .filter(gm::chat_id.eq_any(ids))
            .select((
                gm::chat_id,
                gm::joined_at,
                groups::created_at,
                gm::role,
                groups::membership_message_visibility,
                groups::kind,
            ))
            .load::<(
                i64,
                DateTime<Utc>,
                DateTime<Utc>,
                GroupRole,
                MembershipMessageVisibility,
                GroupKind,
            )>(conn)?;
        Ok(members
            .into_iter()
            .map(|(chat_id, joined, created, role, policy, kind)| {
                let (h, retained) = heads.get(&chat_id).copied().unwrap_or_default();
                let position = Position {
                    e: epoch,
                    u: uid,
                    c: chat_id,
                    h,
                    f: fingerprint(joined, created, role, policy, show.unwrap_or(true), kind),
                };
                (chat_id, (position, retained))
            })
            .collect())
    }

    pub(super) fn resume_check(
        &self,
        current: Option<&(Position, i64)>,
        cursor: Option<&str>,
    ) -> ResumeCheck {
        let Some((position, retained)) = current else {
            return ResumeCheck::Complete(Advance::Revoked);
        };
        match check_position(&self.key, position, *retained, cursor) {
            Err(reset) => ResumeCheck::Complete(reset),
            Ok(from) if from == position.h => ResumeCheck::Complete(Advance::Unchanged),
            Ok(_) => ResumeCheck::Replay,
        }
    }

    pub(super) fn advance_in_snapshot(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        cursor: Option<&str>,
    ) -> Result<Advance, AppError> {
        let Some(viewer) = load_chat_viewer(conn, uid, chat_id)? else {
            return Ok(Advance::Revoked);
        };
        let (Some(joined_at), Some(role)) = (viewer.joined_at, viewer.role) else {
            return Ok(Advance::Revoked);
        };
        let visibility = MessageVisibility {
            kind: viewer.kind,
            show_membership_messages: viewer.settings.show_membership_messages,
            can_view_membership_messages: viewer.policy.can_view,
        };
        let (epoch, head, retained_after): (Uuid, Option<i64>, Option<i64>) = meta::table
            .left_join(head::table.on(head::chat_id.eq(chat_id)))
            .filter(meta::singleton.eq(true))
            .select((
                meta::epoch,
                head::head.nullable(),
                head::retained_after.nullable(),
            ))
            .first(conn)?;
        let head = head.unwrap_or(0);
        let position = Position {
            e: epoch,
            u: uid,
            c: chat_id,
            h: head,
            f: fingerprint(
                joined_at,
                viewer.created_at,
                role,
                viewer.policy.visibility,
                visibility.show_membership_messages,
                visibility.kind,
            ),
        };
        let from = match check_position(&self.key, &position, retained_after.unwrap_or(0), cursor) {
            Ok(from) => from,
            Err(reset) => return Ok(reset),
        };
        if from == head {
            return Ok(Advance::Unchanged);
        }
        let changed: Vec<(i64, bool)> = change::table
            .filter(change::chat_id.eq(chat_id))
            .filter(change::seq.gt(from).and(change::seq.le(head)))
            .group_by(change::message_id)
            .select((change::message_id, bool_or(change::created)))
            .order(change::message_id.asc())
            .limit(REPLAY_LIMIT + 1)
            .load(conn)?;
        if changed.len() > REPLAY_LIMIT as usize {
            return Ok(Advance::Reset {
                cursor: self.key.encode(&position),
                reason: ResetReason::TooLarge,
                messages_unchanged: false,
            });
        }
        let rows =
            visibility.replay_rows(conn, chat_id, changed.iter().map(|entry| entry.0).collect())?;
        let mut changed = changed.into_iter().peekable();
        let mut changes = Vec::with_capacity(rows.len());
        let mut upserts = Vec::new();
        let mut appeared = Vec::new();
        for (row, visible) in rows {
            while changed.peek().is_some_and(|entry| entry.0 < row.id) {
                changed.next();
            }
            let (_, created) = changed
                .next()
                .expect("projected row was selected by change ID");
            if visible {
                appeared.push(created);
                upserts.push(row);
            } else {
                changes.push(Change::Delete {
                    message_id: row.id,
                    thread_root_id: row.reply_root_id,
                });
            }
        }
        if !upserts.is_empty() {
            let mode = if self.discovery_chat == Some(chat_id) && viewer.kind == GroupKind::Group {
                HydrationMode::Discovery
            } else {
                HydrationMode::Conversation
            };
            let projected = futures::executor::block_on(hydrate_messages(
                conn,
                upserts,
                &self.media,
                &self.avatars,
                uid,
                None,
                mode,
            ))?;
            check_projection(conn)?;
            changes.extend(
                projected
                    .into_iter()
                    .zip(appeared)
                    .map(|(message, appeared)| Change::Upsert {
                        message: Box::new(message),
                        appeared,
                    }),
            );
        }
        Ok(Advance::Batch {
            to: self.key.encode(&position),
            changes,
        })
    }
}

fn check_position(
    key: &CursorKey,
    now: &Position,
    retained_after: i64,
    cursor: Option<&str>,
) -> Result<i64, Advance> {
    let reset = |reason| Advance::Reset {
        cursor: key.encode(now),
        reason,
        messages_unchanged: false,
    };
    let token = cursor.ok_or_else(|| reset(ResetReason::NoBaseline))?;
    let from: Position = key
        .decode(token)
        .ok_or_else(|| reset(ResetReason::InvalidCursor))?;
    if from.e != now.e {
        return Err(reset(ResetReason::EpochChanged));
    }
    if from.u != now.u || from.c != now.c || !(0..=now.h).contains(&from.h) {
        return Err(reset(ResetReason::InvalidCursor));
    }
    if from.f != now.f {
        return Err(Advance::Reset {
            cursor: key.encode(now),
            reason: ResetReason::VisibilityChanged,
            messages_unchanged: from.h == now.h,
        });
    }
    if from.h < retained_after {
        return Err(reset(ResetReason::Expired));
    }
    if now.h - from.h > REPLAY_LIMIT {
        return Err(reset(ResetReason::TooLarge));
    }
    Ok(from.h)
}
