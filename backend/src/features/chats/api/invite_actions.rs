use std::sync::Arc;

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgConnection;
use serde_json::json;

use super::super::dto::invites::{
    CreateInviteBody, GetInviteByCodeQuery, InvitePreviewResponse, InviteResponse,
    ListInvitesQuery, ListInvitesResponse, PatchInviteBody, RedeemInviteBody, RedeemInviteResponse,
    SendInviteMessageBody, SendInviteMessageResponse,
};
use crate::errors::AppError;
use crate::features::authorization::{Action, Actor, ChatAdmin};
use crate::features::identity::authentication::Principal;
use crate::features::messages::core::{
    authorize_message_send, send_prepared_message, PreparedMessageSend, SendMessageOutcome,
};
use crate::metrics::Metrics;
use crate::models::{
    Group, GroupJoinReason, GroupRole, Invite, InviteType, MessageType, NewGroupMembership,
    SystemMessageKind,
};
use crate::schema::{group_membership, invites};
use crate::utils::transaction::AsyncTransaction;

use super::super::invites::{load_preview_invite, PreviewEligibility, INVALID_INVITE_CODE_MESSAGE};
#[cfg(test)]
use super::super::policy::parse_invite_cursor;
use super::super::{chat, db, groups, invites as invite_service, policy, TargetedInviteOutcome};
use super::members::MembershipAnnouncement;
use super::ChatsApi;

#[cfg(test)]
mod tests;

enum RedeemInviteError {
    App(AppError),
    Db(diesel::result::Error),
}

enum RedeemInviteOutcome {
    Joined(i64, crate::models::GroupKind),
    AlreadyMember,
}

/// An invitation bound to an administrator of its source chat.
struct AdminInvite<'a> {
    invite: Invite,
    admin: ChatAdmin<'a>,
}

impl<'a> AdminInvite<'a> {
    fn load(conn: &mut PgConnection, actor: &'a Actor, invite_id: i64) -> Result<Self, AppError> {
        let invite = db::load_invite_by_id(conn, invite_id)?;
        let admin = ChatAdmin::authorize(conn, actor, invite.chat_id)?;
        Ok(Self { invite, admin })
    }

    fn chat_id(&self) -> i64 {
        self.admin.chat_id()
    }

    fn id(&self) -> i64 {
        debug_assert_eq!(self.invite.chat_id, self.admin.chat_id());
        self.invite.id
    }

    fn into_invite(self) -> Invite {
        debug_assert_eq!(self.invite.chat_id, self.admin.chat_id());
        self.invite
    }
}

impl From<diesel::result::Error> for RedeemInviteError {
    fn from(error: diesel::result::Error) -> Self {
        Self::Db(error)
    }
}

impl From<AppError> for RedeemInviteError {
    fn from(error: AppError) -> Self {
        Self::App(error)
    }
}

fn load_invite_page(
    actor: &Actor,
    query: ListInvitesQuery,
    conn: &mut PgConnection,
) -> Result<ListInvitesResponse, AppError> {
    let limit = policy::invite_limit(query.limit);
    let now = Utc::now();
    let admin = match query.group_id {
        Some(group_id) => Some(ChatAdmin::authorize(conn, actor, group_id)?),
        None => None,
    };
    invite_service::load_invite_page(conn, actor, admin.as_ref(), query, limit, now)
}

impl ChatsApi {
    /// A service token may reuse an active targeted invite. Existing members need no invite.
    pub async fn ensure_targeted_invite(
        &self,
        conn: &mut PgConnection,
        principal: &Principal,
        chat_id: i64,
        target_uid: i32,
        expires_at: Option<DateTime<Utc>>,
    ) -> Result<(Group, TargetedInviteOutcome), AppError> {
        principal.require_service_action(conn, &self.authz_service, Action::InviteCreate)?;
        let now = Utc::now();
        policy::validate_targeted_invite(target_uid, expires_at, now)?;
        let chat = db::load_chat(conn, chat_id)?;
        if let Some(membership) = db::load_membership(conn, chat_id, target_uid)? {
            return Ok((chat, TargetedInviteOutcome::AlreadyMember(membership)));
        }
        if let Some(invite) =
            invite_service::find_active_targeted_invite(conn, chat_id, target_uid, now)?
        {
            return Ok((
                chat,
                TargetedInviteOutcome::Existing(invite_service::invite_to_response(invite)),
            ));
        }
        let invite = invite_service::create_targeted_invite(
            conn,
            &self.id_gen,
            chat_id,
            target_uid,
            None,
            expires_at,
        )
        .await?;
        Ok((
            chat,
            TargetedInviteOutcome::Created(invite_service::invite_to_response(invite)),
        ))
    }

    pub async fn create_invite(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        body: CreateInviteBody,
    ) -> Result<InviteResponse, AppError> {
        policy::validate_create_body(&body)?;

        let admin = ChatAdmin::authorize(conn, actor, body.chat_id)?;
        let invite = invite_service::create_invite(
            conn,
            &self.id_gen,
            invite_service::NewInviteInput {
                chat_id: admin.chat_id(),
                invite_type: body.invite_type,
                creator_uid: Some(admin.uid()),
                target_uid: body.target_uid,
                required_chat_id: body.required_chat_id,
                expires_at: body.expires_at,
            },
        )
        .await?;

        Ok(invite_service::invite_to_response(invite))
    }

    /// Creates or validates an invite and inserts its message in one transaction.
    /// Only a newly created message produces post-commit events.
    pub async fn send_invite_message(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        body: SendInviteMessageBody,
        metrics: &Arc<Metrics>,
    ) -> Result<SendInviteMessageResponse, AppError> {
        let source_admin = ChatAdmin::authorize(conn, actor, body.source_chat_id)?;
        let uid = source_admin.uid();
        let source_chat_id = source_admin.chat_id();
        let (invite, send_result) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_message_send(
                    conn,
                    body.destination_chat_id,
                    None,
                    uid,
                    &self.restricted_user_group_ids,
                )?;

                let now = Utc::now();
                let invite = if let Some(invite_id) = body.invite_id {
                    let invite = AdminInvite::load(conn, actor, invite_id)?;
                    if invite.chat_id() != source_chat_id {
                        return Err(AppError::BadRequest(
                            "Invite does not belong to source chat",
                        ));
                    }
                    let invite = invite.into_invite();
                    if !invite_service::validate_invite_is_active(&invite, now) {
                        return Err(AppError::BadRequest("Invite is no longer active"));
                    }
                    invite
                } else {
                    invite_service::create_generic_invite(
                        conn,
                        &self.id_gen,
                        source_chat_id,
                        uid,
                        body.expires_at,
                    )
                    .await?
                };

                let send_result = send_prepared_message(
                    conn,
                    self.message_deps(metrics),
                    PreparedMessageSend {
                        system_kind: None,
                        forwarded_from_message_id: None,
                        metadata: None,
                        chat_id: body.destination_chat_id,
                        chat_kind: target.kind,
                        sender_uid: uid,
                        message: Some(invite.code.clone()),
                        message_type: MessageType::Invite,
                        sticker_id: None,
                        reply_to_id: None,
                        reply_root_id: None,
                        client_generated_id: body.client_generated_id,
                        attachments: Default::default(),
                        publish_immediately: true,
                        forwarded_bundle_id: None,
                        forwarded_preview: None,
                        forward_origin: None,
                    },
                )
                .await?;
                Ok((invite, send_result))
            }
            .await;
            transaction.finish(result)?
        };
        let message = match send_result {
            SendMessageOutcome::Created(send_result) => {
                let send_result = *send_result;
                send_result
                    .side_effects
                    .fire(&self.ws_registry, &self.push_service);
                send_result.response
            }
            SendMessageOutcome::Duplicate(response) => *response,
        };

        Ok(SendInviteMessageResponse {
            invite: invite_service::invite_to_response(invite),
            message,
        })
    }

    pub fn list_invites(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: ListInvitesQuery,
    ) -> Result<ListInvitesResponse, AppError> {
        load_invite_page(actor, query, conn)
    }

    pub fn get_invite(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        invite_id: i64,
    ) -> Result<InviteResponse, AppError> {
        let invite = AdminInvite::load(conn, actor, invite_id)?;
        Ok(invite_service::invite_to_response(invite.into_invite()))
    }

    pub fn preview_invite(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: GetInviteByCodeQuery,
    ) -> Result<InvitePreviewResponse, AppError> {
        let uid = actor.uid();
        let (invite, eligibility) = load_preview_invite(conn, uid, &query.invite_code)?;
        let chat = groups::load_group_info(conn, &self.media, &self.avatars, invite.chat_id, uid)?;

        Ok(InvitePreviewResponse {
            invite: invite_service::invite_to_response(invite),
            chat,
            already_member: matches!(eligibility, PreviewEligibility::AlreadyMember),
            can_join: matches!(eligibility, PreviewEligibility::Eligible),
        })
    }

    pub fn update_invite(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        invite_id: i64,
        body: PatchInviteBody,
    ) -> Result<InviteResponse, AppError> {
        let invite = AdminInvite::load(conn, actor, invite_id)?;

        let next_expires_at = body
            .expires_at
            .ok_or(AppError::BadRequest("expires_at is required"))?;

        let updated = diesel::update(invites::table.filter(invites::id.eq(invite.id())))
            .set(invites::expires_at.eq(next_expires_at))
            .returning(Invite::as_returning())
            .get_result::<Invite>(conn)?;

        Ok(invite_service::invite_to_response(updated))
    }

    pub fn revoke_invite(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        invite_id: i64,
    ) -> Result<(), AppError> {
        let invite = AdminInvite::load(conn, actor, invite_id)?;

        diesel::update(invites::table.filter(invites::id.eq(invite.id())))
            .set(invites::revoked_at.eq(Utc::now()))
            .execute(conn)?;

        Ok(())
    }

    /// Atomically records membership and consumes a targeted invite. Joining is
    /// durable even if the subsequent system announcement cannot be delivered.
    pub async fn redeem_invite(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        body: RedeemInviteBody,
        metrics: &Arc<Metrics>,
    ) -> Result<RedeemInviteResponse, AppError> {
        let uid = actor.uid();
        let code = body.code.trim();
        if code.is_empty() {
            return Err(AppError::BadRequest(INVALID_INVITE_CODE_MESSAGE));
        }

        let outcome = conn
            .transaction::<RedeemInviteOutcome, RedeemInviteError, _>(|conn| {
                let (invite, eligibility) = load_preview_invite(conn, uid, code)?;
                match eligibility {
                    PreviewEligibility::AlreadyMember => {
                        return Ok(RedeemInviteOutcome::AlreadyMember)
                    }
                    PreviewEligibility::NotInvited => {
                        return Err(AppError::Forbidden("Not eligible for this invite").into());
                    }
                    PreviewEligibility::Used => {
                        return Err(AppError::Conflict("Invite already used").into());
                    }
                    PreviewEligibility::Eligible => {}
                }
                let now = Utc::now();

                let (last_message_id, chat_kind): (Option<i64>, crate::models::GroupKind) =
                    crate::schema::groups::table
                        .filter(crate::schema::groups::id.eq(invite.chat_id))
                        .select((
                            crate::schema::groups::last_message_id,
                            crate::schema::groups::kind,
                        ))
                        .first(conn)?;
                match diesel::insert_into(group_membership::table)
                    .values(&NewGroupMembership {
                        chat_id: invite.chat_id,
                        uid,
                        role: GroupRole::Member,
                        joined_at: now,
                        join_reason: GroupJoinReason::InviteCode,
                        join_reason_extra: Some(json!({
                            "invite_id": invite.id.to_string(),
                            "code": invite.code,
                            "creator_uid": invite.creator_uid,
                        })),
                        last_read_message_id: last_message_id,
                    })
                    .execute(conn)
                {
                    Ok(_) => {}
                    Err(diesel::result::Error::DatabaseError(
                        diesel::result::DatabaseErrorKind::UniqueViolation,
                        _,
                    )) => {
                        return Ok(RedeemInviteOutcome::AlreadyMember);
                    }
                    Err(other) => return Err(RedeemInviteError::Db(other)),
                }

                if invite.invite_type == InviteType::Targeted {
                    let updated = diesel::update(
                        invites::table
                            .filter(invites::id.eq(invite.id).and(invites::used_at.is_null())),
                    )
                    .set(invites::used_at.eq(now))
                    .execute(conn)?;

                    if updated != 1 {
                        return Err(AppError::Conflict("Invite already used").into());
                    }
                }

                Ok(RedeemInviteOutcome::Joined(invite.chat_id, chat_kind))
            })
            .map_err(|error| match error {
                RedeemInviteError::App(error) => error,
                RedeemInviteError::Db(other) => {
                    tracing::error!("redeem invite: {:?}", other);
                    AppError::Internal("Failed to redeem invite")
                }
            })?;

        let (chat_id, chat_kind) = match outcome {
            RedeemInviteOutcome::Joined(chat_id, chat_kind) => (chat_id, chat_kind),
            RedeemInviteOutcome::AlreadyMember => {
                return Err(AppError::Conflict("Already a member of this chat"));
            }
        };

        self.announce_membership(
            conn,
            MembershipAnnouncement {
                chat_id,
                chat_kind,
                sender_uid: uid,
                system_kind: SystemMessageKind::MemberJoined,
                message: "joined the chat".to_string(),
            },
            metrics,
        )
        .await;
        chat::publish_membership_changed(&self.ws_registry, uid, chat_id);
        let chat = groups::load_group_info(conn, &self.media, &self.avatars, chat_id, uid)?;
        Ok(RedeemInviteResponse { chat })
    }
}
