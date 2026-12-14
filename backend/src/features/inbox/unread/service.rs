//! Legacy numeric unread counts and jump navigation.

use std::collections::HashMap;

use super::activity::{self, Probe};
use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::result::Error as DieselError;
use diesel::sql_query;
use diesel::PgConnection;

use crate::constants::MAX_UNREAD_COUNT;
use crate::features::inbox::dto::conversations::ConversationRef;
use crate::features::notifications::preferences::{
    load_notification_defaults, ChatNotificationSetting,
};
use crate::models::GroupKind;
use crate::schema::{group_membership, groups, thread_user_states};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChatUnreadMembership {
    pub chat_id: i64,
    pub last_read_message_id: Option<i64>,
    pub archived: bool,
    pub is_muted: bool,
    pub hide_membership_messages: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnreadSummaryCounts {
    pub unread_count: i64,
    pub archived_unread_count: i64,
    pub unread_chat_count: i64,
    pub archived_unread_chat_count: i64,
}

#[derive(Default)]
pub struct UnreadService;

fn membership_probe(membership: &ChatUnreadMembership) -> Probe {
    Probe {
        uid: 0,
        conversation: ConversationRef {
            chat_id: membership.chat_id,
            thread_id: None,
        },
        last_read_message_id: membership.last_read_message_id,
        reactions_read_at: None,
        hide_membership_messages: membership.hide_membership_messages,
        count_messages: true,
        check_mentions: false,
    }
}

#[derive(diesel::QueryableByName)]
struct UnreadMentionCountRow {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    chat_id: i64,
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    mention_count: i64,
}

#[derive(diesel::QueryableByName)]
struct UnreadReactionCountRow {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    chat_id: i64,
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    reaction_count: i64,
}

#[derive(diesel::QueryableByName)]
struct ReactionTotalRow {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    reaction_count: i64,
}

/// Shared filter for the unread-reaction queries: reactions on the user's
/// non-deleted, published messages in one chat, excluding self-reactions.
/// `$1` = uid, `$2` = chat id.
const UNREAD_REACTIONS_FILTER: &str = "FROM message_reactions mr
    JOIN messages m ON m.id = mr.message_id
    WHERE mr.message_author_uid = $1
      AND mr.user_uid <> $1
      AND mr.chat_id = $2
      AND m.deleted_at IS NULL
      AND m.is_published = TRUE";

/// Main-scope tail (reactions on top-level messages), cursor from the chat
/// membership row.
const UNREAD_REACTIONS_MAIN_TAIL: &str = "AND mr.thread_id IS NULL
    AND mr.created_at > COALESCE((
        SELECT gm.last_reactions_read_at
        FROM group_membership gm
        WHERE gm.chat_id = $2 AND gm.uid = $1
    ), '-infinity'::timestamptz)";

/// Thread-scope tail (reactions on the user's messages in thread `$3`),
/// cursor from the per-thread user state row.
const UNREAD_REACTIONS_THREAD_TAIL: &str = "AND mr.thread_id = $3
    AND mr.created_at > COALESCE((
        SELECT tus.last_reactions_read_at
        FROM thread_user_states tus
        WHERE tus.chat_id = $2 AND tus.thread_root_id = $3 AND tus.uid = $1
    ), '-infinity'::timestamptz)";

#[derive(diesel::QueryableByName)]
struct UnreadReactionIdRow {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    message_id: i64,
}

#[derive(diesel::QueryableByName)]
struct MentionScopeCount {
    #[diesel(sql_type = crate::schema::sql_types::GroupKind)]
    kind: crate::models::GroupKind,
    #[diesel(sql_type = diesel::sql_types::Bool)]
    archived: bool,
    #[diesel(sql_type = diesel::sql_types::Bool)]
    is_thread: bool,
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    count: i64,
}

fn mention_summary(
    rows: Vec<MentionScopeCount>,
) -> (
    i64,
    crate::features::inbox::dto::chats::MentionBadges,
    crate::features::inbox::dto::chats::MentionBadges,
) {
    let mut active = crate::features::inbox::dto::chats::MentionBadges::default();
    let mut archived = crate::features::inbox::dto::chats::MentionBadges::default();
    let mut total: i64 = 0;
    for row in rows {
        total = total.saturating_add(row.count).min(MAX_UNREAD_COUNT);
        let badges = if row.archived {
            &mut archived
        } else {
            &mut active
        };
        if row.is_thread {
            badges.threads |= row.count > 0;
        } else {
            match row.kind {
                crate::models::GroupKind::Group => badges.groups |= row.count > 0,
                crate::models::GroupKind::Dm => badges.friends |= row.count > 0,
            }
        }
    }
    (total, active, archived)
}

impl UnreadService {
    pub fn new() -> Self {
        Self
    }

    /// Counts visible top-level messages newer than this chat cursor.
    pub(in crate::features) fn count_chat_unread(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        last_read_message_id: Option<i64>,
    ) -> Result<i64, DieselError> {
        let hide_membership_messages =
            crate::features::messages::system_messages::load_membership_message_filter(
                conn, uid, chat_id,
            )?;
        let probe = Probe {
            uid,
            conversation: ConversationRef {
                chat_id,
                thread_id: None,
            },
            last_read_message_id,
            reactions_read_at: None,
            hide_membership_messages,
            count_messages: true,
            check_mentions: false,
        };
        Ok(activity::messages(conn, &[probe], MAX_UNREAD_COUNT)?[0])
    }

    pub(in crate::features) fn count_membership_unreads(
        &self,
        conn: &mut PgConnection,
        memberships: &[ChatUnreadMembership],
    ) -> Result<HashMap<i64, i64>, DieselError> {
        let probes = memberships.iter().map(membership_probe).collect::<Vec<_>>();
        let counts = activity::messages(conn, &probes, MAX_UNREAD_COUNT)?;
        Ok(memberships
            .iter()
            .zip(counts)
            .map(|(membership, count)| (membership.chat_id, count))
            .collect())
    }

    pub(in crate::features) fn count_user_unread_summary(
        &self,
        conn: &mut PgConnection,
        uid: i32,
    ) -> Result<UnreadSummaryCounts, DieselError> {
        let memberships = Self::load_user_chat_memberships(conn, uid)?;
        self.count_membership_unread_summary(conn, &memberships)
    }

    /// Per-chat unread @mention counts (main scope, non-thread messages) for a user.
    ///
    /// Unlike `unread_count`, mention counts deliberately include muted (and archived)
    /// chats: a mention is a direct call-out that pierces mute and lights the global
    /// mention badge.
    pub(in crate::features) fn count_chat_unread_mentions_for_memberships(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        memberships: &[ChatUnreadMembership],
    ) -> Result<HashMap<i64, i64>, DieselError> {
        if memberships.is_empty() {
            return Ok(HashMap::new());
        }
        // LATERAL keeps each probe within the existing mention cursor index.
        let rows = sql_query(
            "SELECT gm.chat_id, counts.mention_count
             FROM group_membership gm
             CROSS JOIN LATERAL (
                 SELECT COUNT(*)::BIGINT AS mention_count FROM (
                     SELECT 1 FROM message_mentions mm
                     WHERE mm.mentioned_uid = gm.uid AND mm.chat_id = gm.chat_id
                       AND mm.thread_root_id IS NULL
                       AND mm.message_id > COALESCE(gm.last_read_message_id, 0)
                     ORDER BY mm.thread_root_id, mm.message_id LIMIT $3
                 ) unread
             ) counts
             WHERE gm.uid = $1 AND gm.chat_id = ANY($2) AND counts.mention_count > 0",
        )
        .bind::<diesel::sql_types::Integer, _>(uid)
        .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(
            memberships.iter().map(|m| m.chat_id).collect::<Vec<_>>(),
        )
        .bind::<diesel::sql_types::BigInt, _>(MAX_UNREAD_COUNT)
        .load::<UnreadMentionCountRow>(conn)?;
        Ok(rows
            .into_iter()
            .map(|r| (r.chat_id, r.mention_count))
            .collect())
    }

    /// Full category presence, independent of list pagination. Raw SQL keeps each
    /// scope's LATERAL range seek parameterized by its membership/thread cursor:
    /// message_mentions_unread_idx (mentioned_uid, chat_id, thread_root_id,
    /// message_id) skips read history, and the inner LIMIT bounds work before
    /// COUNT. Per-scope caps preserve the capped total without hiding categories.
    /// Keep thread_root_id in ORDER BY even for IS NULL to align index ordering.
    pub(in crate::features) fn count_user_mention_summary(
        &self,
        conn: &mut PgConnection,
        uid: i32,
    ) -> Result<
        (
            i64,
            crate::features::inbox::dto::chats::MentionBadges,
            crate::features::inbox::dto::chats::MentionBadges,
        ),
        DieselError,
    > {
        let rows = sql_query(
            "SELECT kind, archived, is_thread, SUM(count)::BIGINT AS count
             FROM (
                 SELECT g.kind, gm.archived, FALSE AS is_thread, mentions.count
                 FROM group_membership gm
                 JOIN groups g ON g.id = gm.chat_id
                 CROSS JOIN LATERAL (
                     SELECT COUNT(*)::BIGINT AS count
                     FROM (
                         SELECT 1
                         FROM message_mentions mm
                         WHERE mm.mentioned_uid = gm.uid
                           AND mm.chat_id = gm.chat_id
                           AND mm.thread_root_id IS NULL
                           AND mm.message_id > COALESCE(gm.last_read_message_id, 0)
                         ORDER BY mm.thread_root_id, mm.message_id
                         LIMIT $2
                     ) unread
                 ) mentions
                 WHERE gm.uid = $1
                 UNION ALL
                 SELECT g.kind, ts.archived, TRUE AS is_thread, mentions.count
                 FROM thread_user_states ts
                 JOIN group_membership gm ON gm.chat_id = ts.chat_id AND gm.uid = ts.uid
                 JOIN groups g ON g.id = ts.chat_id
                 JOIN messages root ON root.id = ts.thread_root_id
                 CROSS JOIN LATERAL (
                     SELECT COUNT(*)::BIGINT AS count
                     FROM (
                         SELECT 1
                         FROM message_mentions mm
                         WHERE mm.mentioned_uid = ts.uid
                           AND mm.chat_id = ts.chat_id
                           AND mm.thread_root_id = ts.thread_root_id
                           AND mm.message_id > COALESCE(ts.last_read_message_id, 0)
                         ORDER BY mm.thread_root_id, mm.message_id
                         LIMIT $2
                     ) unread
                 ) mentions
                 WHERE ts.uid = $1 AND ts.subscribed = TRUE
                   AND root.reply_root_id IS NULL
                   AND root.has_thread = TRUE AND root.is_published = TRUE
             ) scopes
             GROUP BY kind, archived, is_thread",
        )
        .bind::<diesel::sql_types::Integer, _>(uid)
        .bind::<diesel::sql_types::BigInt, _>(MAX_UNREAD_COUNT)
        .load::<MentionScopeCount>(conn)?;
        Ok(mention_summary(rows))
    }

    /// Unread @mention count for a single chat, given the user's read pointer.
    ///
    /// `thread_root_id`: `None` counts main-scope mentions (`thread_root_id IS NULL`);
    /// `Some(id)` counts thread-scope mentions. Mirrors `list_chat_unread_mentions`.
    /// Used by the per-chat unread endpoint, the chat mark-as-read response, and
    /// the thread mark-as-read response.
    pub(in crate::features) fn count_chat_unread_mentions(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        last_read_message_id: Option<i64>,
        thread_root_id: Option<i64>,
    ) -> Result<i64, DieselError> {
        use crate::schema::message_mentions::dsl as mm_dsl;
        let count: i64 = match thread_root_id {
            Some(thread_id) => mm_dsl::message_mentions
                .filter(mm_dsl::mentioned_uid.eq(uid))
                .filter(mm_dsl::chat_id.eq(chat_id))
                .filter(mm_dsl::thread_root_id.eq(thread_id))
                .filter(mm_dsl::message_id.gt(last_read_message_id.unwrap_or(0)))
                .count()
                .get_result(conn)?,
            None => mm_dsl::message_mentions
                .filter(mm_dsl::mentioned_uid.eq(uid))
                .filter(mm_dsl::chat_id.eq(chat_id))
                .filter(mm_dsl::thread_root_id.is_null())
                .filter(mm_dsl::message_id.gt(last_read_message_id.unwrap_or(0)))
                .count()
                .get_result(conn)?,
        };
        Ok(count.min(MAX_UNREAD_COUNT))
    }

    /// Unread @mention message ids for a single chat, newest-first.
    ///
    /// `thread_root_id`: `None` selects main-scope mentions (`thread_root_id IS NULL`);
    /// `Some(id)` selects thread-scope mentions. Mirrors `count_chat_unread_mentions`
    /// but returns ids instead of a count. Served by `message_mentions_unread_idx`.
    pub(in crate::features) fn list_chat_unread_mentions(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        last_read_message_id: Option<i64>,
        thread_root_id: Option<i64>,
        limit: i64,
    ) -> Result<Vec<i64>, DieselError> {
        use crate::schema::message_mentions::dsl as mm_dsl;

        let read_cursor = last_read_message_id.unwrap_or(0);

        let ids: Vec<i64> = match thread_root_id {
            Some(thread_id) => mm_dsl::message_mentions
                .filter(mm_dsl::mentioned_uid.eq(uid))
                .filter(mm_dsl::chat_id.eq(chat_id))
                .filter(mm_dsl::thread_root_id.eq(thread_id))
                .filter(mm_dsl::message_id.gt(read_cursor))
                .select(mm_dsl::message_id)
                .order(mm_dsl::message_id.desc())
                .limit(limit)
                .load(conn)?,
            None => mm_dsl::message_mentions
                .filter(mm_dsl::mentioned_uid.eq(uid))
                .filter(mm_dsl::chat_id.eq(chat_id))
                .filter(mm_dsl::thread_root_id.is_null())
                .filter(mm_dsl::message_id.gt(read_cursor))
                .select(mm_dsl::message_id)
                .order(mm_dsl::message_id.desc())
                .limit(limit)
                .load(conn)?,
        };

        Ok(ids)
    }

    /// Per-chat unread-reaction counts (main scope: reactions on the user's
    /// top-level messages) for a user, aggregated per message.
    ///
    /// Unread reactions are derived from `message_reactions` (no per-row read
    /// flag): a reaction is unread while `created_at > last_reactions_read_at`.
    /// Self-reactions never count. Like mentions, this deliberately ignores
    /// mute/archive; unlike mentions it is NOT folded into the global unread
    /// message count — it only feeds list badges.
    pub(in crate::features) fn count_chat_unread_reactions_for_memberships(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        memberships: &[ChatUnreadMembership],
    ) -> Result<HashMap<i64, i64>, DieselError> {
        if memberships.is_empty() {
            return Ok(HashMap::new());
        }
        let rows = sql_query(
            "SELECT mr.chat_id, COUNT(DISTINCT mr.message_id) AS reaction_count
             FROM group_membership gm
             JOIN message_reactions mr ON mr.message_author_uid = gm.uid AND mr.chat_id = gm.chat_id
                  AND mr.thread_id IS NULL AND mr.created_at > gm.last_reactions_read_at
             JOIN messages m ON m.id = mr.message_id
             WHERE gm.uid = $1 AND gm.chat_id = ANY($2) AND mr.user_uid <> $1
               AND m.deleted_at IS NULL AND m.is_published
             GROUP BY mr.chat_id",
        )
        .bind::<diesel::sql_types::Integer, _>(uid)
        .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(
            memberships.iter().map(|m| m.chat_id).collect::<Vec<_>>(),
        )
        .load::<UnreadReactionCountRow>(conn)?;
        Ok(rows
            .into_iter()
            .map(|r| (r.chat_id, r.reaction_count.min(MAX_UNREAD_COUNT)))
            .collect())
    }

    /// Unread-reaction message count for a single chat, aggregated per message.
    ///
    /// `thread_root_id`: `None` counts reactions on the user's top-level
    /// messages (cursor: `group_membership.last_reactions_read_at`);
    /// `Some(id)` counts reactions on the user's messages in that thread
    /// (cursor: `thread_user_states.last_reactions_read_at`). The read cursor
    /// is read here so callers never handle the timestamp.
    pub(in crate::features) fn count_chat_unread_reactions(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        thread_root_id: Option<i64>,
    ) -> Result<i64, DieselError> {
        let sql = format!(
            "SELECT COUNT(DISTINCT mr.message_id)::BIGINT AS reaction_count {UNREAD_REACTIONS_FILTER} {}",
            match thread_root_id {
                Some(_) => UNREAD_REACTIONS_THREAD_TAIL,
                None => UNREAD_REACTIONS_MAIN_TAIL,
            }
        );
        let row: ReactionTotalRow = match thread_root_id {
            Some(thread_id) => sql_query(&sql)
                .bind::<diesel::sql_types::Integer, _>(uid)
                .bind::<diesel::sql_types::BigInt, _>(chat_id)
                .bind::<diesel::sql_types::BigInt, _>(thread_id)
                .get_result(conn)?,
            None => sql_query(&sql)
                .bind::<diesel::sql_types::Integer, _>(uid)
                .bind::<diesel::sql_types::BigInt, _>(chat_id)
                .get_result(conn)?,
        };
        Ok(row.reaction_count.min(MAX_UNREAD_COUNT))
    }

    /// Capture the boundary and IDs while holding the same lock as reaction writes.
    /// `after` narrows the snapshot without advancing the user's read cursor.
    pub(in crate::features) fn snapshot_chat_unread_reactions(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        thread_root_id: Option<i64>,
        limit: i64,
        after: Option<DateTime<Utc>>,
    ) -> Result<crate::features::inbox::dto::chats::UnreadReactionIdsResponse, DieselError> {
        conn.transaction(|conn| {
            let read_through =
                crate::features::messages::reactions::lock_scope(conn, chat_id, uid)?;
            let ids = Self::list_chat_unread_reactions(
                conn,
                uid,
                chat_id,
                thread_root_id,
                limit,
                read_through,
                after,
            )?;
            Ok(
                crate::features::inbox::dto::chats::UnreadReactionIdsResponse {
                    read_through,
                    message_ids: ids.into_iter().map(|id| id.to_string()).collect(),
                },
            )
        })
    }

    /// Unread-reaction message ids for a single chat, newest-first, one entry
    /// per message regardless of how many new reactions it carries.
    ///
    /// Same derivation and scope rules as `count_chat_unread_reactions`. The
    /// limit is interpolated instead of bound so both scope variants share one
    /// placeholder layout (`limit` is a validated `i64` from `validate_limit`).
    fn list_chat_unread_reactions(
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        thread_root_id: Option<i64>,
        limit: i64,
        read_through: DateTime<Utc>,
        after: Option<DateTime<Utc>>,
    ) -> Result<Vec<i64>, DieselError> {
        let sql = format!(
            "SELECT DISTINCT mr.message_id AS message_id {UNREAD_REACTIONS_FILTER} {} \
             ORDER BY mr.message_id DESC LIMIT {limit}",
            match thread_root_id {
                Some(_) => format!("{UNREAD_REACTIONS_THREAD_TAIL} AND mr.created_at <= $4 AND mr.created_at > COALESCE($5, '-infinity'::timestamptz)"),
                None => format!("{UNREAD_REACTIONS_MAIN_TAIL} AND mr.created_at <= $3 AND mr.created_at > COALESCE($4, '-infinity'::timestamptz)"),
            }
        );
        let rows: Vec<UnreadReactionIdRow> = match thread_root_id {
            Some(thread_id) => sql_query(&sql)
                .bind::<diesel::sql_types::Integer, _>(uid)
                .bind::<diesel::sql_types::BigInt, _>(chat_id)
                .bind::<diesel::sql_types::BigInt, _>(thread_id)
                .bind::<diesel::sql_types::Timestamptz, _>(read_through)
                .bind::<diesel::sql_types::Nullable<diesel::sql_types::Timestamptz>, _>(after)
                .load(conn)?,
            None => sql_query(&sql)
                .bind::<diesel::sql_types::Integer, _>(uid)
                .bind::<diesel::sql_types::BigInt, _>(chat_id)
                .bind::<diesel::sql_types::Timestamptz, _>(read_through)
                .bind::<diesel::sql_types::Nullable<diesel::sql_types::Timestamptz>, _>(after)
                .load(conn)?,
        };
        Ok(rows.into_iter().map(|r| r.message_id).collect())
    }

    /// Acknowledge reactions in an authorized scope within the caller's
    /// transaction. Return the remaining legacy count and the persisted cursor
    /// only when it changed. Ordinary message reads never move this cursor.
    pub(crate) fn acknowledge_chat_unread_reactions(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        thread_root_id: Option<i64>,
        read_through: Option<DateTime<Utc>>,
    ) -> Result<(i64, Option<DateTime<Utc>>), DieselError> {
        let now = crate::features::messages::reactions::lock_scope(conn, chat_id, uid)?;
        let read_through = read_through.unwrap_or(now).min(now);
        let cursor = match thread_root_id {
            Some(thread_id) => {
                let inserted = crate::features::messages::threads::ensure_thread_user_state(
                    conn, chat_id, thread_id, uid, false,
                )?;
                use thread_user_states::dsl as ts;
                diesel::update(
                    ts::thread_user_states
                        .find((chat_id, thread_id, uid))
                        .filter(
                            ts::last_reactions_read_at
                                .lt(read_through)
                                .or::<_, diesel::sql_types::Bool>(inserted),
                        ),
                )
                .set(ts::last_reactions_read_at.eq(read_through))
                .returning(ts::last_reactions_read_at)
                .get_result(conn)
                .optional()?
            }
            None => {
                use group_membership::dsl as gm;
                diesel::update(
                    gm::group_membership
                        .find((chat_id, uid))
                        .filter(gm::last_reactions_read_at.lt(read_through)),
                )
                .set(gm::last_reactions_read_at.eq(read_through))
                .returning(gm::last_reactions_read_at)
                .get_result(conn)
                .optional()?
            }
        };
        Ok((
            self.count_chat_unread_reactions(conn, uid, chat_id, thread_root_id)?,
            cursor,
        ))
    }

    fn count_membership_unread_summary(
        &self,
        conn: &mut PgConnection,
        memberships: &[ChatUnreadMembership],
    ) -> Result<UnreadSummaryCounts, DieselError> {
        let eligible = memberships
            .iter()
            .copied()
            .filter(|membership| membership.archived || !membership.is_muted)
            .collect::<Vec<_>>();
        let counts = self.count_membership_unreads(conn, &eligible)?;
        Ok(summarize_membership_unreads(memberships, &counts))
    }

    fn load_user_chat_memberships(
        conn: &mut PgConnection,
        uid: i32,
    ) -> Result<Vec<ChatUnreadMembership>, DieselError> {
        let defaults = load_notification_defaults(conn, uid)?;
        let show_membership_messages =
            crate::features::identity::user::load_chat_settings(conn, uid)?
                .show_membership_messages;
        let now = Utc::now();
        let rows = group_membership::table
            .inner_join(groups::table)
            .filter(group_membership::uid.eq(uid))
            .select((
                group_membership::chat_id,
                group_membership::last_read_message_id,
                group_membership::archived,
                (
                    group_membership::muted_until,
                    group_membership::mute_override,
                ),
                groups::kind,
                crate::features::messages::system_messages::membership_allowed(),
            ))
            .load::<(
                i64,
                Option<i64>,
                bool,
                ChatNotificationSetting,
                GroupKind,
                bool,
            )>(conn)?;
        Ok(rows
            .into_iter()
            .map(
                |(chat_id, last_read_message_id, archived, setting, kind, allowed)| {
                    ChatUnreadMembership {
                        chat_id,
                        last_read_message_id,
                        archived,
                        is_muted: setting.is_muted(kind, defaults, now),
                        hide_membership_messages:
                            crate::features::messages::system_messages::hides_membership_messages(
                                show_membership_messages && allowed,
                                kind,
                                None,
                            ),
                    }
                },
            )
            .collect())
    }
}

fn capped_add(current: i64, delta: i64) -> i64 {
    current.saturating_add(delta).min(MAX_UNREAD_COUNT)
}

pub(super) fn unread_cursor(last_read_message_id: Option<i64>) -> i64 {
    last_read_message_id.unwrap_or(i64::MIN)
}

fn summarize_membership_unreads(
    memberships: &[ChatUnreadMembership],
    counts: &HashMap<i64, i64>,
) -> UnreadSummaryCounts {
    let mut summary = UnreadSummaryCounts {
        unread_count: 0,
        archived_unread_count: 0,
        unread_chat_count: 0,
        archived_unread_chat_count: 0,
    };

    for membership in memberships {
        let count = counts.get(&membership.chat_id).copied().unwrap_or(0);
        if membership.archived {
            summary.archived_unread_count = capped_add(summary.archived_unread_count, count);
            if count > 0 {
                summary.archived_unread_chat_count =
                    capped_add(summary.archived_unread_chat_count, 1);
            }
        } else if !membership.is_muted {
            summary.unread_count = capped_add(summary.unread_count, count);
            if count > 0 {
                summary.unread_chat_count = capped_add(summary.unread_chat_count, 1);
            }
        }
    }

    summary
}

#[cfg(test)]
mod tests;
