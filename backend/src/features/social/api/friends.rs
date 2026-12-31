use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use diesel::PgConnection;

use super::dto::friends::{
    CreateFriendRequestBody, FriendAddInfoResponse, FriendRelationshipResponse,
    FriendRequestDirection, FriendRequestHistoryEntry, FriendRequestResponse, FriendResponse,
    FriendSettingsResponse, ListFriendRequestHistoryResponse, ListFriendRequestsQuery,
    ListFriendsResponse, PendingFriendRequestCountResponse, UpdateFriendSettingsBody,
};
use super::relationships::{self, Resolution};
use super::{
    missing_user_summary, policy, CreateFriendRequestResult, FriendRequestDecision, SocialApi,
};
use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::identity::{
    authentication::Principal, dto::users::MemberSummary, user::lookup_user_profiles,
    users::build_member_summary_map,
};
use crate::features::messages::{
    core::{
        load_username_by_uid, send_prepared_message, PreparedMessageSend, SendMessageOutcome,
        SendPreparedMessageDeps,
    },
    system_messages,
};
use crate::metrics::Metrics;
use crate::models::{FriendRequest, FriendRequestStatus, GroupKind, MessageType, NewFriendRequest};
use crate::utils::ids;
use crate::{
    features::social::dto::friends::{
        FriendRequestReceivedPayload, FriendRequestResolvedPayload, FriendshipRemovedPayload,
    },
    services::events::ServerWsMessage,
};

impl SocialApi {
    pub fn get_friends(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
    ) -> Result<ListFriendsResponse, AppError> {
        let uid = self.require_read(conn, principal)?;
        let friends = relationships::list_friends_with_since(conn, uid)?;
        let uids: Vec<i32> = friends.iter().map(|(uid, _)| *uid).collect();
        let mut summaries = build_member_summary_map(conn, &self.avatars, &uids)?;
        let friends = friends
            .into_iter()
            .filter_map(|(uid, since)| {
                summaries
                    .remove(&uid)
                    .map(|user| FriendResponse { user, since })
            })
            .collect();
        Ok(ListFriendsResponse { friends })
    }

    pub fn get_friend_relationship(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        peer_uid: i32,
    ) -> Result<FriendRelationshipResponse, AppError> {
        let uid = self.require_read(conn, principal)?;
        policy::validate_peer_uid(uid, peer_uid)?;
        let relationship = relationships::peer_relationships(conn, uid, &[peer_uid])?
            .remove(&peer_uid)
            .expect("peer_relationships includes every requested peer");
        let is_friend = relationship.friends_since.is_some();
        let has_pending_outgoing_request = relationship
            .pending_request
            .is_some_and(|(_, uid_is_sender, _)| uid_is_sender);
        Ok(FriendRelationshipResponse {
            peer_uid,
            is_friend,
            dm_chat_id: relationship.dm_chat_id,
            blocking: relationship.blocking,
            blocked_by: relationship.blocked_by,
            can_dm: relationship.can_dm(),
            has_pending_outgoing_request,
        })
    }

    pub fn delete_friend(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        other: i32,
    ) -> Result<(), AppError> {
        let uid = self.require_write(conn, principal)?;
        if !relationships::remove_friendship(conn, uid, other)? {
            return Err(AppError::NotFound("Friendship not found"));
        }
        self.pair_policy_changed(conn, uid, other)?;
        self.ws_registry.broadcast_to_uids(
            &[uid, other],
            Arc::new(ServerWsMessage::FriendshipRemoved(
                FriendshipRemovedPayload { actor_uid: uid },
            )),
        );
        Ok(())
    }

    pub fn count_pending_incoming_requests(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
    ) -> Result<PendingFriendRequestCountResponse, AppError> {
        let uid = self.require_read(conn, principal)?;
        Ok(PendingFriendRequestCountResponse {
            pending_incoming_count: relationships::count_pending_incoming_requests(conn, uid)?,
        })
    }

    pub fn list_friend_request_history(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        query: ListFriendRequestsQuery,
    ) -> Result<ListFriendRequestHistoryResponse, AppError> {
        let uid = self.require_read(conn, principal)?;
        let rows = relationships::list_friend_request_history(
            conn,
            uid,
            query.archived,
            query.request_id,
        )?;
        let mut uids = Vec::with_capacity(rows.len() * 2);
        for row in &rows {
            uids.push(row.from_uid);
            uids.push(row.to_uid);
        }
        let summaries = build_member_summary_map(conn, &self.avatars, &uids)?;
        let requests = rows
            .into_iter()
            .map(|row| request_history_entry(row, uid, &summaries))
            .collect();
        Ok(ListFriendRequestHistoryResponse { requests })
    }

    /// A reciprocal request claims the existing row and creates its DM atomically.
    /// New requests use the recipient's current verification policy instead.
    pub async fn create_friend_request(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        body: CreateFriendRequestBody,
        metrics: &Arc<Metrics>,
    ) -> Result<CreateFriendRequestResult, AppError> {
        let from = self.require_write(conn, principal)?;
        policy::validate_friend_request_message(body.message.as_deref())?;
        let to = body.to_uid;
        if !lookup_user_profiles(conn, &[to])?.contains_key(&to) {
            return Err(AppError::NotFound("User not found"));
        }
        if from == to {
            return Err(AppError::BadRequest(
                "Cannot send a friend request to yourself",
            ));
        }
        let now = Utc::now();
        if relationships::is_blocked_either_direction(conn, from, to)? {
            return Err(AppError::Forbidden(
                "Cannot send a friend request to a blocked user",
            ));
        }
        if relationships::are_mutual_friends(conn, from, to)? {
            return Err(AppError::Conflict("Already friends"));
        }
        if let Some(existing) = relationships::find_unresolved_request_between(conn, from, to)? {
            if existing.from_uid == from {
                return Err(AppError::Conflict("Friend request already pending"));
            }
            let dm_group_id = self.next_dm_id().await?;
            let (request, dm) = relationships::accept_reciprocal_request(
                conn,
                existing.id,
                dm_group_id,
                from,
                to,
                now,
            )?;
            self.publish_friendship(conn, &request, [from, to], dm, metrics)
                .await;
            self.publish_resolution(&request, Some(dm.0));
            return Ok(CreateFriendRequestResult::AutoAccepted(
                self.build_request_response(conn, request, Some(dm.0))?,
            ));
        }
        let (mode, target_question) = relationships::get_friend_settings(conn, to)?;
        let (message, question) =
            policy::normalize_request_message(mode, body.message, target_question)?;
        let id = ids::next_id(&self.id_gen).await.map_err(|err| {
            tracing::error!("failed to generate friend request id: {:?}", err);
            AppError::Internal("Failed to generate id")
        })?;
        let request = relationships::insert_request(
            conn,
            NewFriendRequest {
                id,
                from_uid: from,
                to_uid: to,
                status: FriendRequestStatus::Pending,
                created_at: now,
                message,
                question,
            },
        )?;
        self.ws_registry.broadcast_to_uids(
            &[request.to_uid],
            Arc::new(ServerWsMessage::FriendRequestReceived(
                FriendRequestReceivedPayload { from_uid: from },
            )),
        );
        Ok(CreateFriendRequestResult::Created(
            self.build_request_response(conn, request, None)?,
        ))
    }

    /// Allocate the DM ID before the transaction, then publish the committed
    /// decision even when a rejected stale request must be reported as a conflict.
    pub async fn resolve_friend_request(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        request_id: i64,
        decision: FriendRequestDecision,
        metrics: &Arc<Metrics>,
    ) -> Result<FriendRequestResponse, AppError> {
        let uid = self.require_write(conn, principal)?;
        let dm_group_id = match decision {
            FriendRequestDecision::Accept => Some(self.next_dm_id().await?),
            FriendRequestDecision::Reject => None,
        };
        let (request, dm_chat_id) =
            match relationships::resolve_friend_request(conn, uid, request_id, dm_group_id)? {
                Resolution::Accepted {
                    request,
                    chat_id,
                    chat_kind,
                } => {
                    self.publish_friendship(
                        conn,
                        &request,
                        [request.from_uid, request.to_uid],
                        (chat_id, chat_kind),
                        metrics,
                    )
                    .await;
                    (request, Some(chat_id))
                }
                Resolution::Rejected(request) => (request, None),
                Resolution::RejectedWhileFriends(request) => {
                    self.publish_resolution(&request, None);
                    return Err(AppError::Conflict("You are already friends with this user"));
                }
            };
        self.publish_resolution(&request, dm_chat_id);
        self.build_request_response(conn, request, dm_chat_id)
    }

    async fn next_dm_id(&self) -> Result<i64, AppError> {
        ids::next_gid(self.id_gen.as_ref()).await.map_err(|err| {
            tracing::error!("failed to generate dm group id: {:?}", err);
            AppError::Internal("Failed to generate id")
        })
    }

    fn publish_resolution(&self, request: &FriendRequest, dm_chat_id: Option<i64>) {
        self.ws_registry.broadcast_to_uids(
            &[request.from_uid],
            Arc::new(ServerWsMessage::FriendRequestResolved(
                FriendRequestResolvedPayload {
                    dm_chat_id,
                    request_id: request.id,
                    status: request.status,
                    by_uid: request.to_uid,
                },
            )),
        );
    }

    /// Wake sync and refresh presence before the best-effort DM announcement.
    /// A system message failure must not undo or hide a committed friendship.
    async fn publish_friendship(
        &self,
        conn: &mut PgConnection,
        request: &FriendRequest,
        participants: [i32; 2],
        (chat_id, chat_kind): (i64, GroupKind),
        metrics: &Arc<Metrics>,
    ) {
        for uid in participants {
            crate::features::chats::chat::publish_membership_changed(
                &self.ws_registry,
                uid,
                chat_id,
                crate::features::chats::dto::groups::ChatMembershipChangeKind::FriendshipAccepted,
            );
        }
        self.presence
            .pair_policy_changed(participants[0], participants[1]);
        let sender_uid = request.to_uid;
        let peer_uid = request.from_uid;
        let peer_username = load_username_by_uid(conn, peer_uid)
            .unwrap_or_default()
            .unwrap_or_else(|| "Someone".to_string());
        if let Ok(SendMessageOutcome::Created(send_result)) = send_prepared_message(
            conn,
            SendPreparedMessageDeps {
                id_gen: &self.id_gen,
                media: &self.media,
                avatars: &self.avatars,
                metrics,
            },
            PreparedMessageSend {
                system_kind: Some(crate::models::SystemMessageKind::FriendRequestAccepted),
                forwarded_from_message_id: None,
                metadata: None,
                chat_id,
                chat_kind,
                sender_uid,
                message: Some(system_messages::with_user(
                    format!("accepted {peer_username}'s friend request"),
                    peer_uid,
                )),
                message_type: MessageType::System,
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
            send_result.side_effects.fire(&self.ws_registry, &self.push);
        }
    }

    fn build_request_response(
        &self,
        conn: &mut PgConnection,
        request: FriendRequest,
        dm_chat_id: Option<i64>,
    ) -> Result<FriendRequestResponse, AppError> {
        let summaries =
            build_member_summary_map(conn, &self.avatars, &[request.from_uid, request.to_uid])?;
        Ok(request_response(request, &summaries, dm_chat_id))
    }

    pub fn archive_friend_request(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        request_id: i64,
    ) -> Result<(), AppError> {
        let uid = self.require_write(conn, principal)?;
        relationships::archive_friend_request(conn, uid, request_id)
    }

    pub fn get_my_friend_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
    ) -> Result<FriendSettingsResponse, AppError> {
        let uid = actor.uid();
        let (mode, question) = relationships::get_friend_settings(conn, uid)?;
        Ok(FriendSettingsResponse { mode, question })
    }

    pub fn update_my_friend_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        body: UpdateFriendSettingsBody,
    ) -> Result<FriendSettingsResponse, AppError> {
        let uid = actor.uid();
        policy::validate_friend_verification_question(body.question.as_deref())?;
        let (mode, question) =
            relationships::upsert_friend_settings(conn, uid, body.mode, body.question)?;
        Ok(FriendSettingsResponse { mode, question })
    }

    pub fn get_user_friend_add_info(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        target_uid: i32,
    ) -> Result<FriendAddInfoResponse, AppError> {
        self.require_read(conn, principal)?;
        let (mode, question) = relationships::get_friend_settings(conn, target_uid)?;
        Ok(FriendAddInfoResponse { mode, question })
    }
}

fn request_history_entry(
    mut row: FriendRequest,
    viewer_uid: i32,
    summaries: &HashMap<i32, MemberSummary>,
) -> FriendRequestHistoryEntry {
    let direction = if row.to_uid == viewer_uid {
        FriendRequestDirection::Incoming
    } else {
        // Archiving is private to the recipient. The sender still awaits a decision.
        if row.status == FriendRequestStatus::Archived {
            row.status = FriendRequestStatus::Pending;
        }
        FriendRequestDirection::Outgoing
    };
    FriendRequestHistoryEntry {
        request: request_response(row, summaries, None),
        direction,
    }
}

fn request_response(
    request: FriendRequest,
    summaries: &HashMap<i32, MemberSummary>,
    dm_chat_id: Option<i64>,
) -> FriendRequestResponse {
    FriendRequestResponse {
        dm_chat_id,
        id: request.id,
        from: summaries
            .get(&request.from_uid)
            .cloned()
            .unwrap_or_else(|| missing_user_summary(request.from_uid)),
        to: summaries
            .get(&request.to_uid)
            .cloned()
            .unwrap_or_else(|| missing_user_summary(request.to_uid)),
        status: request.status,
        created_at: request.created_at,
        decided_at: request.decided_at,
        message: request.message,
        question: request.question,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_recipient_sees_an_archived_friend_request() {
        use FriendRequestStatus::{Accepted, Archived, Pending, Rejected};

        let summaries = HashMap::new();
        for (status, sender_status) in [
            (Pending, Pending),
            (Archived, Pending),
            (Accepted, Accepted),
            (Rejected, Rejected),
        ] {
            let row = FriendRequest {
                id: 1,
                from_uid: 10,
                to_uid: 20,
                status,
                created_at: Utc::now(),
                decided_at: None,
                message: None,
                question: None,
            };
            let sent = request_history_entry(row.clone(), row.from_uid, &summaries);
            let received = request_history_entry(row, 20, &summaries);
            assert!(matches!(sent.direction, FriendRequestDirection::Outgoing));
            assert_eq!(sent.request.status, sender_status);
            assert!(matches!(
                received.direction,
                FriendRequestDirection::Incoming
            ));
            assert_eq!(received.request.status, status);
        }
    }
}
