use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;
use serde_json::json;

use super::super::dto::groups::ChatMembershipChangeKind;
use super::super::dto::members::{
    AddMemberBody, ListMembersQuery, ListMembersResponse, MemberResponse, RemoveMemberQuery,
    UpdateMemberBody,
};
use super::super::dto::speaking::{MemberSpeakingModeResponse, UpdateSpeakingModeRequest};
use super::super::{chat, db, groups::load_requester_group_role, members, speaking};
use super::ChatsApi;
use crate::errors::AppError;
use crate::features::authorization::{Actor, ChatAdmin, ChatMember};
use crate::features::identity::user::lookup_user_profiles;
use crate::features::messages::bulk_delete::{BulkDeleteJob, DeleteScope};
use crate::features::messages::core::{
    send_prepared_message, PreparedMessageSend, SendMessageOutcome,
};
use crate::metrics::Metrics;
use crate::models::{
    GroupJoinReason, GroupKind, GroupRole, NewGroupMembership, SpeakingMode, SystemMessageKind,
};
use crate::schema::{group_membership, groups};
use crate::services::background::BackgroundJob;

pub(super) struct MembershipAnnouncement {
    pub chat_id: i64,
    pub chat_kind: GroupKind,
    pub sender_uid: i32,
    pub system_kind: SystemMessageKind,
    pub message: String,
}

impl ChatsApi {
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
        actor: &Actor,
        chat_id: i64,
        query: ListMembersQuery,
    ) -> Result<ListMembersResponse, AppError> {
        let (member, requester_role) = ChatMember::authorize_with_role(conn, actor, chat_id)?;
        members::list_members(conn, &member, requester_role, query, &self.avatars)
    }

    /// Adds a member at the current message boundary and wakes membership sync even if announcement fails.
    pub async fn add_member(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        body: AddMemberBody,
        metrics: &Arc<Metrics>,
    ) -> Result<MemberResponse, AppError> {
        let admin = ChatAdmin::authorize(conn, actor, chat_id)?;
        let (chat_id, uid) = (admin.chat_id(), admin.uid());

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

        let role = body.role.unwrap_or(GroupRole::Member);
        let (now, request_closed) = conn.transaction::<_, AppError, _>(|conn| {
            speaking::lock_admission(conn, chat_id, body.uid)?;
            let _admin = ChatAdmin::authorize(conn, actor, chat_id)?;
            let last_message_id = groups::table
                .find(chat_id)
                .select(groups::last_message_id)
                .for_share()
                .first(conn)?;
            let now = Utc::now();
            let inserted = diesel::insert_into(group_membership::table)
                .values(&NewGroupMembership {
                    chat_id,
                    uid: body.uid,
                    role: role.clone(),
                    joined_at: now,
                    join_reason: GroupJoinReason::DirectInvite,
                    join_reason_extra: Some(json!({ "inviter_uid": uid })),
                    last_read_message_id: last_message_id,
                })
                .on_conflict((group_membership::chat_id, group_membership::uid))
                .do_nothing()
                .execute(conn)?;
            if inserted == 0 {
                return Err(AppError::Conflict("User is already a member"));
            }
            let request_closed =
                super::invite_actions::close_join_request_for_member(conn, chat_id, body.uid, now)?;
            Ok((now, request_closed))
        })?;

        if request_closed {
            super::invite_actions::publish_join_requests_changed(conn, &self.ws_registry, chat_id);
        }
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

        chat::publish_membership_changed(
            &self.ws_registry,
            body.uid,
            chat_id,
            ChatMembershipChangeKind::GroupJoined,
        );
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
        actor: &Actor,
        chat_id: i64,
        target_uid: i32,
        query: RemoveMemberQuery,
        metrics: &Arc<Metrics>,
    ) -> Result<(), AppError> {
        let is_admin_removing_other = actor.uid() != target_uid;
        let (target_username, kind, uid, chat_id) = conn.transaction::<_, AppError, _>(|conn| {
            speaking::lock_chat(conn, chat_id, true)?;
            let (uid, chat_id) = if is_admin_removing_other {
                let admin = ChatAdmin::authorize(conn, actor, chat_id)?;
                (admin.uid(), admin.chat_id())
            } else {
                let member = ChatMember::authorize(conn, actor, chat_id)?;
                (member.uid(), member.chat_id())
            };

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
                            .and(gm_dsl::role.eq(db::admin_role())),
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
            Ok((target_username, kind, uid, chat_id))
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
                    .enqueue(BackgroundJob::BulkDeleteMessages(BulkDeleteJob {
                        chat_id,
                        target_uid,
                        scope,
                    }));
            }
        }

        Ok(())
    }

    /// Broadcasts both speaking restrictions and visibility policy after a role change.
    pub fn update_member(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        target_uid: i32,
        body: UpdateMemberBody,
    ) -> Result<MemberResponse, AppError> {
        let member = speaking::update_member_role(conn, chat_id, actor, target_uid, body.role)?;
        speaking::broadcast_member_mode(conn, &self.ws_registry, chat_id, target_uid)?;
        crate::features::messages::system_messages::publish_policy(
            &self.ws_registry,
            chat_id,
            &[target_uid],
        );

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
        actor: &Actor,
        chat_id: i64,
        target_uid: i32,
        body: UpdateSpeakingModeRequest,
    ) -> Result<MemberSpeakingModeResponse, AppError> {
        let updated =
            speaking::update_member_mode(conn, chat_id, actor, target_uid, body.speaking_mode)?;
        speaking::broadcast_member_mode(conn, &self.ws_registry, chat_id, target_uid)?;
        Ok(updated)
    }
}
