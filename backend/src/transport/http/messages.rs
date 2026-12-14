use crate::{features::messages::MessagesApi, metrics::Metrics};
use axum::{
    extract::{Query, State},
    Json,
};
use std::sync::Arc;
use utoipa_axum::router::OpenApiRouter;

use crate::{
    errors::AppError,
    features::{
        authorization::Actor,
        messages::dto::{FilteredSearchMessagesQuery, SearchMessagesResponse},
    },
    transport::http::extractors::DbConn,
    AppState,
};

/// GET /messages/search — Search messages across the requester's chats with combinable filters.
#[utoipa::path(
    get,
    path = "/search",
    operation_id = "search_filtered_messages",
    tag = "chats",
    params(FilteredSearchMessagesQuery),
    responses(
        (status = 200, body = SearchMessagesResponse),
        (status = 400, description = "Invalid search filters or query"),
        (status = 403, description = "Not a member of the chat"),
        (status = 404, description = "Thread root message not found"),
        (status = 503, description = "Message search unavailable"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn search_messages(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    State(metrics): State<Arc<Metrics>>,
    conn: DbConn,
    Query(params): Query<FilteredSearchMessagesQuery>,
) -> Result<Json<SearchMessagesResponse>, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .search_messages(&actor, params, &mut conn, &metrics)
            .await
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(utoipa_axum::routes!(search_messages))
}

#[cfg(test)]
mod tests;
