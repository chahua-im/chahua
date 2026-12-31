use std::sync::Arc;

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgConnection;
use serde_json::json;

use super::super::dto::groups::ChatMembershipChangeKind;
use super::super::dto::invites::{
    CreateInviteBody, GetInviteByCodeQuery, InviteCardResponse, InviteMedalCatalogResponse,
    InvitePreviewResponse, InviteReadAccessGroupsResponse, InviteRequirement, InviteResponse,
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
    Group, GroupJoinReason, GroupKind, GroupRole, Invite, InviteJoinRequestStatus, InviteType,
    MessageType, NewGroupMembership, SystemMessageKind,
};
use crate::schema::{group_membership, groups, invites, media};
use crate::utils::transaction::AsyncTransaction;

mod join_requests;
use super::super::db::{is_member, load_invite_by_id};
use super::super::invites::{
    load_invite_by_code, meets_requirement, preview_eligibility, require_active_invite,
    validate_invite_is_active, PreviewEligibility,
};
use super::super::policy::parse_invite_cursor;
use super::super::speaking::{lock_admission, lock_chat};
use super::super::{
    chat, db, groups::load_group_info, invite_requirements, invites as invite_service, policy,
    TargetedInviteOutcome,
};
use super::members::MembershipAnnouncement;
use super::ChatsApi;
pub(super) use join_requests::{close_join_request_for_member, publish_join_requests_changed};

#[cfg(test)]
mod tests;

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

fn lock_invite_by_code(conn: &mut PgConnection, code: &str, uid: i32) -> Result<Invite, AppError> {
    let invite = load_invite_by_code(conn, code)?;
    lock_admission(conn, invite.chat_id, uid)?;
    load_invite_by_id(conn, invite.id)
}

fn delete_invite(
    actor: &Actor,
    invite_id: i64,
    conn: &mut PgConnection,
) -> Result<Option<i64>, AppError> {
    conn.transaction(|conn| {
        let invite = load_invite_by_id(conn, invite_id)?;
        lock_chat(conn, invite.chat_id, true)?;
        let admin = ChatAdmin::authorize(conn, actor, invite.chat_id)?;
        let now = Utc::now();
        diesel::update(
            invites::table
                .find(invite_id)
                .filter(invites::revoked_at.is_null()),
        )
        .set(invites::revoked_at.eq(now))
        .execute(conn)?;
        let changed = join_requests::cancel_requests(conn, invite_id, admin.uid(), now)?;
        Ok(changed.then_some(invite.chat_id))
    })
}

fn redeem_membership(
    conn: &mut PgConnection,
    uid: i32,
    code: &str,
) -> Result<(i64, GroupKind, bool), AppError> {
    conn.transaction(|conn| {
        let invite = lock_invite_by_code(conn, code, uid)?;
        require_active_invite(&invite)?;
        match preview_eligibility(conn, &invite, uid)? {
            PreviewEligibility::AlreadyMember => {
                return Err(AppError::Conflict("Already a member of this chat"));
            }
            PreviewEligibility::NotInvited => {
                return Err(AppError::Forbidden("Not eligible for this invite"));
            }
            PreviewEligibility::Used => return Err(AppError::Conflict("Invite already used")),
            PreviewEligibility::RequiresApproval => {
                return Err(AppError::Forbidden("This invitation requires approval"));
            }
            PreviewEligibility::Eligible => {}
        }

        let now = Utc::now();
        let chat_kind = insert_invited_member(conn, &invite, uid, now)?;
        if invite.invite_type == InviteType::Targeted {
            diesel::update(invites::table.find(invite.id))
                .set(invites::used_at.eq(now))
                .execute(conn)?;
        }
        let request_closed = close_join_request_for_member(conn, invite.chat_id, uid, now)?;
        Ok((invite.chat_id, chat_kind, request_closed))
    })
}

fn insert_invited_member(
    conn: &mut PgConnection,
    invite: &Invite,
    uid: i32,
    now: DateTime<Utc>,
) -> Result<GroupKind, AppError> {
    let (last_message_id, kind): (Option<i64>, GroupKind) = groups::table
        .find(invite.chat_id)
        // Concurrent joins can share the boundary. A message cannot advance
        // last_message_id between this read and the membership commit.
        .select((groups::last_message_id, groups::kind))
        .for_share()
        .first(conn)?;
    if kind != GroupKind::Group {
        return Err(AppError::BadRequest("DM chats cannot have invites"));
    }
    let inserted = diesel::insert_into(group_membership::table)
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
        .on_conflict((group_membership::chat_id, group_membership::uid))
        .do_nothing()
        .execute(conn)?;
    if inserted == 0 {
        return Err(AppError::Conflict("Already a member of this chat"));
    }
    Ok(kind)
}

/// Resolves display names in batches for this page only, excluding the lookahead row.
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
                TargetedInviteOutcome::Existing(invite_service::invite_to_response(invite)?),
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
            TargetedInviteOutcome::Created(invite_service::invite_to_response(invite)?),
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
        let mut requirement = body.requirement;
        if let Some(required_chat_id) = requirement
            .as_ref()
            .and_then(InviteRequirement::membership_chat)
        {
            if required_chat_id == body.chat_id {
                return Err(AppError::BadRequest(
                    "Required chat must differ from the invited chat",
                ));
            }
            let _member = crate::features::authorization::ChatMember::authorize(
                conn,
                actor,
                required_chat_id,
            )?;
            let kind: GroupKind = groups::table
                .find(required_chat_id)
                .select(groups::kind)
                .first(conn)?;
            if kind != GroupKind::Group {
                return Err(AppError::BadRequest(
                    "The membership requirement must reference a group chat",
                ));
            }
        }
        if let Some(medal_ids) = requirement
            .as_mut()
            .and_then(InviteRequirement::medal_ids_mut)
        {
            medal_ids.sort_unstable();
            medal_ids.dedup();
            if !invite_requirements::medals_available(conn, medal_ids)? {
                return Err(AppError::BadRequest("Unknown or disabled forum medal"));
            }
        }
        let invite = invite_service::create_invite(
            conn,
            &self.id_gen,
            invite_service::NewInviteInput {
                chat_id: admin.chat_id(),
                invite_type: body.invite_type,
                creator_uid: Some(admin.uid()),
                target_uid: body.target_uid,
                requirement,
                requires_approval: body.requires_approval,
                approval_question: body
                    .approval_question
                    .map(|question| question.trim().to_owned()),
                expires_at: body.expires_at,
            },
        )
        .await?;
        invite_service::invite_to_response(invite)
    }

    pub fn invite_read_access_groups(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
    ) -> Result<InviteReadAccessGroupsResponse, AppError> {
        let _admin = ChatAdmin::authorize(conn, actor, chat_id)?;
        Ok(InviteReadAccessGroupsResponse {
            groups: invite_requirements::read_access_groups(conn)?,
        })
    }

    pub fn invite_medal_catalog(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
    ) -> Result<InviteMedalCatalogResponse, AppError> {
        let _admin = ChatAdmin::authorize(conn, actor, chat_id)?;
        Ok(InviteMedalCatalogResponse {
            medals: invite_requirements::medal_catalog(conn)?,
        })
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
            invite: invite_service::invite_to_response(invite)?,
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
        invite_service::invite_to_response(invite.into_invite())
    }

    /// Cards show the same public fields to every viewer. Eligibility and
    /// application history are evaluated only when opening the invitation.
    pub fn invite_card(
        &self,
        conn: &mut PgConnection,
        code: &str,
    ) -> Result<InviteCardResponse, AppError> {
        let (name, description, avatar_key, expires_at, revoked_at) = invites::table
            .inner_join(groups::table)
            .left_join(
                media::table.on(groups::avatar_image_id
                    .eq(media::id.nullable())
                    .and(media::deleted_at.is_null())),
            )
            .filter(invites::code.eq(invite_service::checked_code(code)?))
            .select((
                groups::name,
                groups::description,
                media::storage_key.nullable(),
                invites::expires_at,
                invites::revoked_at,
            ))
            .first::<(
                String,
                Option<String>,
                Option<String>,
                Option<DateTime<Utc>>,
                Option<DateTime<Utc>>,
            )>(conn)
            .optional()?
            .ok_or(AppError::NotFound("Invite not found"))?;
        if !invite_service::is_active(revoked_at, expires_at, Utc::now()) {
            return Err(AppError::Gone("Invite is no longer active"));
        }
        Ok(InviteCardResponse {
            name,
            description,
            avatar: avatar_key.map(|key| self.media.public_url(&key)),
            expires_at,
        })
    }

    pub fn preview_invite(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: GetInviteByCodeQuery,
    ) -> Result<InvitePreviewResponse, AppError> {
        let uid = actor.uid();
        let invite = load_invite_by_code(conn, &query.invite_code)?;
        let active = validate_invite_is_active(&invite, Utc::now());
        let (eligibility, request_status) = if active {
            let eligibility = preview_eligibility(conn, &invite, uid)?;
            let status = if invite.requires_approval
                && eligibility != PreviewEligibility::AlreadyMember
            {
                join_requests::preview_request_status(conn, invite.chat_id, invite.id, uid, active)?
            } else {
                None
            };
            (eligibility, status)
        } else {
            if !invite.requires_approval {
                return Err(AppError::Gone("Invite is no longer active"));
            }
            let status = join_requests::preview_request_status(
                conn,
                invite.chat_id,
                invite.id,
                uid,
                active,
            )?
            .ok_or(AppError::Gone("Invite is no longer active"))?;
            let eligibility = if is_member(conn, invite.chat_id, uid)? {
                PreviewEligibility::AlreadyMember
            } else {
                PreviewEligibility::NotInvited
            };
            (eligibility, Some(status))
        };
        let chat = load_group_info(conn, &self.media, &self.avatars, invite.chat_id, uid)?;
        Ok(InvitePreviewResponse {
            invite: invite_service::invite_to_preview(invite, uid),
            chat,
            already_member: eligibility == PreviewEligibility::AlreadyMember,
            can_join: eligibility == PreviewEligibility::Eligible,
            can_apply: eligibility == PreviewEligibility::RequiresApproval
                && request_status != Some(InviteJoinRequestStatus::Pending),
            request_status,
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

        invite_service::invite_to_response(updated)
    }

    pub fn revoke_invite(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        invite_id: i64,
    ) -> Result<(), AppError> {
        if let Some(chat_id) = delete_invite(actor, invite_id, conn)? {
            publish_join_requests_changed(conn, &self.ws_registry, chat_id);
        }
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
        let (chat_id, chat_kind, request_closed) = redeem_membership(conn, uid, &body.code)?;
        if request_closed {
            publish_join_requests_changed(conn, &self.ws_registry, chat_id);
        }

        self.publish_invite_join(conn, uid, chat_id, chat_kind, metrics)
            .await;
        let chat = load_group_info(conn, &self.media, &self.avatars, chat_id, uid)?;
        Ok(RedeemInviteResponse { chat })
    }
    async fn publish_invite_join(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        chat_kind: GroupKind,
        metrics: &Arc<Metrics>,
    ) {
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
        chat::publish_membership_changed(
            &self.ws_registry,
            uid,
            chat_id,
            ChatMembershipChangeKind::GroupJoined,
        );
    }
}
