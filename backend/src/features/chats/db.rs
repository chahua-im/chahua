use std::collections::HashMap;

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgTextExpressionMethods;

use super::dto::groups::{GroupSelectorScope, UpdateChatBody};
use super::policy::ParsedGroupSearch;
use crate::errors::AppError;
use crate::models::{
    Group, GroupJoinReason, GroupKind, GroupMembership, GroupRole, GroupVisibility, Invite, Media,
    MediaPurpose, NewGroup, NewGroupMembership, NewMedia, UpdateGroup,
};
use crate::schema::{group_membership, groups, invites, media};

// Keep the fixed predicate visible to generic plans using the partial admin index.
pub(super) fn admin_role() -> diesel::expression::SqlLiteral<crate::schema::sql_types::GroupRole> {
    diesel::dsl::sql("'admin'::group_role")
}

pub(super) fn load_chat(conn: &mut PgConnection, chat_id: i64) -> Result<Group, AppError> {
    groups::table
        .filter(groups::id.eq(chat_id))
        .select(Group::as_select())
        .first(conn)
        .optional()?
        .ok_or(AppError::NotFound("Chat not found"))
}

pub(super) fn load_membership(
    conn: &mut PgConnection,
    chat_id: i64,
    target_uid: i32,
) -> Result<Option<GroupMembership>, AppError> {
    Ok(group_membership::table
        .filter(
            group_membership::chat_id
                .eq(chat_id)
                .and(group_membership::uid.eq(target_uid)),
        )
        .select(GroupMembership::as_select())
        .first(conn)
        .optional()?)
}

pub(super) fn is_member(conn: &mut PgConnection, chat_id: i64, uid: i32) -> QueryResult<bool> {
    Ok(group_membership::table
        .find((chat_id, uid))
        .count()
        .get_result::<i64>(conn)?
        > 0)
}

pub(super) fn load_group_avatar(
    conn: &mut PgConnection,
    image_id: i64,
) -> QueryResult<Option<Media>> {
    media::table
        .filter(media::id.eq(image_id).and(media::deleted_at.is_null()))
        .select(Media::as_select())
        .first(conn)
        .optional()
}

pub(super) fn insert_group(conn: &mut PgConnection, group: &NewGroup, uid: i32) -> QueryResult<()> {
    diesel::insert_into(groups::table)
        .values(group)
        .execute(conn)?;
    diesel::insert_into(group_membership::table)
        .values(&NewGroupMembership {
            chat_id: group.id,
            uid,
            role: GroupRole::Admin,
            joined_at: group.created_at,
            join_reason: GroupJoinReason::Creator,
            join_reason_extra: None,
            last_read_message_id: None,
        })
        .execute(conn)?;
    Ok(())
}

pub(super) type GroupSelectorRow = (
    i64,
    String,
    Option<String>,
    Option<String>,
    GroupVisibility,
    Option<GroupRole>,
);

/// Includes one extra row for pagination and resolves avatar keys in the same query.
pub(super) fn load_groups(
    conn: &mut PgConnection,
    uid: i32,
    scope: GroupSelectorScope,
    after: Option<i64>,
    search: Option<ParsedGroupSearch>,
    limit: i64,
) -> QueryResult<Vec<GroupSelectorRow>> {
    let mut query_builder = groups::table
        .left_join(
            media::table.on(groups::avatar_image_id
                .eq(media::id.nullable())
                .and(media::deleted_at.is_null())),
        )
        .left_join(
            group_membership::table.on(group_membership::chat_id
                .eq(groups::id)
                .and(group_membership::uid.eq(uid))),
        )
        .select((
            groups::id,
            groups::name,
            groups::description,
            media::storage_key.nullable(),
            groups::visibility,
            group_membership::role.nullable(),
        ))
        .into_boxed();

    query_builder = query_builder.filter(groups::kind.eq(GroupKind::Group));
    query_builder = match scope {
        GroupSelectorScope::Joined => query_builder.filter(group_membership::uid.is_not_null()),
        GroupSelectorScope::Manageable => {
            query_builder.filter(group_membership::role.eq(admin_role()))
        }
        GroupSelectorScope::Public => {
            query_builder.filter(groups::visibility.eq(GroupVisibility::Public))
        }
    };
    if let Some(after) = after {
        query_builder = query_builder.filter(groups::id.gt(after));
    }
    if let Some(search) = search {
        let filter = groups::name.ilike(search.pattern);
        query_builder = match search.exact_id {
            Some(exact_id) => query_builder.filter(filter.or(groups::id.eq(exact_id))),
            None => query_builder.filter(filter),
        };
    }

    query_builder
        .order_by(groups::id.asc())
        .limit(limit + 1)
        .load(conn)
}

pub(super) fn insert_avatar(conn: &mut PgConnection, avatar: &NewMedia) -> QueryResult<()> {
    diesel::insert_into(media::table)
        .values(avatar)
        .execute(conn)?;
    Ok(())
}

/// Applies metadata and avatar changes atomically, retiring the previous image only on replacement.
pub(super) fn update_group(
    conn: &mut PgConnection,
    chat_id: i64,
    body: UpdateChatBody,
) -> Result<(), AppError> {
    use crate::schema::groups::dsl as groups_dsl;
    let changeset = UpdateGroup {
        name: body.name,
        description: body.description,
        visibility: body.visibility,
    };
    let has_metadata_changes = changeset.name.is_some()
        || changeset.description.is_some()
        || changeset.visibility.is_some();
    conn.transaction(|conn| {
        // Serialize replacements so retirement always refers to the current image.
        let (kind, previous_avatar) = groups::table
            .find(chat_id)
            .select((groups::kind, groups::avatar_image_id))
            .for_no_key_update()
            .first::<(GroupKind, Option<i64>)>(conn)
            .optional()?
            .ok_or(AppError::NotFound("Chat not found"))?;
        if let Some(visibility) = body.membership_message_visibility {
            if kind != GroupKind::Group {
                return Err(AppError::BadRequest(
                    "Membership message visibility is only available for groups",
                ));
            }
            diesel::update(groups::table.find(chat_id))
                .set(groups::membership_message_visibility.eq(visibility))
                .execute(conn)?;
        }
        if has_metadata_changes {
            diesel::update(groups::table.filter(groups_dsl::id.eq(chat_id)))
                .set(&changeset)
                .execute(conn)?;
        }
        if let Some(next_avatar) = body.avatar_image_id {
            let owned_avatar = |id: i64| {
                media::table
                    .find(id)
                    .filter(media::purpose.eq(MediaPurpose::Avatar))
                    .filter(media::reference.eq(chat_id.to_string()))
                    .filter(media::deleted_at.is_null())
            };
            if let Some(id) = next_avatar {
                if !diesel::select(diesel::dsl::exists(owned_avatar(id)))
                    .get_result::<bool>(conn)?
                {
                    return Err(AppError::BadRequest("Invalid avatar image"));
                }
            }
            diesel::update(groups::table.find(chat_id))
                .set(groups::avatar_image_id.eq(next_avatar))
                .execute(conn)?;
            if let Some(id) = previous_avatar.filter(|id| Some(*id) != next_avatar) {
                diesel::update(owned_avatar(id))
                    .set(media::deleted_at.eq(Utc::now()))
                    .execute(conn)?;
            }
        }
        Ok(())
    })
}

pub(super) fn load_invite_by_id(
    conn: &mut PgConnection,
    invite_id: i64,
) -> Result<Invite, AppError> {
    invites::table
        .filter(invites::id.eq(invite_id))
        .select(Invite::as_select())
        .first::<Invite>(conn)
        .optional()?
        .ok_or(AppError::BadRequest("Invalid invite"))
}

/// Paginates in descending creation order with the ID breaking timestamp ties.
pub(super) fn load_invites(
    conn: &mut PgConnection,
    uid: i32,
    group_id: Option<i64>,
    active_only: bool,
    after: Option<(DateTime<Utc>, i64)>,
    limit: i64,
    now: DateTime<Utc>,
) -> QueryResult<Vec<Invite>> {
    let mut base_query = invites::table
        .into_boxed()
        .order((invites::created_at.desc(), invites::id.desc()))
        .limit(limit + 1);

    if let Some(group_id) = group_id {
        base_query = base_query.filter(invites::chat_id.eq(group_id));
    } else {
        base_query = base_query.filter(invites::creator_uid.eq(Some(uid)));
    }

    if active_only {
        base_query = base_query.filter(
            invites::revoked_at
                .is_null()
                .and(invites::used_at.is_null())
                .and(
                    invites::expires_at
                        .is_null()
                        .or(invites::expires_at.gt(now)),
                ),
        );
    }
    if let Some((created_at, id)) = after {
        base_query = base_query.filter(
            invites::created_at
                .lt(created_at)
                .or(invites::created_at.eq(created_at).and(invites::id.lt(id))),
        );
    }
    // Existing chat/creator + created_at indexes bound this scan to the selected scope.
    base_query.select(Invite::as_select()).load::<Invite>(conn)
}

pub(super) fn required_chat_names(
    conn: &mut PgConnection,
    required_ids: Vec<i64>,
) -> QueryResult<HashMap<i64, String>> {
    if required_ids.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(groups::table
        .filter(groups::id.eq_any(required_ids))
        .select((groups::id, groups::name))
        .load::<(i64, String)>(conn)?
        .into_iter()
        .collect())
}

#[cfg(test)]
mod tests;
