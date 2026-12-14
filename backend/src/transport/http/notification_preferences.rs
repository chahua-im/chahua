use std::sync::Arc;

use axum::{
    extract::{Query, State},
    Json,
};
use utoipa_axum::router::OpenApiRouter;

use crate::errors::AppError;
use crate::features::chats::dto::groups::{
    NotificationExceptionsCleared, NotificationExceptionsResponse,
};
use crate::features::identity::dto::users::{
    NotificationSettingsResponse, UpdateNotificationSettingsRequest,
};
use crate::features::notifications::dto::notification_preferences::{
    ClearExceptionsQuery, ExceptionsQuery,
};
use crate::features::notifications::Notifications;
use crate::transport::http::{auth::CurrentUid, extractors::DbConn};
use crate::AppState;

#[utoipa::path(get, path = "/me/notification-settings", tag = "users",
    responses((status = OK, body = NotificationSettingsResponse)), security(("bearer_jwt" = [])))]
async fn get_settings(
    CurrentUid(uid): CurrentUid,
    State(notifications): State<Arc<Notifications>>,
    conn: DbConn,
) -> Result<Json<NotificationSettingsResponse>, AppError> {
    conn.run(move |mut conn| async move { notifications.get_settings(&mut conn, uid).map(Json) })
        .await
}

#[utoipa::path(patch, path = "/me/notification-settings", tag = "users", request_body = UpdateNotificationSettingsRequest,
    responses((status = OK, body = NotificationSettingsResponse)), security(("bearer_jwt" = [])))]
async fn patch_settings(
    CurrentUid(uid): CurrentUid,
    State(notifications): State<Arc<Notifications>>,
    conn: DbConn,
    Json(body): Json<UpdateNotificationSettingsRequest>,
) -> Result<Json<NotificationSettingsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        notifications
            .update_settings(&mut conn, uid, body)
            .map(Json)
    })
    .await
}

#[utoipa::path(get, path = "/me/notification-exceptions", tag = "users", params(ExceptionsQuery),
    responses((status = OK, body = NotificationExceptionsResponse)), security(("bearer_jwt" = [])))]
async fn get_exceptions(
    CurrentUid(uid): CurrentUid,
    State(notifications): State<Arc<Notifications>>,
    conn: DbConn,
    Query(query): Query<ExceptionsQuery>,
) -> Result<Json<NotificationExceptionsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        notifications
            .list_exceptions(&mut conn, uid, query)
            .map(Json)
    })
    .await
}

#[utoipa::path(delete, path = "/me/notification-exceptions", tag = "users", params(ClearExceptionsQuery),
    responses((status = OK, body = NotificationExceptionsCleared)), security(("bearer_jwt" = [])))]
async fn clear_exceptions(
    CurrentUid(uid): CurrentUid,
    State(notifications): State<Arc<Notifications>>,
    conn: DbConn,
    Query(query): Query<ClearExceptionsQuery>,
) -> Result<Json<NotificationExceptionsCleared>, AppError> {
    conn.run(move |mut conn| async move {
        notifications
            .clear_exceptions(&mut conn, uid, query)
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(utoipa_axum::routes!(get_settings, patch_settings))
        .routes(utoipa_axum::routes!(get_exceptions, clear_exceptions))
}
