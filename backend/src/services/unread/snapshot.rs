use std::{collections::HashMap, sync::LazyLock};

use chrono::{DateTime, Utc};
use diesel::{
    prelude::*,
    sql_query,
    sql_types::{Array, BigInt, Bool, Integer, Nullable, Timestamptz},
};

use super::UnreadService;
use crate::{
    constants::MAX_UNREAD_COUNT,
    dto::conversations::ConversationRef,
    models::GroupKind,
    services::{
        notification_preferences::{ChatNotificationSetting, NotificationDefaults},
        system_messages::{MEMBERSHIP_ALLOWED_PREDICATE, NON_MEMBERSHIP_PREDICATE},
    },
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnreadCategory {
    Group,
    Dm,
    Thread,
}

#[derive(Debug, PartialEq, Eq)]
pub struct UnreadSnapshotEntry {
    pub conversation: ConversationRef,
    pub category: UnreadCategory,
    pub archived: bool,
    pub muted: bool,
    pub last_read_message_id: Option<i64>,
    pub reactions_read_at: DateTime<Utc>,
    pub unread_message_count: i64,
    pub has_unread_mention: bool,
    pub has_unread_reaction: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct UnreadCollection {
    pub category: UnreadCategory,
    pub archived: bool,
    pub muted: bool,
    pub unread_message_count: i64,
    pub unread_conversation_count: i64,
    pub badge_conversation_count: i64,
    pub has_unread_mention: bool,
    pub has_unread_reaction: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct UnreadSnapshot {
    /// Only positive unread state, ordered by (chat_id, thread_id), main before threads.
    pub entries: Vec<UnreadSnapshotEntry>,
    /// All category × archive × mute combinations, including empty collections.
    pub collections: [UnreadCollection; 12],
}

#[derive(PartialEq, Eq, Hash, QueryableByName)]
struct ScopeKey {
    #[diesel(sql_type = BigInt)]
    chat_id: i64,
    #[diesel(sql_type = Nullable<BigInt>)]
    thread_id: Option<i64>,
}

#[derive(QueryableByName)]
struct MessageCount {
    #[diesel(embed)]
    metadata: ScopeMetadata,
    #[diesel(sql_type = BigInt)]
    unread_message_count: i64,
}

#[derive(QueryableByName)]
struct LatestMention {
    #[diesel(embed)]
    scope: ScopeKey,
    #[diesel(sql_type = BigInt)]
    message_id: i64,
}

#[derive(QueryableByName)]
struct LatestReaction {
    #[diesel(embed)]
    scope: ScopeKey,
    #[diesel(sql_type = Timestamptz)]
    created_at: DateTime<Utc>,
}

#[derive(Default)]
struct Attention {
    latest_mention_id: Option<i64>,
    latest_reaction_at: Option<DateTime<Utc>>,
}

#[derive(QueryableByName)]
struct ScopeMetadata {
    #[diesel(embed)]
    scope: ScopeKey,
    #[diesel(sql_type = crate::schema::sql_types::GroupKind)]
    kind: GroupKind,
    #[diesel(sql_type = Bool)]
    archived: bool,
    #[diesel(sql_type = Nullable<BigInt>)]
    last_read_message_id: Option<i64>,
    #[diesel(sql_type = Timestamptz)]
    reactions_read_at: DateTime<Utc>,
    #[diesel(sql_type = Nullable<Timestamptz>)]
    muted_until: Option<DateTime<Utc>>,
    #[diesel(sql_type = Nullable<Bool>)]
    mute_override: Option<bool>,
    #[diesel(sql_type = Bool)]
    group_chats_muted: bool,
    #[diesel(sql_type = Bool)]
    direct_chats_muted: bool,
    #[diesel(sql_type = Timestamptz)]
    snapshot_at: DateTime<Utc>,
}

impl ScopeMetadata {
    fn into_entry(
        self,
        unread_message_count: i64,
        attention: &Attention,
    ) -> Option<UnreadSnapshotEntry> {
        let has_unread_mention = self.kind != GroupKind::Dm
            && attention
                .latest_mention_id
                .is_some_and(|id| id > self.last_read_message_id.unwrap_or(0));
        let has_unread_reaction = attention
            .latest_reaction_at
            .is_some_and(|at| at > self.reactions_read_at);
        if unread_message_count == 0 && !has_unread_mention && !has_unread_reaction {
            return None;
        }

        let (category, muted) = if self.scope.thread_id.is_some() {
            (UnreadCategory::Thread, self.archived)
        } else {
            let category = match self.kind {
                GroupKind::Group => UnreadCategory::Group,
                GroupKind::Dm => UnreadCategory::Dm,
            };
            let setting = ChatNotificationSetting {
                muted_until: self.muted_until,
                mute_override: self.mute_override,
            };
            let defaults = NotificationDefaults {
                group_chats_muted: self.group_chats_muted,
                direct_chats_muted: self.direct_chats_muted,
            };
            (
                category,
                setting.is_muted(self.kind, defaults, self.snapshot_at),
            )
        };

        Some(UnreadSnapshotEntry {
            conversation: ConversationRef {
                chat_id: self.scope.chat_id,
                thread_id: self.scope.thread_id,
            },
            category,
            archived: self.archived,
            muted,
            last_read_message_id: self.last_read_message_id,
            reactions_read_at: self.reactions_read_at,
            unread_message_count,
            has_unread_mention,
            has_unread_reaction,
        })
    }
}

impl UnreadService {
    /// Read an account's sparse unread state in one snapshot, without using the
    /// shared message windows. Call on a connection outside an existing transaction.
    pub fn load_unread_snapshot(conn: &mut PgConnection, uid: i32) -> QueryResult<UnreadSnapshot> {
        let mut entries = conn
            .build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| load_entries(conn, uid))?;
        entries.sort_unstable_by_key(|entry| {
            (entry.conversation.chat_id, entry.conversation.thread_id)
        });
        Ok(summarize(entries))
    }
}

fn load_entries(conn: &mut PgConnection, uid: i32) -> QueryResult<Vec<UnreadSnapshotEntry>> {
    let main_counts = sql_query(MAIN_MESSAGE_COUNTS_SQL.as_str())
        .bind::<Integer, _>(uid)
        .bind::<BigInt, _>(MAX_UNREAD_COUNT)
        .bind::<BigInt, _>(super::service::unread_cursor(None))
        .load::<MessageCount>(conn)?;
    let thread_counts = sql_query(THREAD_MESSAGE_COUNTS_SQL.as_str())
        .bind::<Integer, _>(uid)
        .bind::<BigInt, _>(MAX_UNREAD_COUNT)
        .load::<MessageCount>(conn)?;

    let mut attention: HashMap<ScopeKey, Attention> = HashMap::new();
    for row in sql_query(MENTIONS_SQL)
        .bind::<Integer, _>(uid)
        .load::<LatestMention>(conn)?
    {
        attention.entry(row.scope).or_default().latest_mention_id = Some(row.message_id);
    }
    for row in sql_query(REACTIONS_SQL)
        .bind::<Integer, _>(uid)
        .load::<LatestReaction>(conn)?
    {
        attention.entry(row.scope).or_default().latest_reaction_at = Some(row.created_at);
    }

    let mut entries: Vec<_> = main_counts
        .into_iter()
        .chain(thread_counts)
        .filter_map(|row| {
            let matched = attention.remove(&row.metadata.scope).unwrap_or_default();
            row.metadata.into_entry(row.unread_message_count, &matched)
        })
        .collect();

    // Count rows already have their metadata. Only hydrate the remaining attention scopes.
    if !attention.is_empty() {
        let (chat_ids, thread_ids): (Vec<_>, Vec<_>) = attention
            .keys()
            .map(|scope| (scope.chat_id, scope.thread_id))
            .unzip();
        let metadata = sql_query(ATTENTION_SCOPE_METADATA_SQL.as_str())
            .bind::<Integer, _>(uid)
            .bind::<Array<BigInt>, _>(chat_ids)
            .bind::<Array<Nullable<BigInt>>, _>(thread_ids)
            .load::<ScopeMetadata>(conn)?;
        entries.extend(metadata.into_iter().filter_map(|row| {
            let matched = &attention[&row.scope];
            row.into_entry(0, matched)
        }));
    }
    Ok(entries)
}

pub(super) fn counts_for_badge(archived: bool, muted: bool, unread: i64, attention: bool) -> bool {
    !archived && ((!muted && unread > 0) || attention)
}

fn summarize(entries: Vec<UnreadSnapshotEntry>) -> UnreadSnapshot {
    let mut collections = std::array::from_fn(|index| UnreadCollection {
        category: [
            UnreadCategory::Group,
            UnreadCategory::Dm,
            UnreadCategory::Thread,
        ][index / 4],
        archived: index % 4 >= 2,
        muted: index % 2 == 1,
        unread_message_count: 0,
        unread_conversation_count: 0,
        badge_conversation_count: 0,
        has_unread_mention: false,
        has_unread_reaction: false,
    });
    for entry in &entries {
        let index = entry.category as usize * 4
            + usize::from(entry.archived) * 2
            + usize::from(entry.muted);
        let collection = &mut collections[index];
        collection.unread_message_count =
            (collection.unread_message_count + entry.unread_message_count).min(MAX_UNREAD_COUNT);
        collection.unread_conversation_count += i64::from(entry.unread_message_count > 0);
        collection.badge_conversation_count += i64::from(counts_for_badge(
            entry.archived,
            entry.muted,
            entry.unread_message_count,
            entry.has_unread_mention || entry.has_unread_reaction,
        ));
        collection.has_unread_mention |= entry.has_unread_mention;
        collection.has_unread_reaction |= entry.has_unread_reaction;
    }
    UnreadSnapshot {
        entries,
        collections,
    }
}

const LIVE_MAIN: &str = "m.reply_root_id IS NULL AND m.deleted_at IS NULL AND m.is_published";
const ELIGIBLE_THREAD_ROOT: &str = "root.id = ts.thread_root_id AND root.chat_id = ts.chat_id
    AND root.reply_root_id IS NULL AND root.has_thread AND root.is_published";
const CHAT_METADATA_COLUMNS: &str =
    "groups.kind, group_membership.muted_until, group_membership.mute_override,
    COALESCE(user_extra.mute_group_chats_by_default, FALSE) AS group_chats_muted,
    COALESCE(user_extra.mute_direct_chats_by_default, FALSE) AS direct_chats_muted,
    transaction_timestamp() AS snapshot_at";

// Keep the correlated top-one probe sparse before fetching policy and counting.
// The separate CASE arms can use the ordinary and no-membership partial indexes.
static MAIN_MESSAGE_COUNTS_SQL: LazyLock<String> = LazyLock::new(|| {
    format!(
        "WITH candidates AS MATERIALIZED (
             SELECT gm.chat_id, gm.role, gm.archived, gm.last_read_message_id, gm.last_reactions_read_at,
                    gm.muted_until, gm.mute_override
             FROM group_membership gm
             WHERE gm.uid = $1 AND (
                 SELECT m.id FROM messages m
                 WHERE m.chat_id = gm.chat_id AND m.id > COALESCE(gm.last_read_message_id, $3)
                   AND {LIVE_MAIN}
                 ORDER BY m.id DESC LIMIT 1
             ) IS NOT NULL
         ), counted AS MATERIALIZED (
             SELECT group_membership.chat_id, NULL::bigint AS thread_id,
                    group_membership.archived, group_membership.last_read_message_id,
                    group_membership.last_reactions_read_at AS reactions_read_at,
                    {CHAT_METADATA_COLUMNS},
                    CASE WHEN groups.kind = 'dm' OR
                        (COALESCE(user_extra.show_membership_messages, TRUE) AND {MEMBERSHIP_ALLOWED_PREDICATE})
                    THEN (SELECT COUNT(*) FROM (
                        SELECT 1 FROM messages m WHERE m.chat_id = group_membership.chat_id
                          AND m.id > COALESCE(group_membership.last_read_message_id, $3) AND {LIVE_MAIN}
                        ORDER BY m.id DESC LIMIT $2
                    ) unread)
                    ELSE (SELECT COUNT(*) FROM (
                        SELECT 1 FROM messages m WHERE m.chat_id = group_membership.chat_id
                          AND m.id > COALESCE(group_membership.last_read_message_id, $3) AND {LIVE_MAIN}
                          AND {NON_MEMBERSHIP_PREDICATE}
                        ORDER BY m.id DESC LIMIT $2
                    ) unread) END AS unread_message_count
             FROM candidates group_membership
             JOIN LATERAL (
                 SELECT kind, membership_message_visibility FROM groups
                 WHERE id = group_membership.chat_id LIMIT 1
             ) groups ON TRUE
             LEFT JOIN user_extra ON user_extra.uid = $1
         ) SELECT * FROM counted WHERE unread_message_count > 0",
    )
});

// One capped range scan on idx_messages_thread_reply_stats per subscription.
// Only positive counts need the membership and eligible root lookups.
static THREAD_MESSAGE_COUNTS_SQL: LazyLock<String> = LazyLock::new(|| {
    format!(
        "WITH counted AS MATERIALIZED (
             SELECT ts.chat_id, ts.thread_root_id, ts.archived, ts.last_read_message_id, ts.last_reactions_read_at,
                    replies.unread_message_count
             FROM thread_user_states ts
             CROSS JOIN LATERAL (
                 SELECT COUNT(*) AS unread_message_count FROM (
                     SELECT 1 FROM messages m WHERE m.reply_root_id = ts.thread_root_id
                       AND m.id > COALESCE(ts.last_read_message_id, 0)
                       AND m.deleted_at IS NULL AND m.is_published
                     ORDER BY m.id DESC LIMIT $2
                 ) unread
                 HAVING COUNT(*) > 0
             ) replies
             WHERE ts.uid = $1 AND ts.subscribed
         )
         SELECT ts.chat_id, ts.thread_root_id AS thread_id,
                ts.archived, ts.last_read_message_id, ts.last_reactions_read_at AS reactions_read_at,
                {CHAT_METADATA_COLUMNS}, ts.unread_message_count
         FROM counted ts
         JOIN group_membership ON group_membership.chat_id = ts.chat_id AND group_membership.uid = $1
         JOIN groups ON groups.id = ts.chat_id
         JOIN messages root ON {ELIGIBLE_THREAD_ROOT}
         LEFT JOIN user_extra ON user_extra.uid = $1",
    )
});

const MENTIONS_SQL: &str =
    "SELECT chat_id, thread_root_id AS thread_id, MAX(message_id) AS message_id
    FROM message_mentions WHERE mentioned_uid = $1
    GROUP BY chat_id, thread_root_id";

// CASE skips computing the lower bound for recipients with no non-self history.
// The earliest membership/subscription cursor is conservative; authorization
// and the exact conversation cursor are still checked after resolving targets.
const REACTIONS_SQL: &str = "WITH recent AS MATERIALIZED (
        SELECT mr.message_id, mr.created_at
        FROM message_reactions mr
        WHERE mr.message_author_uid = $1 AND mr.user_uid <> $1
          AND mr.created_at > (SELECT CASE WHEN EXISTS (
              SELECT 1 FROM message_reactions WHERE message_author_uid = $1 AND user_uid <> $1
          ) THEN LEAST(
              (SELECT MIN(last_reactions_read_at) FROM group_membership WHERE uid = $1),
              (SELECT MIN(last_reactions_read_at) FROM thread_user_states WHERE uid = $1 AND subscribed)
          ) END)
    )
    SELECT target.chat_id, target.reply_root_id AS thread_id, MAX(r.created_at) AS created_at
    FROM recent r
    JOIN LATERAL (
        SELECT m.chat_id, m.reply_root_id FROM messages m WHERE m.id = r.message_id
          AND m.is_published AND m.deleted_at IS NULL LIMIT 1
    ) target ON TRUE
    GROUP BY target.chat_id, target.reply_root_id";

static ATTENTION_SCOPE_METADATA_SQL: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT s.chat_id, s.thread_id,
                CASE WHEN s.thread_id IS NULL THEN group_membership.archived ELSE ts.archived END AS archived,
                CASE WHEN s.thread_id IS NULL THEN group_membership.last_read_message_id
                     ELSE ts.last_read_message_id END AS last_read_message_id,
                CASE WHEN s.thread_id IS NULL THEN group_membership.last_reactions_read_at
                     ELSE ts.last_reactions_read_at END AS reactions_read_at,
                {CHAT_METADATA_COLUMNS}
         FROM unnest($2::bigint[], $3::bigint[]) AS s(chat_id, thread_id)
         JOIN group_membership ON group_membership.chat_id = s.chat_id AND group_membership.uid = $1
         JOIN groups ON groups.id = s.chat_id
         LEFT JOIN user_extra ON user_extra.uid = $1
         LEFT JOIN thread_user_states ts ON ts.chat_id = s.chat_id AND ts.thread_root_id = s.thread_id
              AND ts.uid = $1 AND ts.subscribed
         LEFT JOIN messages root ON {ELIGIBLE_THREAD_ROOT}
         WHERE s.thread_id IS NULL OR root.id IS NOT NULL",
    )
});

#[cfg(test)]
mod tests;
