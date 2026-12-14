use axum::{extract::State, Json};
use std::sync::Arc;
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::{
    errors::AppError,
    features::inbox::{
        dto::{
            conversations::{
                AdvanceReadRequest, AdvanceReadResponse, UnreadSnapshotRequest,
                UnreadSnapshotResponse, UnreadStatesRequest, UnreadStatesResponse,
            },
            list_sync::EntriesResponse,
        },
        Inbox,
    },
    transport::http::{auth::CurrentUid, extractors::DbConn},
    AppState,
};

pub(super) fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(get_unread_snapshot))
        .routes(routes!(get_unread_states))
        .routes(routes!(get_entries))
        .routes(routes!(advance_read))
}

/// Load up to 100 chat and subscribed thread entries, including archived entries.
#[utoipa::path(
    post,
    path = "/entries",
    tag = "chats",
    request_body = UnreadStatesRequest,
    responses(
        (status = 200, body = EntriesResponse),
        (status = 400, description = "Invalid conversation selection"),
        (status = 401, description = "Authentication required"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_entries(
    CurrentUid(uid): CurrentUid,
    State(state): State<AppState>,
    Json(request): Json<UnreadStatesRequest>,
) -> Result<Json<EntriesResponse>, AppError> {
    // As in /difference, the list projection drives async message hydration
    // itself; DbConn::run would nest two futures executors on this worker.
    tokio::task::spawn_blocking(move || {
        let mut conn = state.db.get()?;
        state.inbox.entries(&mut conn, uid, request).map(Json)
    })
    .await
    .map_err(|error| {
        tracing::error!(?error, "chat entries task failed");
        AppError::Internal("Chat entries task failed")
    })?
}

/// Advance a chat or thread read cursor without counting remaining unread items.
#[utoipa::path(
    post,
    path = "/advance-read",
    tag = "chats",
    request_body = AdvanceReadRequest,
    responses(
        (status = 200, body = AdvanceReadResponse),
        (status = 400, description = "Invalid read target"),
        (status = 401, description = "Authentication required"),
        (status = 403, description = "Not a chat member"),
        (status = 404, description = "Read target not found"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn advance_read(
    CurrentUid(uid): CurrentUid,
    State(inbox): State<Arc<Inbox>>,
    conn: DbConn,
    Json(request): Json<AdvanceReadRequest>,
) -> Result<Json<AdvanceReadResponse>, AppError> {
    conn.run(move |mut conn| async move { inbox.advance_read(&mut conn, uid, request).map(Json) })
        .await
}

/// Page through the current user's unread contributions at a consistent revision.
#[utoipa::path(
    post,
    path = "/unread-snapshot",
    tag = "chats",
    request_body = UnreadSnapshotRequest,
    responses(
        (status = 200, body = UnreadSnapshotResponse),
        (status = 400, description = "Invalid snapshot request"),
        (status = 401, description = "Authentication required"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_unread_snapshot(
    CurrentUid(uid): CurrentUid,
    State(inbox): State<Arc<Inbox>>,
    conn: DbConn,
    Json(request): Json<UnreadSnapshotRequest>,
) -> Result<Json<UnreadSnapshotResponse>, AppError> {
    conn.run(
        move |mut conn| async move { inbox.unread_snapshot(&mut conn, uid, request).map(Json) },
    )
    .await
}

/// Retrieve unread state for a batch of explicitly selected conversations.
#[utoipa::path(
    post,
    path = "/unread-states",
    tag = "chats",
    request_body = UnreadStatesRequest,
    responses(
        (status = 200, body = UnreadStatesResponse),
        (status = 400, description = "Invalid unread states request"),
        (status = 401, description = "Authentication required"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_unread_states(
    CurrentUid(uid): CurrentUid,
    State(inbox): State<Arc<Inbox>>,
    conn: DbConn,
    Json(request): Json<UnreadStatesRequest>,
) -> Result<Json<UnreadStatesResponse>, AppError> {
    conn.run(move |mut conn| async move { inbox.unread_states(&mut conn, uid, request).map(Json) })
        .await
}
