use std::collections::HashSet;

use diesel::{
    prelude::*,
    sql_types::{BigInt, Bool, Integer},
};
use uuid::Uuid;

use crate::{
    errors::AppError,
    features::{
        identity::{avatars::AvatarService, dto::users::ChatSettings, user::load_chat_settings},
        inbox::dto::{
            conversations::ConversationRef,
            list_sync::{ListSyncResetReason as ResetReason, ListSyncResponse},
        },
        media::storage::MediaStore,
        notifications::preferences::{load_notification_defaults, NotificationDefaults},
    },
    metrics::ApiStages,
    schema::{list_sync_account as account, list_sync_meta as meta},
    services::{sync_cursor::CursorKey, sync_projection::check_projection},
};

use super::{
    cursor::{self, Key, Mode, Position, Revisions},
    projection::project,
};

const PAGE_SIZE: usize = 100;
const MAX_POSITION_KEYS: usize = 1000;

// Branch limits let each ordered account index stop early. The boundary is an
// immutable literal tuple, never a lookup of a previous page's mutable row.
const BASELINE_KEYS_SQL: &str = "SELECT chat_id, thread_root_id FROM (
    (SELECT gm.chat_id, 0::bigint AS thread_root_id
     FROM group_membership gm
     WHERE gm.uid = $1 AND (gm.chat_id, 0::bigint) > ($2, $3)
     ORDER BY gm.chat_id LIMIT $4)
    UNION ALL
    (SELECT ts.chat_id, ts.thread_root_id
     FROM thread_user_states ts
     JOIN LATERAL (
         SELECT 1 FROM group_membership gm
         WHERE gm.uid = ts.uid AND gm.chat_id = ts.chat_id LIMIT 1
     ) membership ON true
     JOIN LATERAL (
         SELECT 1 FROM messages root
         WHERE root.id = ts.thread_root_id AND root.chat_id = ts.chat_id
           AND root.reply_root_id IS NULL AND root.has_thread AND root.is_published LIMIT 1
     ) eligible ON true
     WHERE ts.uid = $1 AND ts.subscribed
       AND (ts.chat_id, ts.thread_root_id) > ($2, $3)
     ORDER BY ts.chat_id, ts.thread_root_id LIMIT $4)
) keys ORDER BY chat_id, thread_root_id LIMIT $4";

// Bound transfer in SQL before enrichment. MAX coalesces current stamps, not
// history. A chat identity stamp expands only the viewer's subscribed threads.
// Each shared lookup is parameterized by an account key and returns at most
// one primary-key row. The lateral bounds prevent a global shared-table scan
// when PostgreSQL estimates that an almost-empty position range is selective.
// The result cap still does not bound every account index entry inspected.
const SHARED_KEYS_SQL: &str =
    "SELECT chat_id, thread_root_id, max(position) AS position, true AS full_projection FROM (
    SELECT s.chat_id, s.thread_root_id, s.seq AS position
    FROM group_membership gm
    JOIN LATERAL (
        SELECT s.chat_id, s.thread_root_id, s.seq FROM list_sync_shared s
        WHERE s.chat_id = gm.chat_id AND s.thread_root_id = 0
          AND s.seq > $2 AND s.seq <= $3 LIMIT 1
    ) s ON true
    WHERE gm.uid = $1
    UNION ALL
    SELECT s.chat_id, s.thread_root_id, s.seq
    FROM thread_user_states ts
    JOIN group_membership gm ON gm.uid = ts.uid AND gm.chat_id = ts.chat_id
    JOIN LATERAL (
        SELECT s.chat_id, s.thread_root_id, s.seq FROM list_sync_shared s
        WHERE s.chat_id = ts.chat_id AND s.thread_root_id = ts.thread_root_id
          AND s.seq > $2 AND s.seq <= $3 LIMIT 1
    ) s ON true
    WHERE ts.uid = $1 AND ts.subscribed
    UNION ALL
    SELECT ts.chat_id, ts.thread_root_id, s.identity_seq
    FROM thread_user_states ts
    JOIN group_membership gm ON gm.uid = ts.uid AND gm.chat_id = ts.chat_id
    JOIN LATERAL (
        SELECT s.identity_seq FROM list_sync_shared s
        WHERE s.chat_id = ts.chat_id AND s.thread_root_id = 0
          AND s.identity_seq > $2 AND s.identity_seq <= $3 LIMIT 1
    ) s ON true
    WHERE ts.uid = $1 AND ts.subscribed
) changed GROUP BY chat_id, thread_root_id
ORDER BY position, chat_id, thread_root_id LIMIT $4";

// Replay an unserved full change at its own position, even if a later read
// or receipt moved the latest stamp. Waiting for seq could let a page advance
// past full_seq before seq moves beyond the pinned upper bound.
const PERSONAL_KEYS_SQL: &str = "SELECT chat_id, thread_root_id,
    CASE WHEN full_seq > $2 THEN full_seq ELSE seq END AS position,
    full_seq > $2 AS full_projection
FROM list_sync_personal
WHERE uid = $1 AND seq > $2 AND (seq <= $3 OR (full_seq > $2 AND full_seq <= $3))
ORDER BY position, chat_id, thread_root_id LIMIT $4";

#[derive(QueryableByName)]
struct Candidate {
    #[diesel(embed)]
    key: Key,
    #[diesel(sql_type = BigInt)]
    position: i64,
    #[diesel(sql_type = Bool)]
    full_projection: bool,
}

#[derive(Default)]
struct PageKeys {
    scopes: Vec<ConversationRef>,
    lightweight: HashSet<ConversationRef>,
}

pub(crate) struct Reader<'a> {
    pub key: &'a CursorKey,
    pub media: &'a MediaStore,
    pub avatars: &'a AvatarService,
    pub stages: ApiStages<'a>,
}

impl Reader<'_> {
    pub(crate) fn difference(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        cursor: Option<&str>,
    ) -> Result<ListSyncResponse, AppError> {
        self.difference_with_limit(conn, uid, cursor, PAGE_SIZE)
    }

    pub(super) fn difference_with_limit(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ListSyncResponse, AppError> {
        conn.build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| {
                let response = self.read_page(conn, uid, cursor, limit)?;
                check_projection(conn)?;
                Ok(response)
            })
    }

    /// Enumerate a baseline or replay changes up to pinned shared and personal
    /// heads. Project the selected scopes from the same snapshot as the cursor.
    fn read_page(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        token: Option<&str>,
        limit: usize,
    ) -> Result<ListSyncResponse, AppError> {
        let phase = self.stages.start("settings");
        let settings = load_chat_settings(conn, uid)?;
        let defaults = load_notification_defaults(conn, uid)?;
        let (epoch, shared): (Uuid, i64) = meta::table
            .filter(meta::singleton.eq(true))
            .select((meta::epoch, meta::head))
            .first(conn)?;
        let (personal, reset_after, retained_after) = account::table
            .find(uid)
            .select((account::head, account::reset_after, account::retained_after))
            .first::<(i64, i64, i64)>(conn)
            .optional()?
            .unwrap_or_default();
        drop(phase);
        let current = Position {
            e: epoch,
            u: uid,
            at: Revisions { shared, personal },
            mode: Mode::Delta { upper: None },
        };
        let mut response = Self::empty(settings, defaults, current.at);
        let from = match cursor::validate(self.key, current, retained_after, reset_after, token) {
            Ok(from) => from,
            Err(reason) => return Ok(self.reset(current, response, reason)),
        };
        let phase = self.stages.start("keys");
        let keys = match from.mode {
            Mode::Baseline { last } => {
                let last = last.unwrap_or(Key {
                    chat_id: 0,
                    thread_root_id: 0,
                });
                let mut keys = diesel::sql_query(BASELINE_KEYS_SQL)
                    .bind::<Integer, _>(uid)
                    .bind::<BigInt, _>(last.chat_id)
                    .bind::<BigInt, _>(last.thread_root_id)
                    .bind::<BigInt, _>((limit + 1) as i64)
                    .load::<Key>(conn)?;
                let more = keys.len() > limit;
                keys.truncate(limit);
                let next = if more {
                    Mode::Baseline {
                        last: keys.last().copied(),
                    }
                } else {
                    Mode::Delta { upper: None }
                };
                response.cursor = self.key.encode(&Position { mode: next, ..from });
                // Finishing enumeration is not catch-up. Always replay from its
                // original heads, including an empty final baseline page.
                response.complete = false;
                PageKeys {
                    scopes: keys.into_iter().map(ConversationRef::from).collect(),
                    lightweight: HashSet::new(),
                }
            }
            Mode::Delta { upper } => {
                // A busy shared stream must not starve personal replay. Retain
                // this snapshot's two bounds until both tracks have drained.
                let upper = upper.unwrap_or(current.at);
                let mut next = from;
                let mut keys = PageKeys::default();
                for (sql, after, through) in [
                    (SHARED_KEYS_SQL, &mut next.at.shared, upper.shared),
                    (PERSONAL_KEYS_SQL, &mut next.at.personal, upper.personal),
                ] {
                    if *after == through {
                        continue;
                    }
                    let candidates = diesel::sql_query(sql)
                        .bind::<Integer, _>(uid)
                        .bind::<BigInt, _>(*after)
                        .bind::<BigInt, _>(through)
                        .bind::<BigInt, _>((MAX_POSITION_KEYS + 1) as i64)
                        .load::<Candidate>(conn)?;
                    if let Err(reason) = append_domain(&mut keys, candidates, after, through, limit)
                    {
                        return Ok(self.reset(current, response, reason));
                    }
                    if *after < through || keys.scopes.len() >= limit {
                        break;
                    }
                }
                next.mode = Mode::Delta {
                    upper: (next.at != upper).then_some(upper),
                };
                // Stamps moved beyond the run's bounds remain eligible in the
                // next run, even when this run reports completion.
                response.complete = next.at == upper;
                response.cursor = self.key.encode(&next);
                keys
            }
        };
        drop(phase);
        if !keys.scopes.is_empty() {
            let _phase = self.stages.start("projection");
            let projection = project(
                conn,
                uid,
                &keys.scopes,
                &keys.lightweight,
                settings,
                self.media,
                self.avatars,
            )?;
            response.chats = projection.chats;
            response.threads = projection.threads;
            response.unread_states = projection.unread_states;
            response.removed = projection.removed;
        }
        Ok(response)
    }

    fn empty(
        settings: ChatSettings,
        defaults: NotificationDefaults,
        revisions: Revisions,
    ) -> ListSyncResponse {
        ListSyncResponse {
            cursor: String::new(),
            complete: true,
            reset: None,
            chat_settings: settings,
            notification_settings: defaults.into(),
            shared_revision: revisions.shared,
            personal_revision: revisions.personal,
            chats: Vec::new(),
            threads: Vec::new(),
            unread_states: Vec::new(),
            removed: Vec::new(),
        }
    }

    fn reset(
        &self,
        current: Position,
        mut response: ListSyncResponse,
        reason: ResetReason,
    ) -> ListSyncResponse {
        response.cursor = self.key.encode(&Position {
            mode: Mode::Baseline { last: None },
            ..current
        });
        response.complete = false;
        response.reset = Some(reason);
        response
    }
}

/// Merge one change stream into the page without splitting a commit or
/// advancing past an unserved position. Full shared changes take precedence.
fn append_domain(
    keys: &mut PageKeys,
    candidates: Vec<Candidate>,
    after: &mut i64,
    through: i64,
    limit: usize,
) -> Result<(), ResetReason> {
    // Shared changes are assembled first and always project in full.
    let seen = (!keys.scopes.is_empty() && !candidates.is_empty())
        .then(|| keys.scopes.iter().copied().collect::<HashSet<_>>());
    let mut count = 0;
    let mut len = keys.scopes.len();
    for group in candidates.chunk_by(|a, b| a.position == b.position) {
        let added = seen.as_ref().map_or(group.len(), |seen| {
            group
                .iter()
                .filter(|row| !seen.contains(&ConversationRef::from(row.key)))
                .count()
        });
        if len == 0 && group.len() > MAX_POSITION_KEYS {
            return Err(ResetReason::TooLarge);
        }
        if len > 0 && len + added > limit {
            break;
        }
        count += group.len();
        len += added;
        if len >= limit {
            break;
        }
    }
    if count == candidates.len() {
        *after = through;
    } else if count > 0 {
        *after = candidates[count - 1].position;
    }
    for candidate in candidates.into_iter().take(count) {
        let scope = candidate.key.into();
        if seen.as_ref().is_some_and(|seen| seen.contains(&scope)) {
            continue;
        }
        keys.scopes.push(scope);
        if !candidate.full_projection {
            keys.lightweight.insert(scope);
        }
    }
    Ok(())
}
