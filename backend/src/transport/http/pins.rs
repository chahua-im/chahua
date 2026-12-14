use crate::features::messages::Messages;
use crate::metrics::Metrics;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use std::sync::Arc;
use utoipa_axum::router::OpenApiRouter;

use crate::errors::AppError;
use crate::features::messages::dto::pins::{CreatePinBody, ListPinsResponse, PinResponse};
use crate::transport::http::{auth::CurrentUid, extractors::DbConn};
use crate::AppState;

#[derive(Deserialize)]
struct ChatIdPath {
    chat_id: i64,
}

#[derive(Deserialize)]
struct PinIdPath {
    chat_id: i64,
    pin_id: i64,
}

#[derive(Deserialize)]
struct ThreadPinsPath {
    chat_id: i64,
    thread_root_id: i64,
}

#[derive(Deserialize)]
struct ThreadPinIdPath {
    chat_id: i64,
    thread_root_id: i64,
    pin_id: i64,
}

#[utoipa::path(
    get,
    path = "/",
    tag = "pins",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
    ),
    responses(
        (status = OK, body = ListPinsResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn list_pins(
    State(messages): State<Arc<Messages>>,
    Path(path): Path<ChatIdPath>,
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
) -> Result<Json<ListPinsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        let response = messages.list_pins(uid, path.chat_id, &mut conn).await?;
        Ok(Json(response))
    })
    .await
}

#[utoipa::path(
    post,
    path = "/",
    tag = "pins",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
    ),
    request_body = CreatePinBody,
    responses(
        (status = CREATED, body = PinResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn create_pin(
    State(metrics): State<Arc<Metrics>>,
    State(messages): State<Arc<Messages>>,
    Path(path): Path<ChatIdPath>,
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
    Json(body): Json<CreatePinBody>,
) -> Result<(StatusCode, Json<PinResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let pin_response = messages
            .create_pin(uid, path.chat_id, body, &mut conn, &metrics)
            .await?;
        Ok((StatusCode::CREATED, Json(pin_response)))
    })
    .await
}

#[utoipa::path(
    delete,
    path = "/{pin_id}",
    tag = "pins",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("pin_id" = String, Path, description = "Pin ID"),
    ),
    responses(
        (status = NO_CONTENT),
    ),
    security(("bearer_jwt" = [])),
)]
async fn delete_pin(
    State(metrics): State<Arc<Metrics>>,
    State(messages): State<Arc<Messages>>,
    Path(path): Path<PinIdPath>,
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .delete_pin(uid, path.chat_id, path.pin_id, &mut conn, &metrics)
            .await?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[utoipa::path(
    get,
    path = "/",
    tag = "pins",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("thread_root_id" = String, Path, description = "Thread root message ID"),
    ),
    responses(
        (status = OK, body = ListPinsResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn list_thread_pins(
    State(messages): State<Arc<Messages>>,
    Path(path): Path<ThreadPinsPath>,
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
) -> Result<Json<ListPinsResponse>, AppError> {
    conn.run(move |mut conn| async move {
        let response = messages
            .list_thread_pins(uid, path.chat_id, path.thread_root_id, &mut conn)
            .await?;
        Ok(Json(response))
    })
    .await
}

#[utoipa::path(
    post,
    path = "/",
    tag = "pins",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("thread_root_id" = String, Path, description = "Thread root message ID"),
    ),
    request_body = CreatePinBody,
    responses(
        (status = CREATED, body = PinResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn create_thread_pin(
    State(metrics): State<Arc<Metrics>>,
    State(messages): State<Arc<Messages>>,
    Path(path): Path<ThreadPinsPath>,
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
    Json(body): Json<CreatePinBody>,
) -> Result<(StatusCode, Json<PinResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let pin_response = messages
            .create_thread_pin(
                uid,
                path.chat_id,
                path.thread_root_id,
                body,
                &mut conn,
                &metrics,
            )
            .await?;
        Ok((StatusCode::CREATED, Json(pin_response)))
    })
    .await
}

#[utoipa::path(
    delete,
    path = "/{pin_id}",
    tag = "pins",
    params(
        ("chat_id" = String, Path, description = "Chat ID"),
        ("thread_root_id" = String, Path, description = "Thread root message ID"),
        ("pin_id" = String, Path, description = "Pin ID"),
    ),
    responses(
        (status = NO_CONTENT),
    ),
    security(("bearer_jwt" = [])),
)]
async fn delete_thread_pin(
    State(metrics): State<Arc<Metrics>>,
    State(messages): State<Arc<Messages>>,
    Path(path): Path<ThreadPinIdPath>,
    CurrentUid(uid): CurrentUid,
    conn: DbConn,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        messages
            .delete_thread_pin(
                uid,
                path.chat_id,
                path.thread_root_id,
                path.pin_id,
                &mut conn,
                &metrics,
            )
            .await?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(utoipa_axum::routes!(list_pins, create_pin))
        .routes(utoipa_axum::routes!(delete_pin))
}

pub fn thread_router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(utoipa_axum::routes!(list_thread_pins, create_thread_pin))
        .routes(utoipa_axum::routes!(delete_thread_pin))
}
