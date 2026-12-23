use chrono::{DateTime, Utc};
use diesel::prelude::*;

use crate::{
    features::{messages::system_messages, notifications::preferences::ChatNotificationSetting},
    models::{GroupKind, Message},
    schema::{group_membership, groups, media, messages},
};

#[derive(Queryable)]
pub(crate) struct SelectedChatListRow {
    pub row: ChatListRow,
    pub reactions_read_at: DateTime<Utc>,
}

#[derive(Queryable)]
pub(crate) struct ChatListRow {
    pub chat_id: i64,
    pub name: String,
    pub avatar_key: Option<String>,
    pub last_message_at: Option<DateTime<Utc>>,
    pub last_read_message_id: Option<i64>,
    pub last_message: Option<Message>,
    pub notification_setting: ChatNotificationSetting,
    pub archived: bool,
    pub kind: GroupKind,
    pub dm_uid1: Option<i32>,
    pub dm_uid2: Option<i32>,
    pub membership_visibility: crate::models::MembershipMessageVisibility,
    pub membership_allowed: bool,
}

macro_rules! chat_base_query {
    ($uid:expr, $last_id:expr) => {
        groups::table
            .inner_join(group_membership::table)
            .left_join(
                messages::table.on(messages::id.nullable().eq(diesel::dsl::sql::<
                    diesel::sql_types::Nullable<diesel::sql_types::BigInt>,
                >($last_id))),
            )
            .filter(group_membership::uid.eq($uid))
    };
}

macro_rules! chat_columns {
    () => {
        (
            groups::id,
            groups::name,
            media::table
                .select(media::storage_key)
                .filter(media::id.nullable().eq(groups::avatar_image_id))
                .filter(media::deleted_at.is_null())
                .single_value(),
            groups::last_message_at,
            group_membership::last_read_message_id,
            messages::all_columns.nullable(),
            (
                group_membership::muted_until,
                group_membership::mute_override,
            ),
            group_membership::archived,
            groups::kind,
            groups::dm_uid1,
            groups::dm_uid2,
            groups::membership_message_visibility,
            system_messages::membership_allowed(),
        )
    };
}

macro_rules! chat_projection {
    ($query:expr) => {
        $query.select(chat_columns!())
    };
}

fn visible_last_message_id(hide_membership_messages: bool) -> String {
    format!(
        "CASE WHEN groups.kind = 'group' AND ({} OR NOT {}) THEN (
           SELECT id FROM messages WHERE chat_id = groups.id
             AND is_published = true AND reply_root_id IS NULL
             AND deleted_at IS NULL AND {} AND {}
           ORDER BY id DESC LIMIT 1
         ) ELSE groups.last_message_id END",
        hide_membership_messages,
        system_messages::MEMBERSHIP_ALLOWED_PREDICATE,
        system_messages::NON_MEMBERSHIP_PREDICATE,
        system_messages::NOT_THREAD_NOTICE,
    )
}

pub(crate) fn load_chat_rows_by_ids(
    conn: &mut PgConnection,
    uid: i32,
    chat_ids: &[i64],
    hide_membership_messages: bool,
) -> QueryResult<Vec<SelectedChatListRow>> {
    if chat_ids.is_empty() {
        return Ok(Vec::new());
    }
    let last_id = visible_last_message_id(hide_membership_messages);
    chat_base_query!(uid, &last_id)
        .filter(groups::id.eq_any(chat_ids))
        .select((chat_columns!(), group_membership::last_reactions_read_at))
        .load(conn)
}

/// Limit by stored activity before resolving viewer-specific previews.
pub(crate) fn load_chat_page(
    conn: &mut PgConnection,
    uid: i32,
    archived: bool,
    chat_id: Option<i64>,
    after: Option<i64>,
    limit: i64,
    hide_membership_messages: bool,
) -> QueryResult<Vec<ChatListRow>> {
    let memberships = groups::table
        .inner_join(group_membership::table)
        .filter(group_membership::uid.eq(uid));
    let mut query = memberships
        .filter(group_membership::archived.eq(archived))
        .select(groups::id)
        .into_boxed();
    if let Some(id) = chat_id {
        query = query.filter(groups::id.eq(id));
    }
    if let Some(id) = after {
        let cursor = memberships
            .filter(groups::id.eq(id))
            .select(groups::last_message_at)
            .first::<Option<DateTime<Utc>>>(conn)
            .optional()?;
        match cursor {
            None => return Ok(vec![]),
            Some(Some(at)) => {
                query = query.filter(
                    groups::last_message_at
                        .lt(at)
                        .or(groups::last_message_at.eq(at).and(groups::id.lt(id)))
                        .or(groups::last_message_at.is_null()),
                );
            }
            Some(None) => {
                query = query.filter(groups::last_message_at.is_null().and(groups::id.lt(id)));
            }
        }
    }
    let order = (
        groups::last_message_at.desc().nulls_last(),
        groups::id.desc(),
    );
    let page = query.order(order).limit(limit);
    let last_id = visible_last_message_id(hide_membership_messages);
    chat_projection!(chat_base_query!(uid, &last_id))
        .filter(groups::id.eq_any(page))
        .order(order)
        .load(conn)
}

#[cfg(test)]
mod tests;
