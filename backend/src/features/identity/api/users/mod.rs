use std::sync::Arc;

use diesel::prelude::*;
use diesel::PgConnection;

use super::IdentityApi;
use crate::errors::AppError;
use crate::features::authorization::{Action, Actor, Resource};
use crate::features::identity::dto::users::{
    ChatSettings, MeResponse, MemberSummary, ProfileMembershipResponse, SearchUsersQuery,
    SearchUsersResponse, StickerPackOrderItem, UpdateChatSettings, UpdateStickerPackOrderRequest,
    UserProfileResponse,
};
use crate::features::identity::user::profile::{load_profile, membership};
use crate::features::identity::user::{
    load_chat_settings, lookup_user_profiles, save_chat_settings, search_users_with_profiles,
};
use crate::features::stickers::order as sticker_order;
use crate::models::UserExtra;
use crate::schema::{group_membership, user_extra};
use crate::services::ws_registry::ConnectionRegistry;
use crate::{
    features::stickers::dto::StickerPackOrderUpdatePayload, services::events::ServerWsMessage,
};

const DEFAULT_USER_SEARCH_LIMIT: i64 = 20;
const MAX_USER_SEARCH_LIMIT: i64 = 50;

impl IdentityApi {
    pub fn update_sticker_pack_order(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        req: UpdateStickerPackOrderRequest,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        let current_order = sticker_order::update_order(conn, uid, req.order)?;
        let msg = Arc::new(ServerWsMessage::StickerPackOrderUpdated(
            StickerPackOrderUpdatePayload {
                order: current_order,
                subscription: None,
            },
        ));
        self.ws_registry.broadcast_to_uids(&[uid], msg);
        Ok(())
    }

    pub fn get_user(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        uid: i32,
        group_id: Option<i64>,
    ) -> Result<UserProfileResponse, AppError> {
        let mut profile = load_profile(
            conn,
            actor.uid(),
            uid,
            group_id,
            self.medal_public_url.as_ref(),
        )?
        .ok_or(AppError::NotFound("User not found"))?;
        profile.user.avatar_url = self.avatars.lookup(&[uid]).remove(&uid).flatten();
        Ok(profile)
    }

    pub fn get_group_membership(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        uid: i32,
        group_id: i64,
    ) -> Result<ProfileMembershipResponse, AppError> {
        Ok(ProfileMembershipResponse {
            group_membership: membership(conn, actor.uid(), uid, group_id)?,
        })
    }

    /// Combine the current profile with account preferences and permissions.
    /// Resolve both permission and write restrictions from the same Discuz group.
    pub fn get_me(&self, conn: &mut PgConnection, actor: &Actor) -> Result<MeResponse, AppError> {
        let uid = actor.uid();
        let profile = lookup_user_profiles(conn, &[uid])?.remove(&uid);
        let (username, gender, user_group) = profile
            .map(|profile| (profile.username, profile.gender, profile.user_group))
            .unwrap_or_default();
        let username = username.unwrap_or_else(|| "Unknown".to_string());

        let mut avatar_urls = self.avatars.lookup(&[uid]);
        let avatar_url = avatar_urls.remove(&uid).flatten();

        let extra = user_extra::table
            .filter(user_extra::uid.eq(uid))
            .select(UserExtra::as_select())
            .first::<UserExtra>(conn)
            .optional()?;

        let notification_defaults = extra
            .as_ref()
            .map(
                |extra| crate::features::notifications::preferences::NotificationDefaults {
                    group_chats_muted: extra.mute_group_chats_by_default,
                    direct_chats_muted: extra.mute_direct_chats_by_default,
                },
            )
            .unwrap_or_default();
        let show_membership_messages = extra
            .as_ref()
            .is_none_or(|extra| extra.show_membership_messages);
        let show_unread_message_count = extra
            .as_ref()
            .is_some_and(|extra| extra.show_unread_message_count);
        let sticker_pack_order = extra
            .and_then(|extra| {
                serde_json::from_value::<Vec<StickerPackOrderItem>>(extra.sticker_pack_order).ok()
            })
            .unwrap_or_default();
        let discuz_group_id = user_group.as_ref().map(|group| group.group_id);
        let permissions = self.authz.list_permissions_with_group_id(
            conn,
            uid,
            discuz_group_id,
            Resource::Global,
        )?;
        let group_chat_write_restricted =
            crate::features::social::relationships::discuz_group_write_is_restricted(
                discuz_group_id,
                &self.restricted_user_group_ids,
            );
        Ok(MeResponse {
            uid,
            username,
            avatar_url,
            gender,
            user_group,
            sticker_pack_order,
            permissions,
            mute_group_chats_by_default: notification_defaults.group_chats_muted,
            mute_direct_chats_by_default: notification_defaults.direct_chats_muted,
            show_membership_messages,
            show_unread_message_count,
            group_chat_write_restricted,
        })
    }

    pub fn update_chat_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        settings: UpdateChatSettings,
    ) -> Result<ChatSettings, AppError> {
        save_and_publish_chat_settings(conn, actor.uid(), settings, &self.ws_registry)
    }

    /// Exact UID lookups are available to all users. Prefix searches need a grant,
    /// and only members can use a chat to mark users as already invited.
    pub fn search_users(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: SearchUsersQuery,
    ) -> Result<SearchUsersResponse, AppError> {
        let uid = actor.uid();
        let q = query.q.as_deref().map(str::trim).unwrap_or("");
        let limit = normalize_user_search_limit(query.limit);
        let exact_uid = q.parse::<i32>().ok();
        let allow_prefix_search = !q.is_empty()
            && self
                .authz
                .has_permission(conn, uid, Action::MemberViewAll, Resource::Global)?;

        if !allow_prefix_search && exact_uid.is_none() {
            return Ok(SearchUsersResponse {
                members: Vec::new(),
                excluded: Vec::new(),
            });
        }

        let exclude_member_of = match query.exclude_member_of {
            Some(chat_id) if can_exclude_members_of_chat(conn, uid, chat_id)? => Some(chat_id),
            _ => None,
        };
        let rows = search_users_with_profiles(
            conn,
            q,
            allow_prefix_search,
            exact_uid,
            limit,
            exclude_member_of,
        )?;
        let uids: Vec<i32> = rows.iter().map(|row| row.uid).collect();
        let mut avatar_urls = self.avatars.lookup(&uids);
        let summaries = rows.into_iter().map(|row| {
            (
                MemberSummary {
                    uid: row.uid,
                    username: row.profile.username,
                    avatar_url: avatar_urls.remove(&row.uid).flatten(),
                    gender: row.profile.gender,
                    user_group: row.profile.user_group,
                },
                row.is_excluded,
            )
        });
        let (members, excluded) = split_excluded_member_summaries(summaries);

        Ok(SearchUsersResponse { members, excluded })
    }
}

/// A membership visibility change also invalidates conversation states.
/// Other patches only require an unread count refresh.
fn save_and_publish_chat_settings(
    conn: &mut PgConnection,
    uid: i32,
    settings: UpdateChatSettings,
    ws_registry: &ConnectionRegistry,
) -> Result<ChatSettings, AppError> {
    let previous_membership = if settings.show_membership_messages.is_some() {
        Some(load_chat_settings(conn, uid)?.show_membership_messages)
    } else {
        None
    };
    let settings = save_chat_settings(conn, uid, settings)?;
    if previous_membership.is_some_and(|previous| previous != settings.show_membership_messages) {
        ws_registry.invalidate_unread(&[uid]);
    } else {
        ws_registry.invalidate_unread_counts(&[uid]);
    }
    ws_registry.broadcast_to_uids(
        &[uid],
        Arc::new(ServerWsMessage::ChatSettingsChanged(settings)),
    );
    Ok(settings)
}

fn normalize_user_search_limit(limit: Option<i64>) -> i64 {
    limit
        .unwrap_or(DEFAULT_USER_SEARCH_LIMIT)
        .clamp(1, MAX_USER_SEARCH_LIMIT)
}

fn can_exclude_members_of_chat(
    conn: &mut PgConnection,
    requester_uid: i32,
    chat_id: i64,
) -> Result<bool, AppError> {
    use crate::schema::group_membership::dsl as gm_dsl;

    let count = group_membership::table
        .filter(
            gm_dsl::chat_id
                .eq(chat_id)
                .and(gm_dsl::uid.eq(requester_uid)),
        )
        .count()
        .get_result::<i64>(conn)?;

    Ok(count > 0)
}

fn split_excluded_member_summaries(
    summaries: impl IntoIterator<Item = (MemberSummary, bool)>,
) -> (Vec<MemberSummary>, Vec<MemberSummary>) {
    let mut members = Vec::new();
    let mut excluded = Vec::new();
    for (summary, is_excluded) in summaries {
        if is_excluded {
            excluded.push(summary);
        } else {
            members.push(summary);
        }
    }

    (members, excluded)
}

#[cfg(test)]
mod tests;
