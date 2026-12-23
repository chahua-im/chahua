use crate::{features::messages::MessagesApi, metrics::Metrics};
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use std::sync::Arc;
use utoipa_axum::router::OpenApiRouter;

use crate::{
    errors::AppError,
    features::{
        authorization::Actor,
        identity::authentication::Principal,
        messages::dto::{
            BulkDeleteMessagesBody, BulkDeletedPayload, CreateMessageBody, ForwardMessageBody,
            ForwardMessagesBody, ForwardedMessagesResponse, ListMessagesQuery,
            ListMessagesResponse, MessageIdConflictResponse, MessageResponse, SearchMessagesQuery,
            SearchMessagesResponse, UpdateMessageBody,
        },
    },
    transport::http::extractors::DbConn,
};

use super::ChatIdPath;

#[derive(serde::Deserialize)]
pub struct ThreadIdPath {
    chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    thread_id: i64,
}

#[derive(serde::Deserialize)]
pub struct MessageIdPath {
    chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    message_id: i64,
}

#[derive(serde::Deserialize)]
pub struct ForwardedBundleMessagesPath {
    chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    message_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    bundle_id: i64,
}

/// GET /chats/:chat_id/messages — List messages in a chat (cursor-based).
#[utoipa::path(
    get,
    path = "/",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ListMessagesQuery,
    ),
    responses(
        (status = 200, description = "List of messages", body = ListMessagesResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_messages(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    conn: DbConn,
    Query(q): Query<ListMessagesQuery>,
) -> Result<Json<ListMessagesResponse>, AppError> {
    conn.run(
        move |mut conn| async move { messages.list(&actor, chat_id, q, &mut conn).await.map(Json) },
    )
    .await
}

/// GET /chats/:chat_id/messages/search — Search visible messages in a chat.
#[utoipa::path(
    get,
    path = "/search",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        SearchMessagesQuery,
    ),
    responses(
        (status = 200, description = "Search results", body = SearchMessagesResponse),
        (status = 400, description = "Invalid search query"),
        (status = 503, description = "Message search unavailable"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn search_messages(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    State(metrics): State<Arc<Metrics>>,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    conn: DbConn,
    Query(params): Query<SearchMessagesQuery>,
) -> Result<Json<SearchMessagesResponse>, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .search_messages(&actor, params.into_filtered(chat_id), &mut conn, &metrics)
            .await
            .map(Json)
    })
    .await
}

/// GET /chats/:chat_id/messages/:message_id — Get a single message.
#[utoipa::path(
    get,
    path = "/{message_id}",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("message_id" = String, Path, description = "Message ID"),
    ),
    responses(
        (status = 200, description = "Single message", body = MessageResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_message(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    Path(MessageIdPath {
        chat_id,
        message_id,
    }): Path<MessageIdPath>,
    conn: DbConn,
) -> Result<Json<MessageResponse>, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .get(&actor, chat_id, message_id, &mut conn)
            .await
            .map(Json)
    })
    .await
}

/// POST /chats/:chat_id/messages — Send a message.
#[utoipa::path(
    post,
    path = "/",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("X-On-Behalf-Of" = Option<i32>, Header, description = "Acting user UID; required with a service token, forbidden with user auth"),
    ),
    request_body = CreateMessageBody,
    responses(
        (status = 400, description = "Invalid request. Text over 65,536 UTF-8 bytes returns JSON with reason=messageTooLarge and maxBytes=65536 (RPC 1000, same fields in error.data)."),
        (status = 201, description = "Message created", body = MessageResponse),
        (status = 409, description = "Client ID conflict; a server copy is returned only when visible", body = MessageIdConflictResponse),
    ),
    security(("bearer_jwt" = []), ("service_token_bearer" = [])),
)]
async fn post_message(
    principal: Principal,
    State(messages): State<Arc<MessagesApi>>,
    State(metrics): State<Arc<Metrics>>,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    conn: DbConn,
    Json(body): Json<CreateMessageBody>,
) -> Result<impl IntoResponse, AppError> {
    conn.run(move |mut conn| async move {
        let response = messages
            .send(principal, chat_id, body, true, &mut conn, &metrics)
            .await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

/// POST /chats/:chat_id/messages/forward — Merge 2–100 distinct messages into a chat or thread.
#[utoipa::path(
    post,
    path = "/forward",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Destination Chat ID"),
    ),
    request_body = ForwardMessagesBody,
    responses(
        (status = 400, description = "Invalid request. Text over 65,536 UTF-8 bytes returns JSON with reason=messageTooLarge and maxBytes=65536 (RPC 1000, same fields in error.data)."),
        (status = CREATED, body = MessageResponse),
        (status = 409, description = "Client ID conflict; a server copy is returned only when visible", body = MessageIdConflictResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn forward_messages(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    State(metrics): State<Arc<Metrics>>,
    Path(ChatIdPath {
        chat_id: dest_chat_id,
    }): Path<ChatIdPath>,
    conn: DbConn,
    Json(body): Json<ForwardMessagesBody>,
) -> Result<impl IntoResponse, AppError> {
    conn.run(move |mut conn| async move {
        let response = messages
            .forward(&actor, dest_chat_id, body, &mut conn, &metrics)
            .await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

/// Single forwards retain the original message type, with flattened attribution.
#[utoipa::path(
    post,
    path = "/{message_id}/forward",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Destination Chat ID"),
        ("message_id" = String, Path, description = "Source Message ID"),
    ),
    request_body = ForwardMessageBody,
    responses(
        (status = 400, description = "Invalid request. Text over 65,536 UTF-8 bytes returns JSON with reason=messageTooLarge and maxBytes=65536 (RPC 1000, same fields in error.data)."),
        (status = CREATED, body = MessageResponse),
        (status = 409, description = "Client ID conflict; a server copy is returned only when visible", body = MessageIdConflictResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn forward_message(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    State(metrics): State<Arc<Metrics>>,
    Path(MessageIdPath {
        chat_id,
        message_id,
    }): Path<MessageIdPath>,
    conn: DbConn,
    Json(body): Json<ForwardMessageBody>,
) -> Result<impl IntoResponse, AppError> {
    conn.run(move |mut conn| async move {
        let response = messages
            .forward_one(&actor, chat_id, message_id, body, &mut conn, &metrics)
            .await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

/// GET /chats/:chat_id/messages/:message_id/forwarded-messages — List forwarded message details.
#[utoipa::path(
    get,
    path = "/{message_id}/forwarded-messages",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("message_id" = String, Path, description = "Forwarded message ID"),
    ),
    responses(
        (status = 200, description = "Forwarded message details", body = ForwardedMessagesResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_forwarded_messages(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    Path(MessageIdPath {
        chat_id,
        message_id,
    }): Path<MessageIdPath>,
    conn: DbConn,
) -> Result<Json<ForwardedMessagesResponse>, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .list_forwarded_messages(&actor, chat_id, message_id, &mut conn)
            .map(Json)
    })
    .await
}

/// GET /chats/:chat_id/messages/:message_id/forwarded-bundles/:bundle_id/messages — List forwarded message details by reachable bundle.
#[utoipa::path(
    get,
    path = "/{message_id}/forwarded-bundles/{bundle_id}/messages",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("message_id" = String, Path, description = "Root forwarded message ID"),
        ("bundle_id" = String, Path, description = "Reachable forwarded bundle ID"),
    ),
    responses(
        (status = 200, description = "Forwarded message details", body = ForwardedMessagesResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_forwarded_bundle_messages(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    Path(ForwardedBundleMessagesPath {
        chat_id,
        message_id,
        bundle_id,
    }): Path<ForwardedBundleMessagesPath>,
    conn: DbConn,
) -> Result<Json<ForwardedMessagesResponse>, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .list_forwarded_bundle_messages(&actor, chat_id, message_id, bundle_id, &mut conn)
            .map(Json)
    })
    .await
}

/// POST /chats/:chat_id/threads/:thread_id/messages — Send a message in a thread.
#[utoipa::path(
    post,
    path = "/threads/{thread_id}/messages",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("thread_id" = String, Path, description = "Thread root message ID"),
    ),
    request_body = CreateMessageBody,
    responses(
        (status = 400, description = "Invalid request. Text over 65,536 UTF-8 bytes returns JSON with reason=messageTooLarge and maxBytes=65536 (RPC 1000, same fields in error.data)."),
        (status = 201, description = "Thread message created", body = MessageResponse),
        (status = 409, description = "Client ID conflict; a server copy is returned only when visible", body = MessageIdConflictResponse),
    ),
    security(("bearer_jwt" = [])),
)]
pub(super) async fn post_thread_message(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    State(metrics): State<Arc<Metrics>>,
    Path(ThreadIdPath { chat_id, thread_id }): Path<ThreadIdPath>,
    conn: DbConn,
    Json(body): Json<CreateMessageBody>,
) -> Result<impl IntoResponse, AppError> {
    conn.run(move |mut conn| async move {
        let response = messages
            .send_in_thread(&actor, chat_id, thread_id, body, true, &mut conn, &metrics)
            .await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

/// PATCH /chats/:chat_id/messages/:message_id — Edit a message.
#[utoipa::path(
    patch,
    path = "/{message_id}",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("message_id" = String, Path, description = "Message ID"),
    ),
    request_body = UpdateMessageBody,
    responses(
        (status = 400, description = "Invalid request. Text over 65,536 UTF-8 bytes returns JSON with reason=messageTooLarge and maxBytes=65536 (RPC 1000, same fields in error.data)."),
        (status = 200, description = "Updated message", body = MessageResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn patch_message(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    Path(MessageIdPath {
        chat_id,
        message_id,
    }): Path<MessageIdPath>,
    conn: DbConn,
    Json(body): Json<UpdateMessageBody>,
) -> Result<Json<MessageResponse>, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .edit(&actor, chat_id, message_id, body, &mut conn)
            .await
            .map(Json)
    })
    .await
}

/// DELETE /chats/:chat_id/messages/:message_id — Delete a message (soft delete).
#[utoipa::path(
    delete,
    path = "/{message_id}",
    tag = "chats",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("message_id" = String, Path, description = "Message ID"),
    ),
    responses(
        (status = 204, description = "Message deleted"),
        (status = 400, description = "System or unpublished message cannot be deleted"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn delete_message(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    Path(MessageIdPath {
        chat_id,
        message_id,
    }): Path<MessageIdPath>,
    conn: DbConn,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .delete(&actor, chat_id, message_id, &mut conn)
            .await?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

/// Delete a selection atomically. Already deleted messages are accepted on retry.
#[utoipa::path(
    post,
    path = "/bulk-delete",
    tag = "chats",
    params(("chat_id" = String, Path, description = "Chat ID")),
    request_body = BulkDeleteMessagesBody,
    responses(
        (status = 200, description = "Selection deleted and metadata reconciled", body = BulkDeletedPayload),
        (status = 400, description = "Invalid selection size, system message or unpublished message"),
        (status = 403, description = "Chat is not writable or a message cannot be deleted by this user"),
        (status = 404, description = "A selected message does not belong to this chat"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn bulk_delete_messages(
    actor: Actor,
    State(messages): State<Arc<MessagesApi>>,
    Path(ChatIdPath { chat_id }): Path<ChatIdPath>,
    conn: DbConn,
    Json(body): Json<BulkDeleteMessagesBody>,
) -> Result<Json<BulkDeletedPayload>, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .delete_many(&actor, chat_id, body, &mut conn)
            .await
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new()
        .routes(utoipa_axum::routes!(get_messages, post_message))
        .routes(utoipa_axum::routes!(forward_messages))
        .routes(utoipa_axum::routes!(bulk_delete_messages))
        .routes(utoipa_axum::routes!(forward_message))
        .routes(utoipa_axum::routes!(get_forwarded_messages))
        .routes(utoipa_axum::routes!(get_forwarded_bundle_messages))
        .routes(utoipa_axum::routes!(search_messages))
        .routes(utoipa_axum::routes!(
            get_message,
            patch_message,
            delete_message
        ))
}

#[cfg(test)]
mod tests;
