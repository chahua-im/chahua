use std::collections::HashSet;

use chrono::{DateTime, Utc};
use diesel::{
    prelude::*,
    sql_types::{BigInt, Integer},
};
use uuid::Uuid;

use crate::{
    dto::{
        list_sync::{ListSyncRemoval, ListSyncResetReason as ResetReason, ListSyncResponse},
        users::ChatSettings,
    },
    errors::AppError,
    metrics::ApiStages,
    schema::{list_sync_account as account, list_sync_meta as meta},
    services::{
        api::{chats::build_chat_list_items, threads::build_thread_list_items},
        avatars::AvatarService,
        chat_list::load_chat_rows_by_ids,
        media::MediaStore,
        messages::attach_metadata,
        notification_preferences::{load_notification_defaults, NotificationDefaults},
        sync_cursor::CursorKey,
        sync_projection::check_projection,
        threads::load_thread_rows_by_roots,
        unread::UnreadService,
        user::load_chat_settings,
    },
};

use super::cursor::{self, Key, Mode, Position, Revisions};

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
const SHARED_KEYS_SQL: &str = "SELECT chat_id, thread_root_id, max(position) AS position FROM (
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

// The legacy projection includes receipt-only updates as well as full changes.
const PERSONAL_KEYS_SQL: &str = "SELECT chat_id, thread_root_id, seq AS position
FROM list_sync_personal WHERE uid = $1 AND seq > $2 AND seq <= $3
ORDER BY seq, chat_id, thread_root_id LIMIT $4";

#[derive(QueryableByName)]
struct Candidate {
    #[diesel(embed)]
    key: Key,
    #[diesel(sql_type = BigInt)]
    position: i64,
}

pub(crate) struct Reader<'a> {
    pub key: &'a CursorKey,
    pub unread: &'a UnreadService,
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
        let now = Utc::now();
        conn.build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| {
                let response = self.read_page(conn, uid, cursor, limit, now)?;
                // All exit paths, including resets and empty pages, must reject a
                // transaction poisoned by a legacy projection's swallowed SQL error.
                check_projection(conn)?;
                Ok(response)
            })
    }

    fn read_page(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        token: Option<&str>,
        limit: usize,
        now: DateTime<Utc>,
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
        let mut response = Self::empty(settings, defaults);
        let from = match cursor::validate(self.key, current, retained_after, reset_after, token) {
            Ok(from) => from,
            Err(reason) => return Ok(self.reset(current, settings, defaults, reason)),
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
                keys
            }
            Mode::Delta { upper } => {
                // A busy shared stream must not starve personal replay. Retain
                // this snapshot's two bounds until both tracks have drained.
                let upper = upper.unwrap_or(current.at);
                let mut next = from;
                let mut keys = Vec::new();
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
                        return Ok(self.reset(current, settings, defaults, reason));
                    }
                    if *after < through || keys.len() >= limit {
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
        self.project(conn, uid, &keys, settings, defaults, now, &mut response)?;
        Ok(response)
    }

    fn empty(settings: ChatSettings, defaults: NotificationDefaults) -> ListSyncResponse {
        ListSyncResponse {
            cursor: String::new(),
            complete: true,
            reset: None,
            chat_settings: settings,
            notification_settings: defaults.into(),
            chats: Vec::new(),
            threads: Vec::new(),
            latest_messages: Vec::new(),
            removed: Vec::new(),
        }
    }

    fn reset(
        &self,
        current: Position,
        settings: ChatSettings,
        defaults: NotificationDefaults,
        reason: ResetReason,
    ) -> ListSyncResponse {
        let mut response = Self::empty(settings, defaults);
        response.cursor = self.key.encode(&Position {
            mode: Mode::Baseline { last: None },
            ..current
        });
        response.complete = false;
        response.reset = Some(reason);
        response
    }

    #[allow(clippy::too_many_arguments)]
    fn project(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        keys: &[Key],
        settings: ChatSettings,
        defaults: NotificationDefaults,
        now: DateTime<Utc>,
        response: &mut ListSyncResponse,
    ) -> Result<(), AppError> {
        if keys.is_empty() {
            return Ok(());
        }
        let phase = self.stages.start("projection");
        let mut chat_ids = Vec::new();
        let mut root_ids = Vec::new();
        for key in keys {
            if key.thread_root_id == 0 {
                chat_ids.push(key.chat_id);
            } else {
                root_ids.push(key.thread_root_id);
            }
        }
        let rows = load_chat_rows_by_ids(conn, uid, &chat_ids, !settings.show_membership_messages)?;
        // Both representations use the same visible tail from this snapshot.
        let latest = rows
            .iter()
            .filter_map(|row| row.last_message.clone())
            .collect::<Vec<_>>();
        if !latest.is_empty() {
            response.latest_messages = futures::executor::block_on(attach_metadata(
                conn,
                latest,
                self.media,
                self.avatars,
                uid,
            ))?;
        }
        let pin_targets = response
            .latest_messages
            .iter()
            .filter_map(|message| {
                Some((message.id, message.pin_target_preview.as_deref()?.clone()))
            })
            .collect();
        response.chats = build_chat_list_items(
            rows,
            pin_targets,
            uid,
            settings,
            defaults,
            now,
            conn,
            self.unread,
            self.media,
            self.avatars,
            self.stages,
        )?;
        let rows = load_thread_rows_by_roots(conn, uid, &root_ids)?;
        response.threads =
            build_thread_list_items(conn, rows, false, uid, self.media, self.avatars)?.threads;
        let visible: HashSet<Key> = response
            .chats
            .iter()
            .map(|chat| Key {
                chat_id: chat.id,
                thread_root_id: 0,
            })
            .chain(response.threads.iter().map(|thread| Key {
                chat_id: thread.chat_id,
                thread_root_id: thread.thread_root_message.id,
            }))
            .collect();
        response.removed = keys
            .iter()
            .filter(|key| !visible.contains(key))
            .map(|key| ListSyncRemoval {
                chat_id: key.chat_id,
                thread_id: (key.thread_root_id != 0).then_some(key.thread_root_id),
            })
            .collect();
        drop(phase);
        Ok(())
    }
}

fn append_domain(
    keys: &mut Vec<Key>,
    candidates: Vec<Candidate>,
    after: &mut i64,
    through: i64,
    limit: usize,
) -> Result<(), ResetReason> {
    let seen = (!keys.is_empty() && !candidates.is_empty())
        .then(|| keys.iter().copied().collect::<HashSet<_>>());
    let is_new = |candidate: &Candidate| {
        !seen
            .as_ref()
            .is_some_and(|seen| seen.contains(&candidate.key))
    };
    let mut count = 0;
    let mut len = keys.len();
    for group in candidates.chunk_by(|a, b| a.position == b.position) {
        let added = seen.as_ref().map_or(group.len(), |_| {
            group.iter().filter(|row| is_new(row)).count()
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
    keys.extend(
        candidates
            .into_iter()
            .take(count)
            .filter(is_new)
            .map(|candidate| candidate.key),
    );
    Ok(())
}
