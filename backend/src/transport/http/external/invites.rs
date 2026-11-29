use axum::{
    extract::{Json, State},
    http::StatusCode,
};
use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgConnection;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::db::schema::{group_membership, groups};
use crate::dto::external::invites::{
    ExternalCreateInviteRequest, ExternalCreateInviteResponse, ExternalInviteChatResponse,
    ExternalInviteMembershipResponse, ExternalInviteStatus,
};
use crate::errors::AppError;
use crate::features::groups::invites::queries as invite_service;
use crate::infra::auth::authentication::Principal;
use crate::infra::auth::authorization::Action as AuthzAction;
use crate::models::{Group, GroupMembership};
use crate::transport::http::extractors::DbConn;
use crate::AppState;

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
    State(state): State<AppState>,
    conn: DbConn,
    Json(body): Json<ExternalCreateInviteRequest>,
) -> Result<(StatusCode, Json<ExternalCreateInviteResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let conn = &mut *conn;
        principal.require_service_action(conn, &state.authz_service, AuthzAction::InviteCreate)?;

        let now = Utc::now();
        validate_request(&body, now)?;

        let chat = load_chat(conn, body.chat_id)?;
        if let Some(membership) = load_membership(conn, body.chat_id, body.target_uid)? {
            return Ok((
                StatusCode::OK,
                Json(ExternalCreateInviteResponse {
                    status: ExternalInviteStatus::AlreadyMember,
                    invite: None,
                    chat: chat_to_response(chat),
                    membership: Some(membership_to_response(membership)),
                }),
            ));
        }

        if let Some(invite) =
            invite_service::find_active_targeted_invite(conn, body.chat_id, body.target_uid, now)?
        {
            return Ok((
                StatusCode::OK,
                Json(ExternalCreateInviteResponse {
                    status: ExternalInviteStatus::Existing,
                    invite: Some(invite_service::invite_to_response(invite)),
                    chat: chat_to_response(chat),
                    membership: None,
                }),
            ));
        }

        let invite = invite_service::create_targeted_invite(
            conn,
            state.id_gen.as_ref(),
            body.chat_id,
            body.target_uid,
            None,
            body.expires_at,
        )
        .await?;

        Ok((
            StatusCode::CREATED,
            Json(ExternalCreateInviteResponse {
                status: ExternalInviteStatus::Created,
                invite: Some(invite_service::invite_to_response(invite)),
                chat: chat_to_response(chat),
                membership: None,
            }),
        ))
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new().routes(routes!(post_external_invite))
}

fn validate_request(
    body: &ExternalCreateInviteRequest,
    now: DateTime<Utc>,
) -> Result<(), AppError> {
    if body.target_uid <= 0 {
        return Err(AppError::BadRequest("targetUid is invalid"));
    }

    if let Some(expires_at) = body.expires_at {
        if expires_at <= now {
            return Err(AppError::BadRequest("expiresAt must be in the future"));
        }
    }

    Ok(())
}

fn load_chat(conn: &mut PgConnection, chat_id: i64) -> Result<Group, AppError> {
    groups::table
        .filter(groups::id.eq(chat_id))
        .select(Group::as_select())
        .first(conn)
        .optional()?
        .ok_or(AppError::NotFound("Chat not found"))
}

fn load_membership(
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

#[cfg(test)]
mod tests {
    use crate::dto::external::invites::ExternalCreateInviteRequest;
    use crate::errors::AppError;
    use crate::transport::http::external::invites::validate_request;
    use chrono::{Duration, TimeZone, Utc};

    #[test]
    fn validate_request_rejects_past_expiration() {
        let now = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        let body = ExternalCreateInviteRequest {
            chat_id: 10,
            target_uid: 42,
            expires_at: Some(now - Duration::seconds(1)),
        };

        assert!(matches!(
            validate_request(&body, now),
            Err(AppError::BadRequest("expiresAt must be in the future"))
        ));
    }

    #[test]
    fn validate_request_accepts_future_expiration() {
        let now = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        let body = ExternalCreateInviteRequest {
            chat_id: 10,
            target_uid: 42,
            expires_at: Some(now + Duration::seconds(1)),
        };

        assert!(validate_request(&body, now).is_ok());
    }
}
