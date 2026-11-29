use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgConnection;

use crate::{
    dto::{groups::MembershipMessagePolicy, users::ChatSettings},
    models::{GroupKind, GroupRole, MembershipMessageVisibility},
};

pub fn load_chat_settings(
    conn: &mut PgConnection,
    uid: i32,
) -> QueryResult<crate::dto::users::ChatSettings> {
    use crate::db::schema::user_extra;
    let (show_membership_messages, show_unread_message_count) = user_extra::table
        .find(uid)
        .select((
            user_extra::show_membership_messages,
            user_extra::show_unread_message_count,
        ))
        .first::<(bool, bool)>(conn)
        .optional()?
        .unwrap_or((true, false));
    Ok(crate::dto::users::ChatSettings {
        show_membership_messages,
        show_unread_message_count,
    })
}

/// Read the account preference, group policy and current role in one query.
pub fn load_chat_settings_for_chat(
    conn: &mut PgConnection,
    uid: i32,
    chat_id: i64,
) -> QueryResult<(ChatSettings, GroupKind, MembershipMessagePolicy)> {
    let viewer = load_chat_viewer(conn, uid, chat_id)?.ok_or(diesel::result::Error::NotFound)?;
    Ok((viewer.settings, viewer.kind, viewer.policy))
}

pub(crate) struct ChatViewer {
    pub settings: ChatSettings,
    pub kind: GroupKind,
    pub policy: MembershipMessagePolicy,
    pub role: Option<GroupRole>,
    pub joined_at: Option<DateTime<Utc>>,
}

pub(crate) fn load_chat_viewer(
    conn: &mut PgConnection,
    uid: i32,
    chat_id: i64,
) -> QueryResult<Option<ChatViewer>> {
    use crate::db::schema::{group_membership, groups, user_extra};
    let row = groups::table
        .left_join(user_extra::table.on(user_extra::uid.eq(uid)))
        .left_join(
            group_membership::table.on(group_membership::chat_id
                .eq(groups::id)
                .and(group_membership::uid.eq(uid))),
        )
        .filter(groups::id.eq(chat_id))
        .select((
            groups::kind,
            user_extra::show_membership_messages.nullable(),
            user_extra::show_unread_message_count.nullable(),
            groups::membership_message_visibility,
            group_membership::role.nullable(),
            group_membership::joined_at.nullable(),
        ))
        .first::<(
            GroupKind,
            Option<bool>,
            Option<bool>,
            MembershipMessageVisibility,
            Option<GroupRole>,
            Option<DateTime<Utc>>,
        )>(conn)
        .optional()?;
    Ok(row.map(
        |(kind, show, show_unread_message_count, visibility, role, joined_at)| ChatViewer {
            settings: ChatSettings {
                show_membership_messages: show.unwrap_or(true),
                show_unread_message_count: show_unread_message_count.unwrap_or(false),
            },
            kind,
            policy: MembershipMessagePolicy {
                visibility,
                can_view: kind == GroupKind::Dm || visibility.allows(role.as_ref()),
            },
            role,
            joined_at,
        },
    ))
}

pub fn save_chat_settings(
    conn: &mut PgConnection,
    uid: i32,
    settings: crate::dto::users::UpdateChatSettings,
) -> QueryResult<crate::dto::users::ChatSettings> {
    use crate::db::schema::user_extra;
    use crate::models::NewUserExtra;
    conn.transaction(|conn| {
        diesel::insert_into(user_extra::table)
            .values(NewUserExtra::new(uid, chrono::Utc::now().naive_utc()))
            .on_conflict(user_extra::uid)
            .do_nothing()
            .execute(conn)?;
        // Diesel's optional changeset writes only supplied fields, never a stale sibling.
        if settings.show_membership_messages.is_some()
            || settings.show_unread_message_count.is_some()
        {
            diesel::update(user_extra::table.find(uid))
                .set(settings)
                .execute(conn)?;
        }
        load_chat_settings(conn, uid)
    })
}
