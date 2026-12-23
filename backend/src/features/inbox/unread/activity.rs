//! Read activity for already authorized conversations. Inbox supplies visibility and
//! read positions. Neither membership nor notification settings are fetched here.
use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use diesel::{
    connection::DefaultLoadingMode,
    prelude::*,
    sql_query,
    sql_types::{Array, BigInt, Integer, Nullable, Timestamptz},
};

use super::super::dto::conversations::ConversationRef;
use crate::{
    constants::MAX_UNREAD_COUNT,
    features::messages::system_messages::{NON_MEMBERSHIP_PREDICATE, NOT_THREAD_NOTICE},
};

#[derive(Clone, Copy)]
pub(crate) struct Probe {
    pub uid: i32,
    pub conversation: ConversationRef,
    pub last_read_message_id: Option<i64>,
    pub reactions_read_at: Option<DateTime<Utc>>,
    pub hide_membership_messages: bool,
    /// An open thread with no saved state can still have directed attention.
    pub count_messages: bool,
    pub check_mentions: bool,
}

#[derive(Default, Clone, Copy)]
pub(crate) struct Activity {
    pub messages: i64,
    pub mentioned: bool,
    pub reacted: bool,
}

pub(crate) fn load(conn: &mut PgConnection, scopes: &[Probe]) -> QueryResult<Vec<Activity>> {
    let mut result = attention(conn, scopes)?;
    for (activity, count) in result
        .iter_mut()
        .zip(messages(conn, scopes, MAX_UNREAD_COUNT)?)
    {
        activity.messages = count;
    }
    Ok(result)
}

// Diesel cannot express a batch of distinct lower bounds with a LIMIT per
// conversation. Keep the three range scans separate to match the partial indexes.
fn range_query(predicate: &str) -> String {
    format!(
        "SELECT (SELECT count(*) FROM (
                 SELECT 1 FROM messages m WHERE {predicate}
                   AND m.id > s.cursor AND m.deleted_at IS NULL AND m.is_published
                 ORDER BY m.id DESC LIMIT $3
             ) visible) AS amount
             FROM unnest($1::bigint[], $2::bigint[]) WITH ORDINALITY AS s(id, cursor, ord)
             ORDER BY s.ord"
    )
}

static MAIN: LazyLock<String> = LazyLock::new(|| {
    format!("m.chat_id = s.id AND m.reply_root_id IS NULL AND {NOT_THREAD_NOTICE}")
});
static CHAT: LazyLock<String> = LazyLock::new(|| range_query(&MAIN));
static FILTERED: LazyLock<String> =
    LazyLock::new(|| range_query(&format!("{} AND {NON_MEMBERSHIP_PREDICATE}", *MAIN)));
const REPLIES: &str = "m.reply_root_id = s.id";
static THREAD: LazyLock<String> = LazyLock::new(|| range_query(REPLIES));

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::features::inbox) enum WindowKind {
    Chat,
    Filtered,
    Thread,
}

impl Probe {
    pub(in crate::features::inbox) fn window_key(&self) -> (WindowKind, i64) {
        if let Some(root) = self.conversation.thread_id {
            (WindowKind::Thread, root)
        } else if self.hide_membership_messages {
            (WindowKind::Filtered, self.conversation.chat_id)
        } else {
            (WindowKind::Chat, self.conversation.chat_id)
        }
    }
}

// Like range_query, each input needs its own indexed LIMIT. ARRAY preserves
// descending order and returns one row even when there are no eligible IDs.
fn window_query(predicate: &str) -> String {
    format!(
        "SELECT ARRAY(
        SELECT m.id FROM messages m WHERE {predicate}
          AND m.id > s.cursor AND m.deleted_at IS NULL AND m.is_published
        ORDER BY m.id DESC LIMIT s.cap
    ) AS ids FROM unnest($1::bigint[], $2::bigint[], $3::bigint[])
      WITH ORDINALITY AS s(id, cursor, cap, ord) ORDER BY s.ord"
    )
}

pub(in crate::features::inbox) fn visit_windows(
    conn: &mut PgConnection,
    kind: WindowKind,
    bounds: impl ExactSizeIterator<Item = (i64, i64, i64)>,
    mut visit: impl FnMut(usize, &[i64]),
) -> QueryResult<()> {
    #[derive(QueryableByName)]
    struct Window {
        #[diesel(sql_type = Array<BigInt>)]
        ids: Vec<i64>,
    }
    static CHAT_IDS: LazyLock<String> = LazyLock::new(|| window_query(&MAIN));
    static FILTERED_IDS: LazyLock<String> =
        LazyLock::new(|| window_query(&format!("{} AND {NON_MEMBERSHIP_PREDICATE}", *MAIN)));
    static THREAD_IDS: LazyLock<String> = LazyLock::new(|| window_query(REPLIES));
    let query = match kind {
        WindowKind::Chat => &CHAT_IDS,
        WindowKind::Filtered => &FILTERED_IDS,
        WindowKind::Thread => &THREAD_IDS,
    };
    let mut ids = Vec::with_capacity(bounds.len());
    let mut cursors = Vec::with_capacity(bounds.len());
    let mut limits = Vec::with_capacity(bounds.len());
    for (id, cursor, limit) in bounds {
        ids.push(id);
        cursors.push(cursor);
        limits.push(limit);
    }
    let rows = sql_query(query.as_str())
        .bind::<Array<BigInt>, _>(ids)
        .bind::<Array<BigInt>, _>(cursors)
        .bind::<Array<BigInt>, _>(limits)
        .load_iter::<Window, DefaultLoadingMode>(conn)?;
    for (index, row) in rows.enumerate() {
        visit(index, &row?.ids);
    }
    Ok(())
}

/// Each chat has its own cursor. A scalar LIMIT keeps the indexed range probe
/// correlated; the outer EXISTS stops at the first qualifying chat.
pub(in crate::features::inbox) fn has_main_messages(
    conn: &mut PgConnection,
    probes: &[Probe],
) -> QueryResult<bool> {
    #[derive(QueryableByName)]
    struct Hit {
        #[diesel(sql_type = diesel::sql_types::Bool)]
        found: bool,
    }
    fn query(predicate: &str) -> String {
        format!(
            "SELECT EXISTS (
                SELECT 1 FROM unnest($1::bigint[], $2::bigint[]) AS s(id, cursor)
                WHERE (SELECT 1 FROM messages m WHERE {predicate}
                    AND m.id > s.cursor AND m.deleted_at IS NULL AND m.is_published
                    LIMIT 1) IS NOT NULL
             ) AS found"
        )
    }
    static ALL: LazyLock<String> = LazyLock::new(|| query(&MAIN));
    static VISIBLE: LazyLock<String> =
        LazyLock::new(|| query(&format!("{} AND {NON_MEMBERSHIP_PREDICATE}", *MAIN)));
    for (hidden, sql) in [(false, &ALL), (true, &VISIBLE)] {
        let (ids, cursors): (Vec<_>, Vec<_>) = probes
            .iter()
            .filter(|p| p.hide_membership_messages == hidden)
            .map(|p| {
                (
                    p.conversation.chat_id,
                    super::service::unread_cursor(p.last_read_message_id),
                )
            })
            .unzip();
        if !ids.is_empty()
            && sql_query(sql.as_str())
                .bind::<Array<BigInt>, _>(ids)
                .bind::<Array<BigInt>, _>(cursors)
                .get_result::<Hit>(conn)?
                .found
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn messages(
    conn: &mut PgConnection,
    scopes: &[Probe],
    limit: i64,
) -> QueryResult<Vec<i64>> {
    #[derive(QueryableByName)]
    struct Count {
        #[diesel(sql_type = BigInt)]
        amount: i64,
    }
    let mut counts = vec![0; scopes.len()];
    for (thread, hidden, query) in [
        (false, false, &CHAT),
        (false, true, &FILTERED),
        (true, false, &THREAD),
    ] {
        let selected = scopes.iter().enumerate().filter(|(_, s)| {
            s.count_messages
                && s.conversation.thread_id.is_some() == thread
                && (thread || s.hide_membership_messages == hidden)
        });
        let (ids, bounds): (Vec<_>, Vec<_>) = selected
            .clone()
            .map(|(_, s)| {
                let key = s.conversation.thread_id.unwrap_or(s.conversation.chat_id);
                (key, s.last_read_message_id.unwrap_or(i64::MIN))
            })
            .unzip();
        if ids.is_empty() {
            continue;
        }
        let rows = sql_query(query.as_str())
            .bind::<Array<BigInt>, _>(ids)
            .bind::<Array<BigInt>, _>(bounds)
            .bind::<BigInt, _>(limit)
            .load_iter::<Count, DefaultLoadingMode>(conn)?;
        for ((index, _), row) in selected.zip(rows) {
            counts[index] = row?.amount;
        }
    }
    Ok(counts)
}

// A single indexed existence probe per scope. Separate NULL and non-NULL
// predicates let PostgreSQL use all columns of the scope indexes.
const MENTION: &str =
    "SELECT s.ord FROM unnest($1::integer[], $2::bigint[], $3::bigint[], $4::bigint[])
    WITH ORDINALITY AS s(uid, chat, root, cursor, ord)
    WHERE CASE WHEN s.root IS NULL THEN EXISTS (
        SELECT 1 FROM message_mentions WHERE mentioned_uid=s.uid AND chat_id=s.chat
            AND thread_root_id IS NULL AND message_id>s.cursor)
    ELSE EXISTS (
        SELECT 1 FROM message_mentions WHERE mentioned_uid=s.uid AND chat_id=s.chat
            AND thread_root_id=s.root AND message_id>s.cursor) END";

static REACTION: LazyLock<String> = LazyLock::new(|| {
    let exists = |root: &str| {
        format!(
            "EXISTS (
        SELECT 1 FROM message_reactions r JOIN messages m ON m.id=r.message_id
        WHERE r.message_author_uid=s.uid AND r.chat_id=s.chat AND {root}
          AND r.created_at>COALESCE(s.cursor, '-infinity'::timestamptz) AND r.user_uid<>s.uid
          AND m.is_published AND m.deleted_at IS NULL)"
        )
    };
    format!(
        "SELECT s.ord FROM unnest($1::integer[], $2::bigint[], $3::bigint[], $4::timestamptz[])
        WITH ORDINALITY AS s(uid, chat, root, cursor, ord)
        WHERE CASE WHEN s.root IS NULL THEN {} ELSE {} END",
        exists("r.thread_id IS NULL"),
        exists("r.thread_id=s.root")
    )
});

pub(crate) fn attention(conn: &mut PgConnection, scopes: &[Probe]) -> QueryResult<Vec<Activity>> {
    #[derive(QueryableByName)]
    struct Hit {
        #[diesel(sql_type = BigInt)]
        ord: i64,
    }
    if scopes.is_empty() {
        return Ok(Vec::new());
    }
    let mut result = vec![Activity::default(); scopes.len()];
    let users: Vec<_> = scopes.iter().map(|s| s.uid).collect();
    let chats: Vec<_> = scopes.iter().map(|s| s.conversation.chat_id).collect();
    let roots: Vec<_> = scopes.iter().map(|s| s.conversation.thread_id).collect();
    if scopes.iter().any(|s| s.check_mentions) {
        let bounds: Vec<_> = scopes
            .iter()
            .map(|s| {
                if s.check_mentions {
                    s.last_read_message_id.unwrap_or(0)
                } else {
                    i64::MAX
                }
            })
            .collect();
        for hit in sql_query(MENTION)
            .bind::<Array<Integer>, _>(&users)
            .bind::<Array<BigInt>, _>(&chats)
            .bind::<Array<Nullable<BigInt>>, _>(&roots)
            .bind::<Array<BigInt>, _>(bounds)
            .load_iter::<Hit, DefaultLoadingMode>(conn)?
        {
            result[hit?.ord as usize - 1].mentioned = true;
        }
    }
    let cursors: Vec<_> = scopes.iter().map(|s| s.reactions_read_at).collect();
    for hit in sql_query(REACTION.as_str())
        .bind::<Array<Integer>, _>(users)
        .bind::<Array<BigInt>, _>(chats)
        .bind::<Array<Nullable<BigInt>>, _>(roots)
        .bind::<Array<Nullable<Timestamptz>>, _>(cursors)
        .load_iter::<Hit, DefaultLoadingMode>(conn)?
    {
        result[hit?.ord as usize - 1].reacted = true;
    }
    Ok(result)
}
