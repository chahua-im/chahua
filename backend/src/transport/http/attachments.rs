use std::sync::Arc;

use axum::{
    extract::{Json, State},
    http::StatusCode,
    response::IntoResponse,
};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::media::attachments::{
    dto::{AttachmentConfigResponse, UploadUrlRequest, UploadUrlResponse},
    AttachmentsApi,
};
use crate::transport::http::extractors::DbConn;

#[utoipa::path(
    post,
    path = "/upload-url",
    tag = "attachments",
    request_body = UploadUrlRequest,
    responses(
        (status = 201, description = "Upload URL created", body = UploadUrlResponse),
        (status = 400, description = "Invalid attachment metadata"),
        (status = 413, description = "Attachment exceeds maximum file size")
    ),
    security(("bearer_jwt" = []))
)]
async fn post_upload_url(
    actor: Actor,
    State(attachments): State<Arc<AttachmentsApi>>,
    conn: DbConn,
    Json(payload): Json<UploadUrlRequest>,
) -> Result<impl IntoResponse, AppError> {
    conn.run(move |mut conn| async move {
        let response = attachments
            .create_upload_url(&mut conn, &actor, payload)
            .await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

#[utoipa::path(
    get,
    path = "/config",
    tag = "attachments",
    responses((status = 200, body = AttachmentConfigResponse)),
    security(("bearer_jwt" = []))
)]
async fn get_config(
    actor: Actor,
    State(attachments): State<Arc<AttachmentsApi>>,
) -> Json<AttachmentConfigResponse> {
    Json(attachments.config(&actor))
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new().routes(routes!(post_upload_url, get_config))
}
