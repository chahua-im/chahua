use std::sync::Arc;

use axum::{
    extract::{Json, Path, State},
    http::StatusCode,
};
use serde::Deserialize;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::errors::AppError;
use crate::features::identity::authentication::Principal;
use crate::features::social::dto::blocks::{BlockRequestBody, ListBlocksResponse};
use crate::features::social::SocialApi;
use crate::transport::http::extractors::DbConn;
use crate::AppState;

#[derive(Deserialize)]
struct BlockPath {
    uid: i32,
}

#[utoipa::path(
    get,
    path = "/",
    tag = "blocks",
    responses((status = 200, description = "Users blocked by the current user", body = ListBlocksResponse)),
    security(("bearer_jwt" = []), ("service_token_bearer" = [])),
    params(("X-On-Behalf-Of" = Option<i32>, Header, description = "Acting user UID; required with a service token, forbidden with user auth"))
)]
async fn get_blocks(
    principal: Principal,
    State(social): State<Arc<SocialApi>>,
    conn: DbConn,
) -> Result<Json<ListBlocksResponse>, AppError> {
    conn.run(move |mut conn| async move { social.get_blocks(&mut conn, principal).map(Json) })
        .await
}

#[utoipa::path(
    post,
    path = "/",
    tag = "blocks",
    request_body = BlockRequestBody,
    responses((status = 204, description = "User blocked")),
    security(("bearer_jwt" = []), ("service_token_bearer" = [])),
    params(("X-On-Behalf-Of" = Option<i32>, Header, description = "Acting user UID; required with a service token, forbidden with user auth"))
)]
async fn block_user(
    principal: Principal,
    State(social): State<Arc<SocialApi>>,
    conn: DbConn,
    Json(body): Json<BlockRequestBody>,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        social.block_user(&mut conn, principal, body)?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[utoipa::path(
    delete,
    path = "/{uid}",
    tag = "blocks",
    params(
        ("uid" = i32, Path, description = "UID to unblock"),
        ("X-On-Behalf-Of" = Option<i32>, Header, description = "Acting user UID; required with a service token, forbidden with user auth")
    ),
    responses((status = 204, description = "User unblocked"), (status = 404, description = "Not blocked")),
    security(("bearer_jwt" = []), ("service_token_bearer" = []))
)]
async fn unblock_user(
    principal: Principal,
    State(social): State<Arc<SocialApi>>,
    conn: DbConn,
    Path(BlockPath { uid: other }): Path<BlockPath>,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        social.unblock_user(&mut conn, principal, other)?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(get_blocks))
        .routes(routes!(block_user))
        .routes(routes!(unblock_user))
}
