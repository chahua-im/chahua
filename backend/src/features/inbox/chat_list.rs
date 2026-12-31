use chrono::{DateTime, Utc};
use diesel::{
    prelude::*,
    sql_types::{Nullable, Timestamptz},
};

use crate::{
    features::{messages::system_messages, notifications::preferences::ChatNotificationSetting},
    models::{GroupKind, Message},
    schema::{group_membership, groups, media, messages},
};

diesel::define_sql_function! {
    // PostgreSQL ignores a null message timestamp. A membership always has a join time.
    fn greatest(message_at: Nullable<Timestamptz>, joined_at: Timestamptz) -> Timestamptz;
}

#[diesel::dsl::auto_type]
fn activity_at() -> _ {
    greatest(groups::last_message_at, group_membership::joined_at)
}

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
    pub last_message_at: DateTime<Utc>,
    pub joined_at: DateTime<Utc>,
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
    ($uid:expr) => {
        groups::table
            .inner_join(group_membership::table)
            .left_join(messages::table.on(messages::id.nullable().eq(groups::last_message_id)))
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
            activity_at(),
            group_membership::joined_at,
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

pub(crate) fn load_chat_rows_by_ids(
    conn: &mut PgConnection,
    uid: i32,
    chat_ids: &[i64],
) -> QueryResult<Vec<SelectedChatListRow>> {
    if chat_ids.is_empty() {
        return Ok(Vec::new());
    }
    chat_base_query!(uid)
        .filter(groups::id.eq_any(chat_ids))
        .select((chat_columns!(), group_membership::last_reactions_read_at))
        .load(conn)
}

/// Limit by viewer activity before fetching previews.
pub(crate) fn load_chat_page(
    conn: &mut PgConnection,
    uid: i32,
    archived: bool,
    chat_id: Option<i64>,
    after: Option<i64>,
    limit: i64,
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
        let Some(at) = memberships
            .filter(groups::id.eq(id))
            .select(activity_at())
            .first::<DateTime<Utc>>(conn)
            .optional()?
        else {
            return Ok(vec![]);
        };
        query = query.filter(
            activity_at()
                .lt(at)
                .or(activity_at().eq(at).and(groups::id.lt(id))),
        );
    }
    let order = (activity_at().desc(), groups::id.desc());
    let page = query.order(order).limit(limit);
    chat_projection!(chat_base_query!(uid))
        .filter(groups::id.eq_any(page))
        .order(order)
        .load(conn)
}

#[cfg(test)]
mod tests;
