use std::{collections::HashMap, sync::LazyLock};

use chrono::{DateTime, Utc};
use diesel::{
    prelude::*,
    sql_query,
    sql_types::{Array, BigInt, Bool, Integer, Nullable, Timestamptz},
};

use super::service::unread_cursor;
use crate::{
    constants::MAX_UNREAD_COUNT,
    dto::conversations::{ConversationRef, UnreadCategory, UnreadCollection, UnreadState},
    models::GroupKind,
    services::{
        notification_preferences::{ChatNotificationSetting, NotificationDefaults},
        system_messages::{MEMBERSHIP_ALLOWED_PREDICATE, NON_MEMBERSHIP_PREDICATE},
    },
};

#[derive(QueryableByName)]
struct ScopeRow {
    #[diesel(sql_type = BigInt)]
    chat_id: i64,
    #[diesel(sql_type = Nullable<BigInt>)]
    thread_id: Option<i64>,
    #[diesel(sql_type = crate::schema::sql_types::GroupKind)]
    kind: GroupKind,
    #[diesel(sql_type = Bool)]
    archived: bool,
    #[diesel(sql_type = Nullable<Bool>)]
    subscribed: Option<bool>,
    #[diesel(sql_type = Nullable<BigInt>)]
    last_read_message_id: Option<i64>,
    #[diesel(sql_type = Nullable<Timestamptz>)]
    reactions_read_at: Option<DateTime<Utc>>,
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
    #[diesel(sql_type = BigInt)]
    unread_message_count: i64,
    #[diesel(sql_type = Bool)]
    has_unread_mention: bool,
    #[diesel(sql_type = Bool)]
    has_unread_reaction: bool,
}

impl ScopeRow {
    fn conversation(&self) -> ConversationRef {
        ConversationRef {
            chat_id: self.chat_id,
            thread_id: self.thread_id,
        }
    }

    fn into_state(self) -> UnreadState {
        let (category, muted) = if self.thread_id.is_some() {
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
        UnreadState {
            conversation: self.conversation(),
            category,
            archived: self.archived,
            muted,
            muted_until: self.muted_until.filter(|_| self.thread_id.is_none()),
            mute_override: self.mute_override.filter(|_| self.thread_id.is_none()),
            subscribed: self.subscribed,
            last_read_message_id: self.last_read_message_id,
            reactions_read_at: self.reactions_read_at,
            unread_message_count: self.unread_message_count,
            has_unread_mention: self.has_unread_mention,
            has_unread_reaction: self.has_unread_reaction,
        }
    }
}

/// The caller supplies the repeatable-read transaction that also reads the revisions.
/// Each source needs at most `limit + 1` positive rows on continuations: any row
/// it omits already has that many earlier contributions, even after merging.
pub(super) fn load_page(
    conn: &mut PgConnection,
    uid: i32,
    after: Option<ConversationRef>,
    limit: usize,
) -> QueryResult<(Vec<UnreadState>, Option<Vec<UnreadCollection>>)> {
    let take = limit + 1;
    let source_limit = after.map(|_| take as i64);
    let after_chat = after.map_or(0, |scope| scope.chat_id);
    let after_thread = after.and_then(|scope| scope.thread_id).unwrap_or(0);
    let main = sql_query(MAIN_COUNTS_SQL.as_str())
        .bind::<Integer, _>(uid)
        .bind::<BigInt, _>(after_chat)
        .bind::<Nullable<BigInt>, _>(source_limit)
        .bind::<BigInt, _>(MAX_UNREAD_COUNT)
        .bind::<BigInt, _>(unread_cursor(None))
        .load::<ScopeRow>(conn)?;
    let threads = sql_query(THREAD_COUNTS_SQL.as_str())
        .bind::<Integer, _>(uid)
        .bind::<BigInt, _>(after_chat)
        .bind::<BigInt, _>(after_thread)
        .bind::<BigInt, _>(MAX_UNREAD_COUNT)
        .bind::<Nullable<BigInt>, _>(source_limit)
        .load::<ScopeRow>(conn)?;
    let attention = sql_query(PAGE_ATTENTION_SQL.as_str())
        .bind::<Integer, _>(uid)
        .bind::<BigInt, _>(after_chat)
        .bind::<BigInt, _>(after_thread)
        .bind::<Nullable<BigInt>, _>(source_limit)
        .load::<ScopeRow>(conn)?;

    let mut states = HashMap::with_capacity(main.len() + threads.len() + attention.len());
    for row in attention {
        states.insert(row.conversation(), row.into_state());
    }
    for row in main.into_iter().chain(threads) {
        states
            .entry(row.conversation())
            .and_modify(|state| state.unread_message_count = row.unread_message_count)
            .or_insert_with(|| row.into_state());
    }
    let mut contributions: Vec<_> = states.into_values().collect();
    let collections = after.is_none().then(|| summarize(&contributions));
    let scope_key = |row: &UnreadState| (row.conversation.chat_id, row.conversation.thread_id);
    if contributions.len() > take {
        contributions.select_nth_unstable_by_key(take, scope_key);
        contributions.truncate(take);
    }
    contributions.sort_unstable_by_key(scope_key);
    Ok((contributions, collections))
}

pub(crate) enum Selection {
    Unread,
    List,
}

/// Scopes have already been validated and deduplicated by the caller.
pub(crate) fn load_selected(
    conn: &mut PgConnection,
    uid: i32,
    scopes: &[ConversationRef],
    selection: Selection,
) -> QueryResult<Vec<UnreadState>> {
    if scopes.is_empty() {
        return Ok(Vec::new());
    }
    let (chat_ids, thread_ids): (Vec<_>, Vec<_>) = scopes
        .iter()
        .map(|scope| (scope.chat_id, scope.thread_id))
        .unzip();
    sql_query(SELECTED_SQL.as_str())
        .bind::<Integer, _>(uid)
        .bind::<Array<BigInt>, _>(chat_ids)
        .bind::<Array<Nullable<BigInt>>, _>(thread_ids)
        .bind::<BigInt, _>(MAX_UNREAD_COUNT)
        .bind::<BigInt, _>(unread_cursor(None))
        .bind::<Bool, _>(matches!(selection, Selection::List))
        .load::<ScopeRow>(conn)
        .map(|rows| rows.into_iter().map(ScopeRow::into_state).collect())
}

pub(super) fn counts_for_badge(archived: bool, muted: bool, unread: i64, attention: bool) -> bool {
    !archived && ((!muted && unread > 0) || attention)
}

/// Add subscribed threads and attention on main chats not already counted.
pub(super) fn add_badge_extras(
    conn: &mut PgConnection,
    totals: &mut HashMap<i32, i64>,
    attention_uids: Vec<i32>,
    attention_chats: Vec<i64>,
    recipients: &[i32],
    message_users: Vec<i32>,
) -> QueryResult<()> {
    #[derive(QueryableByName)]
    struct Extra {
        #[diesel(sql_type = Integer)]
        uid: i32,
        #[diesel(sql_type = Bool)]
        count_messages: bool,
        #[diesel(sql_type = BigInt)]
        extra: i64,
    }

    for row in sql_query(BADGE_EXTRAS_SQL.as_str())
        .bind::<Array<Integer>, _>(attention_uids)
        .bind::<Array<BigInt>, _>(attention_chats)
        .bind::<Array<Integer>, _>(recipients)
        .bind::<BigInt, _>(MAX_UNREAD_COUNT)
        .bind::<Array<Integer>, _>(message_users)
        .load::<Extra>(conn)?
    {
        let total = totals.get_mut(&row.uid).unwrap();
        *total += row.extra;
        if row.count_messages {
            *total = (*total).min(MAX_UNREAD_COUNT);
        }
    }
    Ok(())
}

fn summarize(contributions: &[UnreadState]) -> Vec<UnreadCollection> {
    let mut collections: Vec<_> = (0..12)
        .map(|index| UnreadCollection {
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
        })
        .collect();
    for entry in contributions {
        let category_index = match entry.category {
            UnreadCategory::Group => 0,
            UnreadCategory::Dm => 1,
            UnreadCategory::Thread => 2,
        };
        let index = category_index * 4 + usize::from(entry.archived) * 2 + usize::from(entry.muted);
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
    collections
}

pub(super) const LIVE_MAIN: &str =
    "m.reply_root_id IS NULL AND m.deleted_at IS NULL AND m.is_published";
// Deleted roots remain eligible: recalling the root does not remove its replies.
const THREAD_ROOT: &str = "root.reply_root_id IS NULL AND root.has_thread AND root.is_published";
const LIVE_REPLY: &str = "m.reply_root_id = s.thread_id AND m.deleted_at IS NULL AND m.is_published
    AND m.id > COALESCE(s.last_read_message_id, 0)";
const CHAT_METADATA: &str =
    "groups.kind, group_membership.muted_until, group_membership.mute_override,
    COALESCE(user_extra.mute_group_chats_by_default, FALSE) AS group_chats_muted,
    COALESCE(user_extra.mute_direct_chats_by_default, FALSE) AS direct_chats_muted,
    transaction_timestamp() AS snapshot_at";
const SCOPED_METADATA: &str = "s.chat_id, s.thread_id,
    CASE WHEN s.thread_id IS NULL THEN group_membership.archived
         ELSE COALESCE(ts.archived, FALSE) END AS archived,
    CASE WHEN s.thread_id IS NOT NULL THEN COALESCE(ts.subscribed, FALSE) END AS subscribed,
    CASE WHEN s.thread_id IS NULL THEN group_membership.last_read_message_id
         ELSE ts.last_read_message_id END AS last_read_message_id,
    CASE WHEN s.thread_id IS NULL THEN group_membership.last_reactions_read_at
         ELSE ts.last_reactions_read_at END AS reactions_read_at";
pub(super) const REACTION_TARGET: &str = "JOIN LATERAL (
    SELECT m.chat_id, m.reply_root_id AS thread_id FROM messages m
    WHERE m.id = r.message_id AND m.is_published AND m.deleted_at IS NULL LIMIT 1
) target ON TRUE";

// Resolve each author's recent reaction targets once, before joining back to
// their chats. Otherwise the planner can repeat every lookup per membership.
static BADGE_EXTRAS_SQL: LazyLock<String> = LazyLock::new(|| {
    format!(
        "WITH threads AS (
            SELECT ts.uid, ts.chat_id, ts.thread_root_id AS thread_id,
                   ts.last_read_message_id, ts.last_reactions_read_at,
                   ts.uid = ANY($5) AS count_messages
            FROM thread_user_states ts
            JOIN group_membership gm USING (uid, chat_id)
            JOIN messages root ON root.id = ts.thread_root_id AND root.chat_id = ts.chat_id AND {THREAD_ROOT}
            WHERE ts.uid = ANY($3) AND ts.subscribed AND NOT ts.archived
         ), replies AS MATERIALIZED (
            SELECT s.*, (SELECT COUNT(*) FROM (
                SELECT 1 FROM messages m WHERE {LIVE_REPLY}
                ORDER BY m.id DESC LIMIT CASE WHEN s.count_messages THEN $4 ELSE 1 END
            ) unread) AS amount
            FROM threads s
         ), scopes AS MATERIALIZED (
            SELECT gm.uid, gm.chat_id, NULL::bigint AS thread_id,
                   gm.last_read_message_id, gm.last_reactions_read_at
            FROM unnest($1::integer[], $2::bigint[]) AS requested(uid, chat_id)
            JOIN group_membership gm USING (uid, chat_id)
            WHERE NOT gm.archived
            UNION ALL
            SELECT uid, chat_id, thread_id, last_read_message_id, last_reactions_read_at
            FROM replies WHERE NOT count_messages AND amount = 0
         ), reaction_bounds AS (
            SELECT uid, MIN(last_reactions_read_at) AS since FROM scopes GROUP BY uid
         ), reactions AS MATERIALIZED (
            SELECT b.uid, recent.*
            FROM reaction_bounds b
            CROSS JOIN LATERAL (
                SELECT target.chat_id, target.thread_id, MAX(r.created_at) AS latest
                FROM message_reactions r {REACTION_TARGET}
                WHERE r.message_author_uid = b.uid AND r.created_at > b.since AND r.user_uid <> b.uid
                GROUP BY target.chat_id, target.thread_id
            ) recent
         ), attention AS (
            SELECT s.uid, s.chat_id, s.thread_id FROM scopes s JOIN groups ON groups.id = s.chat_id
            WHERE groups.kind <> 'dm' AND CASE WHEN s.thread_id IS NULL
                THEN {main_mention} ELSE {thread_mention} END
            UNION
            SELECT s.uid, s.chat_id, s.thread_id FROM scopes s JOIN reactions r USING (uid, chat_id)
            WHERE r.thread_id IS NOT DISTINCT FROM s.thread_id AND r.latest > s.last_reactions_read_at
         )
         SELECT uid, count_messages, SUM(amount)::bigint AS extra FROM (
             SELECT uid, count_messages, amount FROM replies WHERE amount > 0
             UNION ALL
             SELECT uid, FALSE, 1 FROM attention
         ) extras GROUP BY uid, count_messages",
        main_mention = mention_exists_for("s.uid", "mm.thread_root_id IS NULL"),
        thread_mention = mention_exists_for("s.uid", "mm.thread_root_id = s.thread_id"),
    )
});

fn main_unread() -> String {
    format!("m.chat_id = s.chat_id AND m.id > COALESCE(s.last_read_message_id, $5) AND {LIVE_MAIN}")
}

fn membership_visible() -> String {
    format!(
        "(groups.kind = 'dm' OR
          (COALESCE(user_extra.show_membership_messages, TRUE) AND {MEMBERSHIP_ALLOWED_PREDICATE}))"
    )
}

fn capped_count(predicate: &str) -> String {
    format!(
        "(SELECT COUNT(*) FROM (
            SELECT 1 FROM messages m WHERE {predicate} ORDER BY m.id DESC LIMIT $4
        ) unread)"
    )
}

fn main_count() -> String {
    let unread = main_unread();
    // Separate CASE arms select the ordinary and no-membership partial indexes.
    format!(
        "CASE WHEN s.membership_visible THEN {} ELSE {} END",
        capped_count(&unread),
        capped_count(&format!("{unread} AND {NON_MEMBERSHIP_PREDICATE}")),
    )
}

fn mention_exists(thread_predicate: &str) -> String {
    mention_exists_for("$1", thread_predicate)
}

fn mention_exists_for(uid: &str, thread_predicate: &str) -> String {
    format!(
        "EXISTS (
            SELECT 1 FROM message_mentions mm
            WHERE mm.mentioned_uid = {uid} AND mm.chat_id = s.chat_id
              AND {thread_predicate} AND mm.message_id > COALESCE(s.last_read_message_id, 0)
        )"
    )
}

// First find sparse positive scopes with index probes, then count only the
// candidate page. The lower bound is applied on the membership's indexed key.
static MAIN_COUNTS_SQL: LazyLock<String> = LazyLock::new(|| {
    let membership_visible = membership_visible();
    let main_unread = main_unread();
    let main_count = main_count();
    format!(
        "WITH eligible AS (
             SELECT group_membership.chat_id, NULL::bigint AS thread_id,
                    group_membership.archived, NULL::boolean AS subscribed,
                    group_membership.last_read_message_id,
                    group_membership.last_reactions_read_at AS reactions_read_at,
                    {CHAT_METADATA}, {membership_visible} AS membership_visible
             FROM group_membership
             JOIN LATERAL (
                 SELECT kind, membership_message_visibility FROM groups
                 WHERE id = group_membership.chat_id LIMIT 1
             ) groups ON TRUE
             LEFT JOIN user_extra ON user_extra.uid = $1
             WHERE group_membership.uid = $1 AND group_membership.chat_id > $2
               AND (
                   SELECT m.id FROM messages m WHERE m.chat_id = group_membership.chat_id
                     AND m.id > COALESCE(group_membership.last_read_message_id, $5) AND {LIVE_MAIN}
                   ORDER BY m.id DESC LIMIT 1
               ) IS NOT NULL
         ), candidates AS MATERIALIZED (
             SELECT s.* FROM eligible s
             WHERE s.membership_visible OR (
                 SELECT m.id FROM messages m WHERE {main_unread} AND {NON_MEMBERSHIP_PREDICATE}
                 ORDER BY m.id DESC LIMIT 1
             ) IS NOT NULL
             ORDER BY s.chat_id LIMIT $3
         )
         SELECT s.*, {main_count} AS unread_message_count,
                FALSE AS has_unread_mention, FALSE AS has_unread_reaction
         FROM candidates s"
    )
});

static THREAD_COUNTS_SQL: LazyLock<String> = LazyLock::new(|| {
    let reply_count = capped_count(LIVE_REPLY);
    format!(
        "WITH eligible AS (
             SELECT ts.chat_id, ts.thread_root_id AS thread_id, ts.archived, ts.subscribed,
                    ts.last_read_message_id, ts.last_reactions_read_at AS reactions_read_at,
                    {CHAT_METADATA}
             FROM thread_user_states ts
             JOIN group_membership ON group_membership.chat_id = ts.chat_id AND group_membership.uid = $1
             JOIN groups ON groups.id = ts.chat_id
             JOIN messages root ON root.id = ts.thread_root_id AND root.chat_id = ts.chat_id AND {THREAD_ROOT}
             LEFT JOIN user_extra ON user_extra.uid = $1
             WHERE ts.uid = $1 AND ts.subscribed AND (ts.chat_id, ts.thread_root_id) > ($2, $3)
         ), candidates AS MATERIALIZED (
             SELECT s.* FROM eligible s
             WHERE (
                 SELECT m.id FROM messages m WHERE {LIVE_REPLY} ORDER BY m.id DESC LIMIT 1
             ) IS NOT NULL
             ORDER BY s.chat_id, s.thread_id LIMIT $5
         )
         SELECT s.*, {reply_count} AS unread_message_count,
                FALSE AS has_unread_mention, FALSE AS has_unread_reaction
         FROM candidates s"
    )
});

// Old reactions can target a newer scope (and vice versa); the earliest
// remaining read cursor bounds the author index scan before resolving targets.
static PAGE_ATTENTION_SQL: LazyLock<String> = LazyLock::new(|| {
    format!(
        "WITH recent_reactions AS MATERIALIZED (
             SELECT r.message_id, r.created_at
             FROM message_reactions r
             WHERE r.message_author_uid = $1 AND r.user_uid <> $1
               AND r.created_at > (SELECT CASE WHEN EXISTS (
                   SELECT 1 FROM message_reactions WHERE message_author_uid = $1 AND user_uid <> $1
               ) THEN LEAST(
                   (SELECT MIN(last_reactions_read_at) FROM group_membership WHERE uid = $1 AND chat_id > $2),
                   (SELECT MIN(last_reactions_read_at) FROM thread_user_states
                    WHERE uid = $1 AND subscribed AND (chat_id, thread_root_id) > ($2, $3))
               ) END)
         ), attention AS (
             SELECT chat_id, thread_id, MAX(mention_id) AS mention_id, MAX(reaction_at) AS reaction_at
             FROM (
                 SELECT chat_id, thread_root_id AS thread_id, MAX(message_id) AS mention_id,
                        NULL::timestamptz AS reaction_at
                 FROM message_mentions WHERE mentioned_uid = $1
                   AND chat_id >= $2 AND (chat_id, COALESCE(thread_root_id, 0)) > ($2, $3)
                 GROUP BY chat_id, thread_root_id
                 UNION ALL
                 SELECT target.chat_id, target.thread_id, NULL::bigint, MAX(r.created_at)
                 FROM recent_reactions r {REACTION_TARGET}
                 WHERE (target.chat_id, COALESCE(target.thread_id, 0)) > ($2, $3)
                 GROUP BY target.chat_id, target.thread_id
             ) signals
             GROUP BY chat_id, thread_id
         ), hydrated AS (
             SELECT {SCOPED_METADATA}, {CHAT_METADATA}, s.mention_id, s.reaction_at
             FROM attention s
             JOIN group_membership ON group_membership.chat_id = s.chat_id AND group_membership.uid = $1
             JOIN groups ON groups.id = s.chat_id
             LEFT JOIN user_extra ON user_extra.uid = $1
             LEFT JOIN thread_user_states ts ON ts.chat_id = s.chat_id AND ts.thread_root_id = s.thread_id
                  AND ts.uid = $1 AND ts.subscribed
             LEFT JOIN messages root ON root.id = ts.thread_root_id AND root.chat_id = s.chat_id AND {THREAD_ROOT}
             WHERE s.thread_id IS NULL OR root.id IS NOT NULL
         )
         SELECT *,
                0::bigint AS unread_message_count,
                COALESCE(kind <> 'dm' AND mention_id > COALESCE(last_read_message_id, 0), FALSE) AS has_unread_mention,
                COALESCE(reaction_at > reactions_read_at, FALSE) AS has_unread_reaction
         FROM hydrated
         WHERE (kind <> 'dm' AND mention_id > COALESCE(last_read_message_id, 0)) OR reaction_at > reactions_read_at
         ORDER BY chat_id, thread_id NULLS FIRST LIMIT $4"
    )
});

// The same indexed count predicates apply to a bounded set of exact scopes.
// Probe mentions per scope; scan the recipient's reactions once for the batch.
// A live text root can be opened before its first reply or after its last
// reply disappears. Only active, subscribed threads belong in list projections.
static SELECTED_SQL: LazyLock<String> = LazyLock::new(|| {
    let membership_visible = membership_visible();
    let main_count = main_count();
    let reply_count = capped_count(LIVE_REPLY);
    let main_mention = mention_exists("mm.thread_root_id IS NULL");
    let thread_mention = mention_exists("mm.thread_root_id = s.thread_id");
    format!(
        "WITH scopes AS MATERIALIZED (
             SELECT {SCOPED_METADATA}, {CHAT_METADATA}, {membership_visible} AS membership_visible,
                    root.has_thread IS FALSE AS empty_thread,
                    ts.thread_root_id IS NOT NULL AS has_thread_state, s.ordinality
             FROM unnest($2::bigint[], $3::bigint[]) WITH ORDINALITY AS s(chat_id, thread_id, ordinality)
             JOIN group_membership ON group_membership.chat_id = s.chat_id AND group_membership.uid = $1
             JOIN groups ON groups.id = s.chat_id
             LEFT JOIN user_extra ON user_extra.uid = $1
             LEFT JOIN thread_user_states ts ON ts.chat_id = s.chat_id AND ts.thread_root_id = s.thread_id
                  AND ts.uid = $1
             LEFT JOIN messages root ON root.id = s.thread_id AND root.chat_id = s.chat_id
                  AND root.reply_root_id IS NULL AND root.is_published
                  AND (root.has_thread OR (NOT $6 AND root.deleted_at IS NULL AND root.message_type = 'text'))
             WHERE s.thread_id IS NULL OR (root.id IS NOT NULL AND (NOT $6 OR ts.subscribed))
         ), unread_reactions AS (
             SELECT DISTINCT s.ordinality
             FROM message_reactions r {REACTION_TARGET}
             JOIN scopes s ON s.chat_id = target.chat_id
                  AND COALESCE(s.thread_id, 0) = COALESCE(target.thread_id, 0)
             WHERE r.message_author_uid = $1 AND r.user_uid <> $1
               AND r.created_at > (SELECT MIN(reactions_read_at) FROM scopes WHERE NOT empty_thread)
               AND r.created_at > s.reactions_read_at
         )
         SELECT s.*,
                CASE WHEN s.thread_id IS NULL THEN {main_count}
                     WHEN NOT s.empty_thread AND s.has_thread_state THEN {reply_count}
                     ELSE 0 END AS unread_message_count,
                CASE WHEN s.kind = 'dm' OR s.empty_thread THEN FALSE
                     WHEN s.thread_id IS NULL THEN {main_mention}
                     ELSE {thread_mention} END AS has_unread_mention,
                CASE WHEN s.empty_thread THEN FALSE
                     WHEN s.reactions_read_at IS NOT NULL THEN r.ordinality IS NOT NULL
                     ELSE EXISTS (
                         SELECT 1 FROM messages m JOIN message_reactions mr ON mr.message_id = m.id
                         WHERE m.reply_root_id = s.thread_id AND m.sender_uid = $1
                           AND m.deleted_at IS NULL AND m.is_published AND mr.user_uid <> $1
                     ) END AS has_unread_reaction
         FROM scopes s LEFT JOIN unread_reactions r USING (ordinality)
         ORDER BY s.ordinality"
    )
});

#[cfg(test)]
mod tests;
