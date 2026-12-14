use std::sync::Arc;

use axum::{
    extract::{Json, State},
    http::StatusCode,
};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use super::dto::invites::{
    ExternalCreateInviteRequest, ExternalCreateInviteResponse, ExternalInviteChatResponse,
    ExternalInviteMembershipResponse, ExternalInviteStatus,
};
use crate::errors::AppError;
use crate::features::chats::{ChatsApi, TargetedInviteOutcome};
use crate::features::identity::authentication::Principal;
use crate::models::{Group, GroupMembership};
use crate::transport::http::extractors::DbConn;

#[utoipa::path(
    post,
    path = "/",
    tag = "external-invites",
    request_body = ExternalCreateInviteRequest,
    responses(
        (status = 200, description = "Existing invite or existing membership", body = ExternalCreateInviteResponse),
        (status = 201, description = "Invite created", body = ExternalCreateInviteResponse)
    ),
    security(("service_token_bearer" = []))
)]
async fn post_external_invite(
    principal: Principal,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
    Json(body): Json<ExternalCreateInviteRequest>,
) -> Result<(StatusCode, Json<ExternalCreateInviteResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let (chat, outcome) = chats
            .ensure_targeted_invite(
                &mut conn,
                &principal,
                body.chat_id,
                body.target_uid,
                body.expires_at,
            )
            .await?;
        let (status_code, status, invite, membership) = match outcome {
            TargetedInviteOutcome::AlreadyMember(member) => (
                StatusCode::OK,
                ExternalInviteStatus::AlreadyMember,
                None,
                Some(membership_to_response(member)),
            ),
            TargetedInviteOutcome::Existing(invite) => (
                StatusCode::OK,
                ExternalInviteStatus::Existing,
                Some(invite),
                None,
            ),
            TargetedInviteOutcome::Created(invite) => (
                StatusCode::CREATED,
                ExternalInviteStatus::Created,
                Some(invite),
                None,
            ),
        };
        Ok((
            status_code,
            Json(ExternalCreateInviteResponse {
                status,
                invite,
                chat: chat_to_response(chat),
                membership,
            }),
        ))
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new().routes(routes!(post_external_invite))
}

fn chat_to_response(chat: Group) -> ExternalInviteChatResponse {
    ExternalInviteChatResponse {
        id: chat.id,
        name: chat.name,
        description: chat.description,
        avatar_image_id: chat.avatar_image_id,
        visibility: chat.visibility,
        created_at: chat.created_at,
    }
}

fn membership_to_response(membership: GroupMembership) -> ExternalInviteMembershipResponse {
    ExternalInviteMembershipResponse {
        role: membership.role,
        joined_at: membership.joined_at,
    }
}
