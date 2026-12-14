use std::sync::Arc;

use axum::{
    extract::{Json, Path, Query, State},
    http::StatusCode,
};
use serde::Deserialize;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::chats::dto::invites::{
    ApplyInviteBody, CreateInviteBody, DecideInviteJoinRequestBody, GetInviteByCodeQuery,
    InviteCatalogQuery, InviteJoinRequestResponse, InviteMedalCatalogResponse,
    InvitePreviewResponse, InviteReadAccessGroupsResponse, InviteResponse,
    ListInviteJoinRequestsQuery, ListInviteJoinRequestsResponse, ListInvitesQuery,
    ListInvitesResponse, MyInviteJoinRequestQuery, MyInviteJoinRequestResponse, PatchInviteBody,
    PendingInviteChatsResponse, RedeemInviteBody, RedeemInviteResponse, SendInviteMessageBody,
    SendInviteMessageResponse,
};
use crate::features::chats::ChatsApi;
use crate::metrics::Metrics;
use crate::transport::http::extractors::DbConn;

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
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
    Json(body): Json<CreateInviteBody>,
) -> Result<(StatusCode, Json<InviteResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let response = chats.create_invite(&mut conn, &actor, body).await?;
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
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    State(metrics): State<Arc<Metrics>>,
    conn: DbConn,
    Json(body): Json<SendInviteMessageBody>,
) -> Result<(StatusCode, Json<SendInviteMessageResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let response = chats
            .send_invite_message(&mut conn, &actor, body, &metrics)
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
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
    Query(query): Query<ListInvitesQuery>,
) -> Result<Json<ListInvitesResponse>, AppError> {
    conn.run(move |mut conn| async move { chats.list_invites(&mut conn, &actor, query).map(Json) })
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
    actor: Actor,
    Path(InviteIdPath { invite_id }): Path<InviteIdPath>,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
) -> Result<Json<InviteResponse>, AppError> {
    conn.run(
        move |mut conn| async move { chats.get_invite(&mut conn, &actor, invite_id).map(Json) },
    )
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
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
    Query(query): Query<GetInviteByCodeQuery>,
) -> Result<Json<InvitePreviewResponse>, AppError> {
    conn.run(
        move |mut conn| async move { chats.preview_invite(&mut conn, &actor, query).map(Json) },
    )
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
    actor: Actor,
    Path(InviteIdPath { invite_id }): Path<InviteIdPath>,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
    Json(body): Json<PatchInviteBody>,
) -> Result<Json<InviteResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .update_invite(&mut conn, &actor, invite_id, body)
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
    actor: Actor,
    Path(InviteIdPath { invite_id }): Path<InviteIdPath>,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        chats.revoke_invite(&mut conn, &actor, invite_id)?;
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
        (status = 403, description = "Not eligible for this invitation or approval is required"),
        (status = 404, description = "Invitation does not exist"),
        (status = 409, description = "Already a member or targeted invitation already used"),
        (status = 410, description = "Invitation expired or revoked")
    ),
    security(("bearer_jwt" = []))
)]
async fn post_redeem_invite(
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    State(metrics): State<Arc<Metrics>>,
    conn: DbConn,
    Json(body): Json<RedeemInviteBody>,
) -> Result<Json<RedeemInviteResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .redeem_invite(&mut conn, &actor, body, &metrics)
            .await
            .map(Json)
    })
    .await
}

#[utoipa::path(
    post, path = "/join-requests", tag = "invites", request_body = ApplyInviteBody,
    responses(
        (status = 200, description = "Pending application, including an existing application for the same chat", body = InviteJoinRequestResponse),
        (status = 400, description = "Invalid code or verification response, or invitation allows direct joining"),
        (status = 403, description = "Applicant does not meet the requirement"),
        (status = 404, description = "Invitation not found"),
        (status = 409, description = "Already a member"),
        (status = 410, description = "Invitation expired or revoked"),
    ),
    security(("bearer_jwt" = []))
)]
async fn apply(
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
    Json(body): Json<ApplyInviteBody>,
) -> Result<Json<InviteJoinRequestResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .apply_for_invite(&actor, body, &mut conn)
            .await
            .map(Json)
    })
    .await
}

#[utoipa::path(
    get, path = "/join-requests/mine", tag = "invites", params(MyInviteJoinRequestQuery),
    responses((status = 200, description = "Current user's latest application for the chat", body = MyInviteJoinRequestResponse)),
    security(("bearer_jwt" = []))
)]
async fn my_join_request(
    actor: Actor,
    conn: DbConn,
    Query(query): Query<MyInviteJoinRequestQuery>,
) -> Result<Json<MyInviteJoinRequestResponse>, AppError> {
    conn.run(move |mut conn| async move {
        ChatsApi::my_join_request(&actor, query, &mut conn).map(Json)
    })
    .await
}

#[utoipa::path(
    get, path = "/join-requests", tag = "invites", params(ListInviteJoinRequestsQuery),
    responses(
        (status = 200, description = "Pending applications, newest first", body = ListInviteJoinRequestsResponse),
        (status = 403, description = "Chat administrator role required"),
    ),
    security(("bearer_jwt" = []))
)]
async fn list_join_requests(
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    conn: DbConn,
    Query(query): Query<ListInviteJoinRequestsQuery>,
) -> Result<Json<ListInviteJoinRequestsResponse>, AppError> {
    conn.run(
        move |mut conn| async move { chats.list_join_requests(&actor, query, &mut conn).map(Json) },
    )
    .await
}

#[utoipa::path(
    get, path = "/join-requests/chats", tag = "invites",
    responses((status = 200, description = "Pending request counts for chats administered by the user", body = PendingInviteChatsResponse)),
    security(("bearer_jwt" = []))
)]
async fn pending_invite_chats(
    actor: Actor,
    conn: DbConn,
) -> Result<Json<PendingInviteChatsResponse>, AppError> {
    conn.run(
        move |mut conn| async move { ChatsApi::pending_invite_chats(&actor, &mut conn).map(Json) },
    )
    .await
}

#[utoipa::path(
    post, path = "/join-requests/{request_id}/decision", tag = "invites",
    params(("request_id" = String, Path, description = "Join request ID")),
    request_body = DecideInviteJoinRequestBody,
    responses(
        (status = 200, description = "Resolved application", body = InviteJoinRequestResponse),
        (status = 403, description = "Chat administrator role required or applicant no longer meets the requirement"),
        (status = 404, description = "Join request not found"),
        (status = 409, description = "Application was resolved with a different outcome"),
        (status = 410, description = "Invitation revoked"),
    ),
    security(("bearer_jwt" = []))
)]
async fn decide_join_request(
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    State(metrics): State<Arc<Metrics>>,
    Path(request_id): Path<i64>,
    conn: DbConn,
    Json(body): Json<DecideInviteJoinRequestBody>,
) -> Result<Json<InviteJoinRequestResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .decide_join_request(&actor, request_id, body, &mut conn, &metrics)
            .await
            .map(Json)
    })
    .await
}

#[utoipa::path(
    get, path = "/read-access-groups", tag = "invites", params(InviteCatalogQuery),
    responses((status = 200, description = "Forum groups and reading access for invite requirements", body = InviteReadAccessGroupsResponse)),
    security(("bearer_jwt" = []))
)]
async fn read_access_groups(
    State(chats): State<Arc<ChatsApi>>,
    actor: Actor,
    conn: DbConn,
    Query(query): Query<InviteCatalogQuery>,
) -> Result<Json<InviteReadAccessGroupsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .invite_read_access_groups(&mut conn, &actor, query.chat_id)
            .map(Json)
    })
    .await
}

#[utoipa::path(
    get, path = "/medal-catalog", tag = "invites", params(InviteCatalogQuery),
    responses((status = 200, description = "Forum medals available for invite requirements", body = InviteMedalCatalogResponse)),
    security(("bearer_jwt" = []))
)]
async fn medal_catalog(
    State(chats): State<Arc<ChatsApi>>,
    actor: Actor,
    conn: DbConn,
    Query(query): Query<InviteCatalogQuery>,
) -> Result<Json<InviteMedalCatalogResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .invite_medal_catalog(&mut conn, &actor, query.chat_id)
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
        .routes(routes!(read_access_groups))
        .routes(routes!(medal_catalog))
        .routes(routes!(get_invite, patch_invite, delete_invite))
        .routes(routes!(apply, list_join_requests))
        .routes(routes!(my_join_request))
        .routes(routes!(decide_join_request))
        .routes(routes!(pending_invite_chats))
}
