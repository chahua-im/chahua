use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;
use serde_json::json;

use super::dto::members::{
    AddMemberBody, ListMembersQuery, ListMembersResponse, MemberResponse, RemoveMemberQuery,
    UpdateMemberBody,
};
use super::dto::speaking::{MemberSpeakingModeResponse, UpdateSpeakingModeRequest};
use crate::errors::AppError;
use crate::features::identity::user::{
    lookup_user_profiles, parse_user_search_query, search_group_members, UserSearchMode,
};
use crate::features::messages::core::{
    send_prepared_message, PreparedMessageSend, SendMessageOutcome,
};
use crate::metrics::Metrics;
use crate::models::{
    GroupJoinReason, GroupKind, GroupRole, NewGroupMembership, SpeakingMode, SystemMessageKind,
};
use crate::schema::{group_membership, groups};
use crate::services::background::{BackgroundJob, DeleteScope};
use crate::utils::pagination::validate_limit;

use super::groups::load_requester_group_role;
use super::{chat, db, speaking, Chats};

const MAX_MEMBERS_LIMIT: i64 = 100;

/// Check if user is a member of the chat; return 403 if not.
pub fn check_membership(conn: &mut PgConnection, chat_id: i64, uid: i32) -> Result<(), AppError> {
    if !db::is_member(conn, chat_id, uid)? {
        return Err(AppError::Forbidden("Not a member of this chat"));
    }

    Ok(())
}

/// Check if user is an admin of the chat; return 403 if not a member or not admin.
pub fn require_admin_role(conn: &mut PgConnection, chat_id: i64, uid: i32) -> Result<(), AppError> {
    match load_requester_group_role(conn, chat_id, uid)? {
        Some(GroupRole::Admin) => Ok(()),
        Some(_) => Err(AppError::Forbidden("Admin role required")),
        None => Err(AppError::Forbidden("Not a member of this chat")),
    }
}

pub(super) struct MembershipAnnouncement {
    pub chat_id: i64,
    pub chat_kind: GroupKind,
    pub sender_uid: i32,
    pub system_kind: SystemMessageKind,
    pub message: String,
}

impl Chats {
    /// Announces a committed membership change. A missing announcement never rolls it back.
    pub(super) async fn announce_membership(
        &self,
        conn: &mut PgConnection,
        announcement: MembershipAnnouncement,
        metrics: &Arc<Metrics>,
    ) {
        let MembershipAnnouncement {
            chat_id,
            chat_kind,
            sender_uid,
            system_kind,
            message,
        } = announcement;
        if let Ok(SendMessageOutcome::Created(send_result)) = send_prepared_message(
            conn,
            self.message_deps(metrics),
            PreparedMessageSend {
                system_kind: Some(system_kind),
                forwarded_from_message_id: None,
                metadata: None,
                chat_id,
                chat_kind,
                sender_uid,
                message: Some(message),
                message_type: crate::models::MessageType::System,
                sticker_id: None,
                reply_to_id: None,
                reply_root_id: None,
                client_generated_id: uuid::Uuid::new_v4().to_string(),
                attachments: Default::default(),
                publish_immediately: true,
                forwarded_bundle_id: None,
                forwarded_preview: None,
                forward_origin: None,
            },
        )
        .await
        {
            let send_result = *send_result;
            send_result
                .side_effects
                .fire(&self.ws_registry, &self.push_service);
        }
    }

    /// Lists members for an existing member with a cursor and management permissions.
    pub fn list_members(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        query: ListMembersQuery,
    ) -> Result<ListMembersResponse, AppError> {
        let requester_role = load_requester_group_role(conn, chat_id, uid)?
            .ok_or(AppError::Forbidden("Not a member of this chat"))?;
        let requester_is_admin = matches!(requester_role, GroupRole::Admin);

        let limit = validate_limit(query.limit, MAX_MEMBERS_LIMIT);
        let search_mode = query.mode.unwrap_or(UserSearchMode::Autocomplete);
        let search = parse_user_search_query(query.q.as_deref(), search_mode);
        let mut rows =
            search_group_members(conn, chat_id, query.after, limit + 1, search.as_ref())?;

        let has_more = rows.len() as i64 > limit;
        rows.truncate(limit as usize);
        let uids: Vec<i32> = rows.iter().map(|row| row.uid).collect();
        let mut avatar_urls = self.avatars.lookup(&uids);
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

    /// Adds a member at the current message boundary and wakes membership sync even if announcement fails.
    pub async fn add_member(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        body: AddMemberBody,
        metrics: &Arc<Metrics>,
    ) -> Result<MemberResponse, AppError> {
        require_admin_role(conn, chat_id, uid)?;

        let kind: GroupKind = groups::table
            .find(chat_id)
            .select(groups::kind)
            .first(conn)?;
        if kind == GroupKind::Dm {
            return Err(AppError::BadRequest(
                "DM chats cannot have additional members",
            ));
        }

        let profiles = lookup_user_profiles(conn, &[body.uid])?;
        let profile = profiles.get(&body.uid);
        if profile.is_none() {
            return Err(AppError::BadRequest("User not found"));
        }

        if db::is_member(conn, chat_id, body.uid)? {
            return Err(AppError::Conflict("User is already a member"));
        }

        let role = body.role.unwrap_or(GroupRole::Member);
        let last_message_id: Option<i64> = groups::table
            .filter(groups::id.eq(chat_id))
            .select(groups::last_message_id)
            .first(conn)
            .optional()?
            .flatten();
        let now = Utc::now();
        diesel::insert_into(group_membership::table)
            .values(&NewGroupMembership {
                chat_id,
                uid: body.uid,
                role: role.clone(),
                joined_at: now,
                join_reason: GroupJoinReason::DirectInvite,
                join_reason_extra: Some(json!({ "inviter_uid": uid })),
                last_read_message_id: last_message_id,
            })
            .execute(conn)?;

        let target_username = profile
            .and_then(|profile| profile.username.clone())
            .unwrap_or_else(|| "Someone".to_string());
        self.announce_membership(
            conn,
            MembershipAnnouncement {
                chat_id,
                chat_kind: kind,
                sender_uid: uid,
                system_kind: SystemMessageKind::MemberAdded,
                message: crate::features::messages::system_messages::with_user(
                    format!("added {}", target_username),
                    body.uid,
                ),
            },
            metrics,
        )
        .await;

        chat::publish_membership_changed(&self.ws_registry, body.uid, chat_id);
        let avatar_url = self.avatars.lookup(&[body.uid]).remove(&body.uid).flatten();
        Ok(MemberResponse {
            uid: body.uid,
            role,
            speaking_mode: SpeakingMode::Unrestricted,
            joined_at: now,
            username: profile.and_then(|profile| profile.username.clone()),
            avatar_url,
            gender: profile.map(|profile| profile.gender).unwrap_or(0),
            user_group: profile.and_then(|profile| profile.user_group.clone()),
        })
    }

    /// Removes membership and thread subscriptions under the chat lock. Notifications
    /// and any requested message deletion are dispatched after commit.
    pub async fn remove_member(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        target_uid: i32,
        query: RemoveMemberQuery,
        metrics: &Arc<Metrics>,
    ) -> Result<(), AppError> {
        let is_admin_removing_other = uid != target_uid;
        let (target_username, kind) = conn.transaction::<_, AppError, _>(|conn| {
            speaking::lock_chat(conn, chat_id, true)?;
            if is_admin_removing_other {
                require_admin_role(conn, chat_id, uid)?;
            } else {
                check_membership(conn, chat_id, uid)?;
            }

            let kind: GroupKind = groups::table
                .find(chat_id)
                .select(groups::kind)
                .first(conn)?;
            if kind == GroupKind::Dm {
                return Err(AppError::BadRequest("DM chats cannot be left"));
            }

            use crate::schema::group_membership::dsl as gm_dsl;
            let target_role = load_requester_group_role(conn, chat_id, target_uid)?;
            let Some(target_role) = target_role else {
                return Err(AppError::NotFound("Member not found"));
            };

            let target_username = lookup_user_profiles(conn, &[target_uid])
                .ok()
                .and_then(|mut profiles| profiles.remove(&target_uid))
                .and_then(|profile| profile.username)
                .unwrap_or_else(|| "Someone".to_string());

            if matches!(target_role, GroupRole::Admin) {
                let admin_count = group_membership::table
                    .filter(
                        gm_dsl::chat_id
                            .eq(chat_id)
                            .and(gm_dsl::role.eq(GroupRole::Admin)),
                    )
                    .count()
                    .get_result::<i64>(conn)?;
                if admin_count <= 1 {
                    return Err(AppError::BadRequest(
                        "Cannot remove the last admin from the group",
                    ));
                }
            }

            diesel::delete(
                group_membership::table
                    .filter(gm_dsl::chat_id.eq(chat_id).and(gm_dsl::uid.eq(target_uid))),
            )
            .execute(conn)?;
            crate::features::messages::threads::unsubscribe_user_from_chat(
                conn, chat_id, target_uid,
            )?;
            Ok((target_username, kind))
        })?;

        self.ws_registry.invalidate_unread(&[target_uid]);
        self.ws_registry.wake_message_sync(&[target_uid], chat_id);
        let (system_kind, sender_uid, message) = if is_admin_removing_other {
            (
                SystemMessageKind::MemberRemoved,
                uid,
                crate::features::messages::system_messages::with_user(
                    format!("removed {}", target_username),
                    target_uid,
                ),
            )
        } else {
            (
                SystemMessageKind::MemberLeft,
                target_uid,
                "left the chat".to_string(),
            )
        };
        self.announce_membership(
            conn,
            MembershipAnnouncement {
                chat_id,
                chat_kind: kind,
                sender_uid,
                system_kind,
                message,
            },
            metrics,
        )
        .await;

        if is_admin_removing_other {
            let scope = match query.delete_messages.as_deref() {
                Some("last24h") => Some(DeleteScope::Last24Hours),
                Some("all") => Some(DeleteScope::All),
                _ => None,
            };
            if let Some(scope) = scope {
                self.background_service
                    .enqueue(BackgroundJob::BulkDeleteMessages {
                        chat_id,
                        target_uid,
                        scope,
                    });
            }
        }

        Ok(())
    }

    /// Broadcasts both speaking restrictions and visibility policy after a role change.
    pub fn update_member(
        &self,
        conn: &mut PgConnection,
        requester_uid: i32,
        chat_id: i64,
        target_uid: i32,
        body: UpdateMemberBody,
    ) -> Result<MemberResponse, AppError> {
        let member =
            speaking::update_member_role(conn, chat_id, requester_uid, target_uid, body.role)?;
        speaking::broadcast_member_mode(conn, &self.ws_registry, chat_id, target_uid)?;
        crate::features::messages::system_messages::broadcast_policy(
            conn,
            &self.ws_registry,
            chat_id,
        )?;

        let profiles = lookup_user_profiles(conn, &[target_uid])?;
        let profile = profiles.get(&target_uid);
        let avatar_url = self
            .avatars
            .lookup(&[target_uid])
            .remove(&target_uid)
            .flatten();
        Ok(MemberResponse {
            uid: target_uid,
            role: member.role,
            speaking_mode: member.speaking_mode,
            joined_at: member.joined_at,
            username: profile.and_then(|profile| profile.username.clone()),
            avatar_url,
            gender: profile.map(|profile| profile.gender).unwrap_or(0),
            user_group: profile.and_then(|profile| profile.user_group.clone()),
        })
    }

    pub fn update_member_speaking_mode(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        target_uid: i32,
        body: UpdateSpeakingModeRequest,
    ) -> Result<MemberSpeakingModeResponse, AppError> {
        let updated =
            speaking::update_member_mode(conn, chat_id, uid, target_uid, body.speaking_mode)?;
        speaking::broadcast_member_mode(conn, &self.ws_registry, chat_id, target_uid)?;
        Ok(updated)
    }
}
