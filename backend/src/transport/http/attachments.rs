use std::sync::Arc;

use axum::{
    extract::{Json, Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Redirect},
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

#[derive(serde::Deserialize)]
struct DownloadQuery {
    url: String,
}

#[utoipa::path(
    get,
    path = "/{attachment_id}/download",
    tag = "attachments",
    params(
        ("attachment_id" = String, Path, description = "Attachment ID"),
        ("url" = String, Query, description = "Exact public URL from the attachment")
    ),
    responses(
        (status = 307, description = "Temporary storage URL for a download with the original filename"),
        (status = 404, description = "Unknown, mismatched or unavailable attachment")
    )
)]
async fn download_attachment(
    State(attachments): State<Arc<AttachmentsApi>>,
    Path(id): Path<i64>,
    Query(query): Query<DownloadQuery>,
    conn: DbConn,
) -> Result<impl IntoResponse, AppError> {
    let url =
        conn.run(move |mut conn| async move {
            attachments.download_url(&mut conn, id, &query.url).await
        })
        .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Redirect::temporary(&url),
    ))
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new()
        .routes(routes!(post_upload_url, get_config))
        .routes(routes!(download_attachment))
}
