use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use utoipa_axum::router::OpenApiRouter;

use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::media::attachments::{
    dto::{ChatAttachmentKindFilter, ListChatAttachmentsQuery, ListChatAttachmentsResponse},
    AttachmentsApi,
};
use crate::transport::http::extractors::DbConn;

use super::ChatIdPath;

/// GET /chats/:chat_id/attachments — List chat attachments by media kind.
#[utoipa::path(
    get,
    path = "/",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("kind" = ChatAttachmentKindFilter, Query, description = "Required attachment kind filter: image, video, other, or all"),
        ("includeSender" = Option<bool>, Query, description = "Include sender profiles (default true)"),
        ("threadId" = Option<String>, Query, description = "Restrict to this thread root message and its replies. Omit for the entire chat."),
        ("limit" = Option<i64>, Query, description = "Target minimum number of attachments to return. The response can exceed this value so attachments from one message are not split across pages."),
        ("before" = Option<String>, Query, description = "Fetch older attachments before this message ID cursor. Use olderCursor from the previous response."),
        ("after" = Option<String>, Query, description = "Fetch newer attachments after this message ID cursor. Use newerCursor from the previous response."),
    ),
    responses(
        (status = 200, description = "List of chat attachments. olderCursor fetches older pages via before; newerCursor fetches newer pages via after. A null cursor means no more currently known results in that direction.", body = ListChatAttachmentsResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_chat_attachments(
    actor: Actor,
    State(attachments): State<Arc<AttachmentsApi>>,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    conn: DbConn,
    Query(query): Query<ListChatAttachmentsQuery>,
) -> Result<Json<ListChatAttachmentsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        attachments
            .list_for_chat(&mut conn, &actor, chat_id, query)
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new().routes(utoipa_axum::routes!(get_chat_attachments))
}
