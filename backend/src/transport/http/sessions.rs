use std::sync::Arc;

use axum::{
    extract::{Json, State},
    http::HeaderMap,
};
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::errors::AppError;
use crate::features::identity::dto::auth::{AuthTokenResponse, DevSessionRequest};
use crate::features::identity::IdentityApi;
use crate::transport::http::auth::{BearerSession, X_CLIENT_ID};
use crate::AppState;

#[utoipa::path(
    post,
    path = "/refresh",
    tag = "auth",
    responses(
        (status = 200, description = "Refreshed v2 session token", body = AuthTokenResponse),
        (status = 401, description = "Missing or invalid bearer token")
    ),
    security(("bearer_jwt" = []))
)]
async fn post_refresh(
    BearerSession(session): BearerSession,
    State(identity): State<Arc<IdentityApi>>,
) -> Result<Json<AuthTokenResponse>, AppError> {
    identity.refresh(&session).map(Json)
}

#[utoipa::path(
    post,
    path = "/dev-session",
    tag = "auth",
    request_body = DevSessionRequest,
    responses(
        (status = 200, description = "Development v2 session token", body = AuthTokenResponse),
        (status = 400, description = "Invalid UID or missing client ID"),
        (status = 404, description = "Not found")
    )
)]
async fn post_dev_session(
    State(identity): State<Arc<IdentityApi>>,
    headers: HeaderMap,
    Json(request): Json<DevSessionRequest>,
) -> Result<Json<AuthTokenResponse>, AppError> {
    let client_id = headers
        .get(X_CLIENT_ID)
        .map(|value| value.to_str().unwrap_or("").to_owned());
    tokio::task::spawn_blocking(move || {
        let issued = identity.create_dev_session(request, client_id)?;
        Ok(Json(issued.response))
    })
    .await
    .map_err(|error| {
        tracing::error!(?error, "development-session worker failed");
        AppError::Internal("Authentication worker failed")
    })?
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(post_refresh))
        .routes(routes!(post_dev_session))
}

#[cfg(test)]
mod tests;
