//! Account reads share selection, not aggregation. Fetch preferences once per
//! recipient and group metadata once per chat, not once per subscription.
use std::collections::HashMap;

use chrono::{DateTime, Utc};
use diesel::{
    dsl::{now, sql},
    prelude::*,
    sql_types::{Bool, Timestamptz},
};

use super::{Account, Chat, Prepared, Thread};
use crate::{
    features::{
        inbox::dto::conversations::ConversationRef,
        notifications::preferences::{ChatNotificationSetting, NotificationDefaults},
    },
    models::{GroupKind, GroupRole, MembershipMessageVisibility},
    schema::{group_membership as gm, groups, messages, thread_user_states as ts, user_extra},
};

#[derive(Queryable)]
struct Membership {
    uid: i32,
    chat_id: i64,
    role: GroupRole,
    archived: bool,
    last_read_message_id: Option<i64>,
    reactions_read_at: DateTime<Utc>,
    setting: ChatNotificationSetting,
}

#[derive(Queryable)]
struct Subscription {
    uid: i32,
    chat_id: i64,
    root: i64,
    archived: bool,
    muted: bool,
    last_read_message_id: Option<i64>,
    reactions_read_at: DateTime<Utc>,
}

// Whole accounts are sparse. Stop each probe at the first possible match,
// before transferring rows or looking up group settings. These are candidates,
// not counts: visibility and live reaction targets are checked by activity.
// Scalar LIMITs keep PostgreSQL on the scope indexes instead of hashing history.
static MAIN_SIGNAL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!("(
    (SELECT 1 FROM messages m WHERE m.chat_id = group_membership.chat_id
        AND m.reply_root_id IS NULL AND m.is_published AND m.deleted_at IS NULL AND {}
        AND m.id > COALESCE(group_membership.last_read_message_id, 0) LIMIT 1) IS NOT NULL OR
    (SELECT 1 FROM message_mentions m WHERE m.mentioned_uid = group_membership.uid
        AND m.chat_id = group_membership.chat_id AND m.thread_root_id IS NULL
        AND m.message_id > COALESCE(group_membership.last_read_message_id, 0) LIMIT 1) IS NOT NULL OR
    (SELECT 1 FROM message_reactions r WHERE r.message_author_uid = group_membership.uid
        AND r.chat_id = group_membership.chat_id AND r.thread_id IS NULL
        AND r.created_at > group_membership.last_reactions_read_at LIMIT 1) IS NOT NULL
)",crate::features::messages::system_messages::NOT_THREAD_NOTICE)
});

const THREAD_SIGNAL: &str = "(
    (SELECT 1 FROM messages m WHERE m.reply_root_id = thread_user_states.thread_root_id
        AND m.is_published AND m.deleted_at IS NULL
        AND m.id > COALESCE(thread_user_states.last_read_message_id, 0) LIMIT 1) IS NOT NULL OR
    (SELECT 1 FROM message_mentions m WHERE m.mentioned_uid = thread_user_states.uid
        AND m.chat_id = thread_user_states.chat_id AND m.thread_root_id = thread_user_states.thread_root_id
        AND m.message_id > COALESCE(thread_user_states.last_read_message_id, 0) LIMIT 1) IS NOT NULL OR
    (SELECT 1 FROM message_reactions r WHERE r.message_author_uid = thread_user_states.uid
        AND r.chat_id = thread_user_states.chat_id AND r.thread_id = thread_user_states.thread_root_id
        AND r.created_at > thread_user_states.last_reactions_read_at LIMIT 1) IS NOT NULL
)";

/// A continuation needs its boundary chat for authorization, but must not
/// emit that chat again. Later parents cannot precede the first `limit` chats.
fn memberships(
    conn: &mut PgConnection,
    uids: &[i32],
    after: Option<ConversationRef>,
    limit: Option<i64>,
    parents: Option<&[i64]>,
    badges: bool,
) -> QueryResult<Vec<Membership>> {
    let mut query = gm::table
        .filter(gm::uid.eq_any(uids))
        .select((
            gm::uid,
            gm::chat_id,
            gm::role,
            gm::archived,
            gm::last_read_message_id,
            gm::last_reactions_read_at,
            (gm::muted_until, gm::mute_override),
        ))
        .into_boxed();
    if let Some(key) = after {
        query = query.filter(gm::chat_id.ge(key.chat_id));
    }
    if let Some(parents) = parents {
        let signal = sql::<Bool>(&MAIN_SIGNAL);
        query = if badges {
            query.filter(
                gm::chat_id
                    .eq_any(parents)
                    .or(gm::archived.eq(false).and(signal)),
            )
        } else {
            query.filter(gm::chat_id.eq_any(parents).or(signal))
        };
    }
    if let Some(limit) = limit {
        query = query
            .order(gm::chat_id)
            .limit(limit + i64::from(after.is_some()));
    }
    query.load(conn)
}

fn subscriptions(
    conn: &mut PgConnection,
    uids: &[i32],
    chats: &[i64],
    after: Option<ConversationRef>,
    limit: Option<i64>,
) -> QueryResult<Vec<Subscription>> {
    // A recalled root with live replies is still an active conversation.
    let mut query = ts::table
        .inner_join(
            messages::table.on(messages::id
                .eq(ts::thread_root_id)
                .and(messages::chat_id.eq(ts::chat_id))),
        )
        .filter(ts::uid.eq_any(uids))
        .filter(ts::subscribed)
        .filter(messages::reply_root_id.is_null())
        .filter(messages::is_published)
        .filter(messages::has_thread)
        .select((
            ts::uid,
            ts::chat_id,
            ts::thread_root_id,
            ts::archived,
            ts::muted,
            ts::last_read_message_id,
            ts::last_reactions_read_at,
        ))
        .into_boxed();
    if let Some(key) = after {
        query = query.filter(
            ts::chat_id.gt(key.chat_id).or(ts::chat_id
                .eq(key.chat_id)
                .and(ts::thread_root_id.gt(key.thread_id.unwrap_or(0)))),
        );
    }
    if let Some(limit) = limit {
        // Only a single-user page has a limit. Exclude inaccessible roots
        // before LIMIT so a stale subscription cannot shorten the page.
        query = query
            .filter(ts::chat_id.eq_any(chats))
            .order((ts::chat_id, ts::thread_root_id))
            .limit(limit);
    } else {
        query = query.filter(sql::<Bool>(THREAD_SIGNAL));
    }
    query.load(conn)
}

pub(in crate::features::inbox) enum Target<'a> {
    Snapshot {
        uid: i32,
        after: Option<ConversationRef>,
        limit: Option<i64>,
    },
    Badges(&'a [i32]),
}

fn distinct_chats(ids: impl Iterator<Item = i64>) -> Vec<i64> {
    let mut chats: Vec<_> = ids.collect();
    chats.sort_unstable();
    chats.dedup();
    chats
}

pub(in crate::features::inbox) fn visit(
    conn: &mut PgConnection,
    target: Target<'_>,
    mut emit: impl FnMut(Prepared, bool),
) -> QueryResult<()> {
    let (uids, after, limit) = match &target {
        Target::Snapshot { uid, after, limit } => (std::slice::from_ref(uid), *after, *limit),
        Target::Badges(uids) => (*uids, None, None),
    };
    let (members, chats, threads) = if limit.is_some() {
        // Bound continuation reads by authorized parents before paging threads.
        let members = memberships(conn, uids, after, limit, None, false)?;
        let chats = distinct_chats(members.iter().map(|m| m.chat_id));
        let threads = subscriptions(conn, uids, &chats, after, limit)?;
        (members, chats, threads)
    } else {
        // An active thread can contribute even if its parent is read or archived.
        let badges = matches!(target, Target::Badges(_));
        let mut threads = subscriptions(conn, uids, &[], after, None)?;
        if badges {
            threads.retain(|t| !t.archived);
        }
        let parents = distinct_chats(threads.iter().map(|t| t.chat_id));
        let members = memberships(conn, uids, after, None, Some(&parents), badges)?;
        let chats = distinct_chats(members.iter().map(|m| m.chat_id));
        (members, chats, threads)
    };
    if members.is_empty() {
        return Ok(());
    }
    let mut metadata = HashMap::with_capacity(chats.len());
    for ids in chats.chunks(1024) {
        metadata.extend(
            groups::table
                .filter(groups::id.eq_any(ids))
                .select((
                    groups::id,
                    (groups::kind, groups::membership_message_visibility),
                ))
                .load::<(i64, (GroupKind, MembershipMessageVisibility))>(conn)?,
        );
    }
    let at = diesel::select(now.into_sql::<Timestamptz>()).get_result(conn)?;
    let preferences: HashMap<_, _> = user_extra::table
        .filter(user_extra::uid.eq_any(uids))
        .select((
            user_extra::uid,
            (
                user_extra::show_membership_messages,
                user_extra::show_unread_message_count,
                (
                    user_extra::mute_group_chats_by_default,
                    user_extra::mute_direct_chats_by_default,
                ),
            ),
        ))
        .load::<(i32, (bool, bool, NotificationDefaults))>(conn)?
        .into_iter()
        .collect();
    let mut parents: HashMap<_, _> = threads.iter().map(|t| ((t.uid, t.chat_id), None)).collect();
    for m in members {
        let Some(&(kind, visibility)) = metadata.get(&m.chat_id) else {
            continue;
        };
        let (show_membership_messages, message_mode, defaults) = preferences
            .get(&m.uid)
            .copied()
            .unwrap_or((true, false, NotificationDefaults::default()));
        if let Some(parent) = parents.get_mut(&(m.uid, m.chat_id)) {
            *parent = Some((kind, message_mode));
        }
        if after.is_some_and(|key| key.chat_id == m.chat_id) {
            continue;
        }
        let chat = Chat {
            chat_id: m.chat_id,
            kind,
            archived: m.archived,
            last_read_message_id: m.last_read_message_id,
            reactions_read_at: m.reactions_read_at,
            setting: m.setting,
            membership_allowed: visibility.allows(Some(&m.role)),
        };
        emit(
            chat.prepare(
                m.uid,
                &Account {
                    show_membership_messages,
                    defaults,
                    at,
                },
            ),
            message_mode,
        );
    }
    for s in threads {
        let Some((kind, message_mode)) = parents[&(s.uid, s.chat_id)] else {
            continue;
        };
        let thread = Thread {
            chat_id: s.chat_id,
            root_id: s.root,
            kind,
            active: true,
            subscribed: Some(true),
            archived: Some(s.archived),
            muted: Some(s.muted),
            last_read_message_id: s.last_read_message_id,
            reactions_read_at: Some(s.reactions_read_at),
        };
        emit(thread.prepare(s.uid), message_mode);
    }
    Ok(())
}
