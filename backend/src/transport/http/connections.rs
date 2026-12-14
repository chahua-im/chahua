//! HTTP endpoints for WebSocket tickets and the caller's active connections.

use std::sync::Arc;

use axum::{extract::State, Json};
use tracing::error;
use utoipa_axum::router::OpenApiRouter;

use crate::errors::AppError;
use crate::features::presence::dto::{OnlineClientConnectionResponse, TicketResponse};
use crate::features::presence::PresenceApi;
use crate::transport::http::auth::BearerSession;
use crate::AppState;

#[utoipa::path(
    get,
    path = "/ticket",
    tag = "websocket",
    responses(
        (status = OK, body = TicketResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_ws_ticket(
    BearerSession(session): BearerSession,
    State(presence): State<Arc<PresenceApi>>,
) -> Result<Json<TicketResponse>, AppError> {
    presence.get_ws_ticket(&session).map(Json)
}

/// Lists the caller's current, fresh WebSocket connections.
#[utoipa::path(
    get,
    path = "/clients",
    tag = "websocket",
    responses(
        (status = OK, body = Vec<OnlineClientConnectionResponse>),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_online_clients(
    BearerSession(session): BearerSession,
    State(presence): State<Arc<PresenceApi>>,
) -> Result<Json<Vec<OnlineClientConnectionResponse>>, AppError> {
    // Tracking checks out a connection only if the registry has live clients.
    tokio::task::spawn_blocking(move || presence.get_online_clients(&session))
        .await
        .map_err(|error| {
            error!(?error, "online client lookup worker failed");
            AppError::Internal("Failed to load client app versions")
        })?
        .map(Json)
}

pub fn router() -> OpenApiRouter<AppState> {
    crate::transport::ws::router()
        .routes(utoipa_axum::routes!(get_ws_ticket))
        .routes(utoipa_axum::routes!(get_online_clients))
}
