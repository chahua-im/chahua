use axum::{
    extract::{Query, State},
    Json,
};
use utoipa_axum::router::OpenApiRouter;

use crate::dto::groups::{NotificationExceptionsCleared, NotificationExceptionsResponse};
use crate::dto::notification_preferences::{ClearExceptionsQuery, ExceptionsQuery};
use crate::dto::users::{NotificationSettingsResponse, UpdateNotificationSettingsRequest};
use crate::errors::AppError;
use crate::features::social::notifications::service as notification_preferences;
use crate::transport::http::bearer::CurrentUid;
use crate::transport::http::extractors::DbConn;
use crate::AppState;

#[utoipa::path(get, path = "/me/notification-settings", tag = "users",
    responses((status = OK, body = NotificationSettingsResponse)), security(("bearer_jwt" = [])))]
async fn get_settings(
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
) -> Result<Json<NotificationSettingsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        notification_preferences::get_settings(uid, &mut conn).map(Json)
    })
    .await
}

#[utoipa::path(patch, path = "/me/notification-settings", tag = "users", request_body = UpdateNotificationSettingsRequest,
    responses((status = OK, body = NotificationSettingsResponse)), security(("bearer_jwt" = [])))]
async fn patch_settings(
    CurrentUid(uid): CurrentUid,
    State(state): State<AppState>,
    conn: DbConn,
    Json(body): Json<UpdateNotificationSettingsRequest>,
) -> Result<Json<NotificationSettingsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        notification_preferences::patch_settings(uid, body, &mut conn, &state.ws_registry).map(Json)
    })
    .await
}

#[utoipa::path(get, path = "/me/notification-exceptions", tag = "users", params(ExceptionsQuery),
    responses((status = OK, body = NotificationExceptionsResponse)), security(("bearer_jwt" = [])))]
async fn get_exceptions(
    CurrentUid(uid): CurrentUid,
    State(state): State<AppState>,
    conn: DbConn,
    Query(query): Query<ExceptionsQuery>,
) -> Result<Json<NotificationExceptionsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        notification_preferences::get_exceptions(
            uid,
            query,
            &mut conn,
            &state.avatars,
            &state.media,
        )
        .map(Json)
    })
    .await
}

#[utoipa::path(delete, path = "/me/notification-exceptions", tag = "users", params(ClearExceptionsQuery),
    responses((status = OK, body = NotificationExceptionsCleared)), security(("bearer_jwt" = [])))]
async fn clear_exceptions(
    CurrentUid(uid): CurrentUid,
    State(state): State<AppState>,
    conn: DbConn,
    Query(query): Query<ClearExceptionsQuery>,
) -> Result<Json<NotificationExceptionsCleared>, AppError> {
    conn.run(move |mut conn| async move {
        notification_preferences::clear_exceptions(uid, query, &mut conn, &state.ws_registry)
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(utoipa_axum::routes!(get_settings, patch_settings))
        .routes(utoipa_axum::routes!(get_exceptions, clear_exceptions))
}
