use std::sync::Arc;

use axum::{
    extract::{Json, Path, Query, State},
    http::StatusCode,
};
use serde::Deserialize;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::errors::AppError;
use crate::features::chats::dto::invites::{
    CreateInviteBody, GetInviteByCodeQuery, InvitePreviewResponse, InviteResponse,
    ListInvitesQuery, ListInvitesResponse, PatchInviteBody, RedeemInviteBody, RedeemInviteResponse,
    SendInviteMessageBody, SendInviteMessageResponse,
};
use crate::features::chats::Chats;
use crate::metrics::Metrics;
use crate::transport::http::{auth::CurrentUid, extractors::DbConn};

#[derive(Deserialize)]
struct InviteIdPath {
    invite_id: i64,
}

#[utoipa::path(
    post,
    path = "/",
    tag = "invites",
    request_body = CreateInviteBody,
    responses(
        (status = 201, description = "Invite created", body = InviteResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn post_invite(
    CurrentUid(uid): CurrentUid,
    State(chats): State<Arc<Chats>>,
    conn: DbConn,
    Json(body): Json<CreateInviteBody>,
) -> Result<(StatusCode, Json<InviteResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let response = chats.create_invite(&mut conn, uid, body).await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

#[utoipa::path(
    post,
    path = "/send",
    tag = "invites",
    request_body = SendInviteMessageBody,
    responses(
        (status = 201, description = "Invite message sent", body = SendInviteMessageResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn post_send_invite_message(
    CurrentUid(uid): CurrentUid,
    State(chats): State<Arc<Chats>>,
    State(metrics): State<Arc<Metrics>>,
    conn: DbConn,
    Json(body): Json<SendInviteMessageBody>,
) -> Result<(StatusCode, Json<SendInviteMessageResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let response = chats
            .send_invite_message(&mut conn, uid, body, &metrics)
            .await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

#[utoipa::path(
    get,
    path = "/",
    tag = "invites",
    params(ListInvitesQuery),
    responses(
        (status = 200, description = "List of invites", body = ListInvitesResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn get_invites(
    CurrentUid(uid): CurrentUid,
    State(chats): State<Arc<Chats>>,
    conn: DbConn,
    Query(query): Query<ListInvitesQuery>,
) -> Result<Json<ListInvitesResponse>, AppError> {
    conn.run(move |mut conn| async move { chats.list_invites(&mut conn, uid, query).map(Json) })
        .await
}

#[utoipa::path(
    get,
    path = "/invite/{invite_id}",
    tag = "invites",
    params(
        ("invite_id" = String, Path, description = "Invite ID")
    ),
    responses(
        (status = 200, description = "Invite details", body = InviteResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn get_invite(
    CurrentUid(uid): CurrentUid,
    Path(InviteIdPath { invite_id }): Path<InviteIdPath>,
    State(chats): State<Arc<Chats>>,
    conn: DbConn,
) -> Result<Json<InviteResponse>, AppError> {
    conn.run(move |mut conn| async move { chats.get_invite(&mut conn, uid, invite_id).map(Json) })
        .await
}

#[utoipa::path(
    get,
    path = "/invite",
    tag = "invites",
    params(GetInviteByCodeQuery),
    responses(
        (status = 200, description = "Invite preview", body = InvitePreviewResponse),
        (status = 400, description = "Invalid invitation code"),
        (status = 404, description = "Invitation does not exist"),
        (status = 410, description = "Invitation expired or revoked")
    ),
    security(("bearer_jwt" = []))
)]
async fn get_invite_by_code(
    CurrentUid(uid): CurrentUid,
    State(chats): State<Arc<Chats>>,
    conn: DbConn,
    Query(query): Query<GetInviteByCodeQuery>,
) -> Result<Json<InvitePreviewResponse>, AppError> {
    conn.run(move |mut conn| async move { chats.preview_invite(&mut conn, uid, query).map(Json) })
        .await
}

#[utoipa::path(
    patch,
    path = "/invite/{invite_id}",
    tag = "invites",
    params(
        ("invite_id" = String, Path, description = "Invite ID")
    ),
    request_body = PatchInviteBody,
    responses(
        (status = 200, description = "Invite updated", body = InviteResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn patch_invite(
    CurrentUid(uid): CurrentUid,
    Path(InviteIdPath { invite_id }): Path<InviteIdPath>,
    State(chats): State<Arc<Chats>>,
    conn: DbConn,
    Json(body): Json<PatchInviteBody>,
) -> Result<Json<InviteResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .update_invite(&mut conn, uid, invite_id, body)
            .map(Json)
    })
    .await
}

#[utoipa::path(
    delete,
    path = "/invite/{invite_id}",
    tag = "invites",
    params(
        ("invite_id" = String, Path, description = "Invite ID")
    ),
    responses(
        (status = 204, description = "Invite deleted")
    ),
    security(("bearer_jwt" = []))
)]
async fn delete_invite(
    CurrentUid(uid): CurrentUid,
    Path(InviteIdPath { invite_id }): Path<InviteIdPath>,
    State(chats): State<Arc<Chats>>,
    conn: DbConn,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        chats.revoke_invite(&mut conn, uid, invite_id)?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[utoipa::path(
    post,
    path = "/redeem",
    tag = "invites",
    request_body = RedeemInviteBody,
    responses(
        (status = 200, description = "Invite redeemed", body = RedeemInviteResponse),
        (status = 400, description = "Empty invitation code"),
        (status = 403, description = "Not eligible for this invitation"),
        (status = 404, description = "Invitation does not exist"),
        (status = 409, description = "Already a member or targeted invitation already used"),
        (status = 410, description = "Invitation expired or revoked")
    ),
    security(("bearer_jwt" = []))
)]
async fn post_redeem_invite(
    CurrentUid(uid): CurrentUid,
    State(chats): State<Arc<Chats>>,
    State(metrics): State<Arc<Metrics>>,
    conn: DbConn,
    Json(body): Json<RedeemInviteBody>,
) -> Result<Json<RedeemInviteResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .redeem_invite(&mut conn, uid, body, &metrics)
            .await
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new()
        .routes(routes!(post_invite, get_invites))
        .routes(routes!(post_send_invite_message))
        .routes(routes!(post_redeem_invite))
        .routes(routes!(get_invite_by_code))
        .routes(routes!(get_invite, patch_invite, delete_invite))
}
