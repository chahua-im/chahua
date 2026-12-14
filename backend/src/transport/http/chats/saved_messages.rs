use crate::features::saved_messages::SavedMessages;
use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::Deserialize;
use std::sync::Arc;
use utoipa_axum::router::OpenApiRouter;

use crate::{
    errors::AppError,
    features::saved_messages::dto::{ListSavedMessagesQuery, ListSavedMessagesResponse},
    transport::http::{auth::CurrentUid, extractors::DbConn},
    AppState,
};

#[derive(Debug, Deserialize)]
struct ChatIdPath {
    chat_id: i64,
}

#[utoipa::path(
    get,
    path = "/",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ListSavedMessagesQuery,
    ),
    responses(
        (status = OK, body = ListSavedMessagesResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn list_chat_saved_messages(
    State(saved_messages): State<Arc<SavedMessages>>,
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    Query(query): Query<ListSavedMessagesQuery>,
) -> Result<Json<ListSavedMessagesResponse>, AppError> {
    conn.run(move |mut conn| async move {
        saved_messages
            .list_chat_saved_messages(uid, chat_id, query, &mut conn)
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(utoipa_axum::routes!(list_chat_saved_messages))
}
