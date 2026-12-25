pub(super) mod collection;

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use diesel::{dsl::now, prelude::*, sql_types::Timestamptz};

use super::{
    chat_list::SelectedChatListRow,
    dto::conversations::{ConversationRef, UnreadCategory, UnreadState},
    unread::activity::{self, Probe},
};
use crate::{
    features::{
        identity::dto::users::ChatSettings,
        messages::{
            system_messages::{hides_membership_messages, membership_allowed},
            threads::ThreadListRow,
        },
        notifications::preferences::{ChatNotificationSetting, NotificationDefaults},
    },
    models::{GroupKind, MessageType},
    schema::{group_membership as gm, groups, messages, thread_user_states as ts, user_extra},
};

#[derive(Clone, Copy)]
pub(crate) enum Selection {
    Unread,
    List,
}

pub(super) struct Prepared {
    pub(super) state: UnreadState,
    pub(super) probe: Option<Probe>,
}

pub(super) struct Account {
    pub(super) show_membership_messages: bool,
    pub(super) defaults: NotificationDefaults,
    at: DateTime<Utc>,
}

/// List sync needs both display and notification settings; load them together.
pub(super) fn list_account(
    conn: &mut PgConnection,
    uid: i32,
) -> QueryResult<(ChatSettings, Account)> {
    let row = user_extra::table
        .find(uid)
        .select((
            user_extra::show_membership_messages,
            user_extra::show_unread_message_count,
            (
                user_extra::mute_group_chats_by_default,
                user_extra::mute_direct_chats_by_default,
            ),
            now.into_sql::<Timestamptz>(),
        ))
        .first::<(bool, bool, NotificationDefaults, DateTime<Utc>)>(conn)
        .optional()?;
    let (show, show_unread_message_count, defaults, at) = match row {
        Some(row) => row,
        None => (
            true,
            false,
            NotificationDefaults::default(),
            diesel::select(now.into_sql::<Timestamptz>()).get_result(conn)?,
        ),
    };
    Ok((
        ChatSettings {
            show_membership_messages: show,
            show_unread_message_count,
        },
        Account {
            show_membership_messages: show,
            defaults,
            at,
        },
    ))
}

#[derive(Queryable)]
struct Chat {
    chat_id: i64,
    kind: GroupKind,
    archived: bool,
    last_read_message_id: Option<i64>,
    reactions_read_at: DateTime<Utc>,
    setting: ChatNotificationSetting,
    membership_allowed: bool,
}

impl Chat {
    fn prepare(self, uid: i32, account: &Account) -> Prepared {
        let conversation = ConversationRef {
            chat_id: self.chat_id,
            thread_id: None,
        };
        let state = UnreadState {
            conversation,
            category: match self.kind {
                GroupKind::Group => UnreadCategory::Group,
                GroupKind::Dm => UnreadCategory::Dm,
            },
            archived: self.archived,
            muted: self
                .setting
                .is_muted(self.kind, account.defaults, account.at),
            muted_until: self.setting.muted_until,
            mute_override: self.setting.mute_override,
            subscribed: None,
            last_read_message_id: self.last_read_message_id,
            reactions_read_at: Some(self.reactions_read_at),
            unread_message_count: 0,
            has_unread_mention: false,
            has_unread_reaction: false,
        };
        let probe = Probe {
            uid,
            conversation,
            last_read_message_id: self.last_read_message_id,
            reactions_read_at: Some(self.reactions_read_at),
            hide_membership_messages: hides_membership_messages(
                account.show_membership_messages && self.membership_allowed,
                self.kind,
                None,
            ),
            count_messages: true,
            check_mentions: self.kind != GroupKind::Dm,
        };
        Prepared {
            state,
            probe: Some(probe),
        }
    }
}

pub(super) fn list_chat(uid: i32, row: &SelectedChatListRow, account: &Account) -> Prepared {
    let chat = &row.row;
    Chat {
        chat_id: chat.chat_id,
        kind: chat.kind,
        archived: chat.archived,
        last_read_message_id: chat.last_read_message_id,
        reactions_read_at: row.reactions_read_at,
        setting: chat.notification_setting,
        membership_allowed: chat.membership_allowed,
    }
    .prepare(uid, account)
}

#[derive(Queryable)]
struct Thread {
    chat_id: i64,
    root_id: i64,
    kind: GroupKind,
    active: bool,
    subscribed: Option<bool>,
    archived: Option<bool>,
    muted: Option<bool>,
    last_read_message_id: Option<i64>,
    reactions_read_at: Option<DateTime<Utc>>,
}

impl Thread {
    fn prepare(self, uid: i32) -> Prepared {
        let conversation = ConversationRef {
            chat_id: self.chat_id,
            thread_id: Some(self.root_id),
        };
        let archived = self.archived.unwrap_or(false);
        let state = UnreadState {
            conversation,
            category: UnreadCategory::Thread,
            archived,
            muted: archived || self.muted.unwrap_or(false),
            muted_until: None,
            mute_override: None,
            subscribed: Some(self.subscribed.unwrap_or(false)),
            last_read_message_id: self.last_read_message_id,
            reactions_read_at: self.reactions_read_at,
            unread_message_count: 0,
            has_unread_mention: false,
            has_unread_reaction: false,
        };
        let probe = self.active.then_some(Probe {
            uid,
            conversation,
            last_read_message_id: self.last_read_message_id,
            reactions_read_at: self.reactions_read_at,
            hide_membership_messages: false,
            count_messages: self.subscribed.is_some(),
            check_mentions: self.kind != GroupKind::Dm,
        });
        Prepared { state, probe }
    }
}

pub(super) fn list_thread(uid: i32, row: &ThreadListRow) -> Prepared {
    Thread {
        chat_id: row.chat_id,
        root_id: row.thread_root_id,
        kind: row.chat_kind,
        active: true,
        subscribed: Some(true),
        archived: Some(row.archived),
        muted: Some(row.muted),
        last_read_message_id: row.last_read_message_id,
        reactions_read_at: Some(row.last_reactions_read_at),
    }
    .prepare(uid)
}

#[derive(Queryable)]
struct SelectedThread {
    thread: Thread,
    live: bool,
    message_type: MessageType,
}

macro_rules! thread_columns {
    () => {
        (
            messages::chat_id,
            messages::id,
            groups::kind,
            messages::has_thread,
            ts::subscribed.nullable(),
            ts::archived.nullable(),
            ts::muted.nullable(),
            ts::last_read_message_id.nullable(),
            ts::last_reactions_read_at.nullable(),
        )
    };
}

macro_rules! chat_columns {
    () => {
        (
            gm::chat_id,
            groups::kind,
            gm::archived,
            gm::last_read_message_id,
            gm::last_reactions_read_at,
            (gm::muted_until, gm::mute_override),
            membership_allowed(),
        )
    };
}

fn chats(conn: &mut PgConnection, uid: i32, ids: &[i64]) -> QueryResult<Vec<Chat>> {
    gm::table
        .inner_join(groups::table)
        .filter(gm::uid.eq(uid))
        .filter(gm::chat_id.eq_any(ids))
        .select(chat_columns!())
        .load(conn)
}

pub(super) fn active_main_chats(conn: &mut PgConnection, uid: i32) -> QueryResult<Vec<Probe>> {
    let (_, account) = list_account(conn, uid)?;
    gm::table
        .inner_join(groups::table)
        .filter(gm::uid.eq(uid))
        .filter(gm::archived.eq(false))
        .select(chat_columns!())
        .load_iter::<Chat, diesel::connection::DefaultLoadingMode>(conn)?
        .filter_map(|row| {
            let prepared = match row {
                Ok(chat) => chat.prepare(uid, &account),
                Err(error) => return Some(Err(error)),
            };
            if prepared.state.muted {
                return None;
            }
            prepared.probe.map(Ok)
        })
        .collect()
}

fn selected_threads(
    conn: &mut PgConnection,
    uid: i32,
    roots: &[i64],
    selection: Selection,
) -> QueryResult<Vec<Thread>> {
    let rows = messages::table
        .inner_join(gm::table.on(gm::chat_id.eq(messages::chat_id).and(gm::uid.eq(uid))))
        .inner_join(groups::table.on(groups::id.eq(messages::chat_id)))
        .left_join(
            ts::table.on(ts::chat_id
                .eq(messages::chat_id)
                .and(ts::thread_root_id.eq(messages::id))
                .and(ts::uid.eq(uid))),
        )
        .filter(messages::id.eq_any(roots))
        .filter(messages::reply_root_id.is_null())
        .filter(messages::is_published)
        .select((
            thread_columns!(),
            messages::deleted_at.is_null(),
            messages::message_type,
        ))
        .load::<SelectedThread>(conn)?;
    Ok(rows
        .into_iter()
        .filter(|row| match selection {
            Selection::Unread => {
                row.thread.active || (row.live && row.message_type.can_start_thread())
            }
            Selection::List => row.thread.active && row.thread.subscribed == Some(true),
        })
        .map(|row| row.thread)
        .collect())
}

/// Select only cursor and visibility metadata. Callers validate and deduplicate keys.
pub(super) fn prepare_selected(
    conn: &mut PgConnection,
    uid: i32,
    scopes: &[ConversationRef],
    selection: Selection,
    account: Option<&Account>,
) -> QueryResult<Vec<Prepared>> {
    let (mut chat_ids, mut roots) = (Vec::new(), Vec::new());
    for scope in scopes {
        if let Some(root) = scope.thread_id {
            roots.push(root);
        } else {
            chat_ids.push(scope.chat_id);
        }
    }
    let mut by_scope = HashMap::with_capacity(scopes.len());
    if !chat_ids.is_empty() {
        for chat in chats(conn, uid, &chat_ids)? {
            let prepared = chat.prepare(uid, account.expect("chat account settings"));
            by_scope.insert(prepared.state.conversation, prepared);
        }
    }
    if !roots.is_empty() {
        for thread in selected_threads(conn, uid, &roots, selection)? {
            let prepared = thread.prepare(uid);
            by_scope.insert(prepared.state.conversation, prepared);
        }
    }
    Ok(scopes
        .iter()
        .filter_map(|scope| by_scope.remove(scope))
        .collect())
}

/// Fill activity once for a mixed batch; inactive empty threads remain explicit zeroes.
pub(super) fn with_activity(
    conn: &mut PgConnection,
    mut rows: Vec<Prepared>,
) -> QueryResult<Vec<UnreadState>> {
    let probes: Vec<_> = rows.iter().filter_map(|row| row.probe).collect();
    let activity = activity::load(conn, &probes)?;
    for (row, activity) in rows
        .iter_mut()
        .filter(|row| row.probe.is_some())
        .zip(activity)
    {
        row.state.unread_message_count = activity.messages;
        row.state.has_unread_mention = activity.mentioned;
        row.state.has_unread_reaction = activity.reacted;
    }
    Ok(rows.into_iter().map(|row| row.state).collect())
}

pub(crate) fn load_selected(
    conn: &mut PgConnection,
    uid: i32,
    scopes: &[ConversationRef],
    selection: Selection,
) -> QueryResult<Vec<UnreadState>> {
    let account = scopes
        .iter()
        .any(|scope| scope.thread_id.is_none())
        .then(|| list_account(conn, uid).map(|(_, account)| account))
        .transpose()?;
    let rows = prepare_selected(conn, uid, scopes, selection, account.as_ref())?;
    with_activity(conn, rows)
}

/// Authorized main chats and active subscribed threads, ordered by conversation key.
/// Each source is bounded before merging, so a continuation never scans an earlier page.
pub(super) fn candidates(
    conn: &mut PgConnection,
    uid: i32,
    after: Option<ConversationRef>,
    limit: Option<i64>,
) -> QueryResult<Vec<Prepared>> {
    let mut rows = Vec::new();
    collection::visit(
        conn,
        collection::Target::Snapshot { uid, after, limit },
        |row, _| rows.push(row),
    )?;
    rows.sort_unstable_by_key(|row| {
        (
            row.state.conversation.chat_id,
            row.state.conversation.thread_id,
        )
    });
    if let Some(limit) = limit {
        rows.truncate(limit as usize);
    }
    Ok(rows)
}

#[cfg(test)]
#[path = "selection_tests.rs"]
mod tests;
