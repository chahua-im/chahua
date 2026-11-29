use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::Deserialize;
use utoipa_axum::router::OpenApiRouter;

use crate::dto::saved_messages::{ListSavedMessagesQuery, ListSavedMessagesResponse};
use crate::errors::AppError;
use crate::transport::http::bearer::CurrentUid;
use crate::transport::http::extractors::DbConn;
use crate::AppState;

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
    State(state): State<AppState>,
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    Query(query): Query<ListSavedMessagesQuery>,
) -> Result<Json<ListSavedMessagesResponse>, AppError> {
    conn.run(move |mut conn| async move {
        crate::features::saved_messages::chat::list_chat_saved_messages(
            uid,
            chat_id,
            query,
            &mut conn,
            &state.media,
        )
        .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(utoipa_axum::routes!(list_chat_saved_messages))
}
