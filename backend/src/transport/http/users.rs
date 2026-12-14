use std::sync::Arc;

use axum::{
    extract::{Query, State},
    Json,
};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::errors::AppError;
use crate::features::identity::dto::auth::AuthTokenResponse;
use crate::features::identity::dto::users::{
    ChatSettings, MeResponse, SearchUsersQuery, SearchUsersResponse, UpdateChatSettings,
    UpdateStickerPackOrderRequest,
};
use crate::features::identity::Identity;
use crate::transport::http::{
    auth::{BearerSession, CurrentUid},
    extractors::DbConn,
};

#[utoipa::path(
    put,
    path = "/me/stickerpack-order",
    tag = "users",
    request_body = UpdateStickerPackOrderRequest,
    responses(
        (status = 200, description = "Order updated successfully")
    ),
    security(("bearer_jwt" = []))
)]
async fn put_stickerpack_order(
    CurrentUid(uid): CurrentUid,
    State(identity): State<Arc<Identity>>,
    conn: DbConn,
    Json(req): Json<UpdateStickerPackOrderRequest>,
) -> Result<Json<()>, AppError> {
    conn.run(move |mut conn| async move {
        identity
            .update_sticker_pack_order(&mut conn, uid, req)
            .map(Json)
    })
    .await
}

/// GET /users/me — Get the current logged in user's information
#[utoipa::path(
    get,
    path = "/me",
    tag = "users",
    responses(
        (status = 200, description = "Current user info", body = MeResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn get_me(
    CurrentUid(uid): CurrentUid,
    State(identity): State<Arc<Identity>>,
    conn: DbConn,
) -> Result<Json<MeResponse>, AppError> {
    conn.run(move |mut conn| async move { identity.get_me(&mut conn, uid).map(Json) })
        .await
}

/// Patch account preferences: omitted fields retain their stored values.
/// The response and chatSettingsChanged event contain both absolute settings.
#[utoipa::path(
    put, path = "/me/chat-settings", tag = "users", request_body = UpdateChatSettings,
    responses((status = 200, description = "Saved account chat settings", body = ChatSettings)),
    security(("bearer_jwt" = []))
)]
async fn put_chat_settings(
    CurrentUid(uid): CurrentUid,
    State(identity): State<Arc<Identity>>,
    conn: DbConn,
    Json(settings): Json<UpdateChatSettings>,
) -> Result<Json<ChatSettings>, AppError> {
    conn.run(move |mut conn| async move {
        identity
            .update_chat_settings(&mut conn, uid, settings)
            .map(Json)
    })
    .await
}

/// GET /users/search — Search global users for targeted invites.
#[utoipa::path(
    get,
    path = "/search",
    tag = "users",
    params(SearchUsersQuery),
    responses(
        (status = 200, description = "User search results", body = SearchUsersResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn get_user_search(
    CurrentUid(uid): CurrentUid,
    State(identity): State<Arc<Identity>>,
    conn: DbConn,
    Query(query): Query<SearchUsersQuery>,
) -> Result<Json<SearchUsersResponse>, AppError> {
    conn.run(move |mut conn| async move { identity.search_users(&mut conn, uid, query).map(Json) })
        .await
}

#[utoipa::path(
    get,
    path = "/auth-token",
    tag = "users",
    responses(
        (status = 200, description = "Auth token", body = AuthTokenResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn get_auth_token(
    State(identity): State<Arc<Identity>>,
    BearerSession(session): BearerSession,
) -> Result<Json<AuthTokenResponse>, AppError> {
    identity.legacy_auth_token(&session).map(Json)
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new()
        .merge(super::notification_preferences::router())
        .routes(routes!(get_me))
        .routes(routes!(put_chat_settings))
        .routes(routes!(get_user_search))
        .routes(routes!(get_auth_token))
        .routes(routes!(put_stickerpack_order))
}
