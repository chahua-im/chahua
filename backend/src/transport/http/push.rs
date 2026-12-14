use std::sync::Arc;

use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::errors::AppError;
use crate::features::notifications::dto::push::{
    SubscribeBody, SubscriptionStatusQuery, SubscriptionStatusResponse, UnsubscribeBody,
    VapidPublicKeyResponse,
};
use crate::features::notifications::Notifications;
use crate::transport::http::{
    auth::{ClientId, CurrentUid},
    extractors::DbConn,
};
use crate::AppState;

#[utoipa::path(
    get,
    path = "/vapid-public-key",
    tag = "push",
    responses(
        (status = 200, description = "VAPID public key", body = VapidPublicKeyResponse)
    )
)]
async fn get_vapid_public_key(
    State(notifications): State<Arc<Notifications>>,
) -> Json<VapidPublicKeyResponse> {
    Json(notifications.vapid_public_key())
}

#[utoipa::path(
    post,
    path = "/subscribe",
    tag = "push",
    request_body = SubscribeBody,
    responses(
        (status = 201, description = "Subscribed")
    ),
    security(("bearer_jwt" = []))
)]
async fn post_subscribe(
    CurrentUid(uid): CurrentUid,
    ClientId(client_id): ClientId,
    State(notifications): State<Arc<Notifications>>,
    conn: DbConn,
    Json(body): Json<SubscribeBody>,
) -> Result<impl IntoResponse, AppError> {
    conn.run(move |mut conn| async move {
        notifications
            .subscribe(&mut conn, uid, client_id, body)
            .await?;
        Ok(StatusCode::CREATED)
    })
    .await
}

#[utoipa::path(
    post,
    path = "/unsubscribe",
    tag = "push",
    request_body = UnsubscribeBody,
    responses(
        (status = 200, description = "Unsubscribed")
    ),
    security(("bearer_jwt" = []))
)]
async fn post_unsubscribe(
    CurrentUid(uid): CurrentUid,
    ClientId(client_id): ClientId,
    State(notifications): State<Arc<Notifications>>,
    conn: DbConn,
    Json(body): Json<UnsubscribeBody>,
) -> Result<impl IntoResponse, AppError> {
    conn.run(move |mut conn| async move {
        notifications.unsubscribe(&mut conn, uid, &client_id, body)?;
        Ok(StatusCode::OK)
    })
    .await
}

#[utoipa::path(
    get,
    path = "/subscription-status",
    tag = "push",
    params(SubscriptionStatusQuery),
    responses(
        (status = 200, description = "Subscription status", body = SubscriptionStatusResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn get_subscription_status(
    CurrentUid(uid): CurrentUid,
    ClientId(client_id): ClientId,
    State(notifications): State<Arc<Notifications>>,
    conn: DbConn,
    Query(query): Query<SubscriptionStatusQuery>,
) -> Result<Json<SubscriptionStatusResponse>, AppError> {
    conn.run(move |mut conn| async move {
        notifications
            .subscription_status(&mut conn, uid, &client_id, query)
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(get_vapid_public_key))
        .routes(routes!(get_subscription_status))
        .routes(routes!(post_subscribe))
        .routes(routes!(post_unsubscribe))
}
