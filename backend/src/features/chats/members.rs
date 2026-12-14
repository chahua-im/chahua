use diesel::PgConnection;

use crate::errors::AppError;
use crate::features::authorization::ChatMember;
use crate::features::identity::avatars::AvatarService;
use crate::features::identity::user::{
    parse_user_search_query, search_group_members, UserSearchMode,
};
use crate::models::GroupRole;
use crate::utils::pagination::validate_limit;

use super::db;
use super::dto::members::{ListMembersQuery, ListMembersResponse, MemberResponse};

const MAX_MEMBERS_LIMIT: i64 = 100;

/// Check if user is a member of the chat; return 403 if not.
pub(in crate::features) fn check_membership(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
) -> Result<(), AppError> {
    if !db::is_member(conn, chat_id, uid)? {
        return Err(AppError::Forbidden("Not a member of this chat"));
    }

    Ok(())
}

pub(super) fn list_members(
    conn: &mut PgConnection,
    member: &ChatMember<'_>,
    requester_role: GroupRole,
    query: ListMembersQuery,
    avatars: &AvatarService,
) -> Result<ListMembersResponse, AppError> {
    let requester_is_admin = matches!(requester_role, GroupRole::Admin);
    let limit = validate_limit(query.limit, MAX_MEMBERS_LIMIT);
    let search_mode = query.mode.unwrap_or(UserSearchMode::Autocomplete);
    let search = parse_user_search_query(query.q.as_deref(), search_mode);
    let mut rows = search_group_members(
        conn,
        member.chat_id(),
        query.after,
        limit + 1,
        search.as_ref(),
    )?;

    let has_more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let uids: Vec<i32> = rows.iter().map(|row| row.uid).collect();
    let mut avatar_urls = avatars.lookup(&uids);
    let members: Vec<MemberResponse> = rows
        .into_iter()
        .map(|row| MemberResponse {
            avatar_url: avatar_urls.remove(&row.uid).flatten(),
            uid: row.uid,
            role: row.role,
            speaking_mode: row.speaking_mode,
            joined_at: row.joined_at,
            username: row.profile.username,
            gender: row.profile.gender,
            user_group: row.profile.user_group,
        })
        .collect();
    let next_cursor = has_more
        .then(|| members.last().map(|member| member.uid))
        .flatten();

    Ok(ListMembersResponse {
        members,
        next_cursor,
        can_manage_members: requester_is_admin,
    })
}
