use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use utoipa_axum::router::OpenApiRouter;

use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::chats::dto::members::{
    AddMemberBody, ListMembersQuery, ListMembersResponse, MemberResponse, RemoveMemberQuery,
    UpdateMemberBody,
};
use crate::features::chats::ChatsApi;
use crate::metrics::Metrics;
use crate::transport::http::extractors::DbConn;

#[derive(serde::Deserialize)]
pub struct ChatIdPath {
    pub chat_id: i64,
}

#[derive(serde::Deserialize)]
pub struct MemberPath {
    chat_id: i64,
    uid: i32,
}

/// GET /group/:chat_id/members — List members of a chat.
#[utoipa::path(
    get,
    path = "/",
    tag = "members",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("limit" = Option<i64>, Query, description = "Page size limit"),
        ("after" = Option<i32>, Query, description = "Cursor for pagination"),
        ("q" = Option<String>, Query, description = "Search query"),
        ("mode" = Option<crate::features::identity::user::UserSearchMode>, Query, description = "Search mode"),
    ),
    responses(
        (status = OK, body = ListMembersResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_members(
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    conn: DbConn,
    Query(query): Query<ListMembersQuery>,
) -> Result<Json<ListMembersResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .list_members(&mut conn, &actor, chat_id, query)
            .map(Json)
    })
    .await
}

/// POST /group/:chat_id/members — Add a member to the chat (caller must be admin).
#[utoipa::path(
    post,
    path = "/",
    tag = "members",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
    ),
    request_body = AddMemberBody,
    responses(
        (status = CREATED, body = MemberResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn post_add_member(
    actor: Actor,
    State(chats): State<Arc<ChatsApi>>,
    State(metrics): State<Arc<Metrics>>,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    conn: DbConn,
    Json(body): Json<AddMemberBody>,
) -> Result<(StatusCode, Json<MemberResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let response = chats
            .add_member(&mut conn, &actor, chat_id, body, &metrics)
            .await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

/// DELETE /group/:chat_id/members/:uid — Remove a member from the chat (caller must be admin).
#[utoipa::path(
    delete,
    path = "/{uid}",
    tag = "members",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("uid" = i32, Path, description = "User ID of the member"),
        RemoveMemberQuery,
    ),
    responses(
        (status = NO_CONTENT),
        (status = 400, description = "DM chats cannot be left"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn delete_remove_member(
    actor: Actor,
    Path(MemberPath {
        chat_id,
        uid: target_uid,
    }): Path<MemberPath>,
    Query(query): Query<RemoveMemberQuery>,
    State(chats): State<Arc<ChatsApi>>,
    State(metrics): State<Arc<Metrics>>,
    conn: DbConn,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .remove_member(&mut conn, &actor, chat_id, target_uid, query, &metrics)
            .await?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

/// PATCH /group/:chat_id/members/:uid — Update member role (admin only).
#[utoipa::path(
    patch,
    path = "/{uid}",
    tag = "members",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("uid" = i32, Path, description = "User ID of the member"),
    ),
    request_body = UpdateMemberBody,
    responses(
        (status = OK, body = MemberResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn patch_member(
    actor: Actor,
    State(metrics): State<Arc<Metrics>>,
    State(chats): State<Arc<ChatsApi>>,
    Path(MemberPath {
        chat_id,
        uid: target_uid,
    }): Path<MemberPath>,
    conn: DbConn,
    Json(body): Json<UpdateMemberBody>,
) -> Result<Json<MemberResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .update_member(&mut conn, &actor, chat_id, target_uid, body, &metrics)
            .await
            .map(Json)
    })
    .await
}

#[utoipa::path(
    put,
    path = "/{uid}/speaking-mode",
    tag = "members",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("uid" = i32, Path, description = "Member UID"),
    ),
    request_body = crate::features::chats::dto::speaking::UpdateSpeakingModeRequest,
    responses(
        (status = OK, body = crate::features::chats::dto::speaking::MemberSpeakingModeResponse),
        (status = FORBIDDEN, description = "Group admin required"),
        (status = BAD_REQUEST, description = "Target is an administrator, or chat is a DM"),
        (status = NOT_FOUND, description = "Target is not a member"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn put_member_speaking_mode(
    actor: Actor,
    State(metrics): State<Arc<Metrics>>,
    State(chats): State<Arc<ChatsApi>>,
    Path(MemberPath {
        chat_id,
        uid: target_uid,
    }): Path<MemberPath>,
    conn: DbConn,
    Json(body): Json<crate::features::chats::dto::speaking::UpdateSpeakingModeRequest>,
) -> Result<Json<crate::features::chats::dto::speaking::MemberSpeakingModeResponse>, AppError> {
    conn.run(move |mut conn| async move {
        chats
            .update_member_speaking_mode(&mut conn, &actor, chat_id, target_uid, body, &metrics)
            .await
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new()
        .routes(utoipa_axum::routes!(get_members, post_add_member))
        .routes(utoipa_axum::routes!(delete_remove_member, patch_member))
        .routes(utoipa_axum::routes!(put_member_speaking_mode))
}
