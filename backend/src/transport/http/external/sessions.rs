use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use super::dto::sessions::SessionGenerationResponse;
use crate::errors::AppError;
use crate::features::identity::{authentication::Principal, IdentityApi};
use crate::transport::http::extractors::DbConn;

#[utoipa::path(
    get,
    path = "/{uid}",
    tag = "external-sessions",
    params(("uid" = i32, Path, description = "User ID")),
    responses((status = 200, description = "Current session generation", body = SessionGenerationResponse)),
    security(("service_token_bearer" = []))
)]
async fn get_session_generation(
    principal: Principal,
    State(identity): State<Arc<IdentityApi>>,
    conn: DbConn,
    Path(uid): Path<i32>,
) -> Result<Json<SessionGenerationResponse>, AppError> {
    conn.run(move |mut conn| async move {
        let token_gen = identity.session_generation(&mut conn, &principal, uid)?;
        Ok(Json(SessionGenerationResponse { uid, token_gen }))
    })
    .await
}

#[utoipa::path(
    post,
    path = "/{uid}/revoke",
    tag = "external-sessions",
    params(("uid" = i32, Path, description = "User ID")),
    responses((status = 200, description = "New session generation", body = SessionGenerationResponse)),
    security(("service_token_bearer" = []))
)]
async fn post_revoke_sessions(
    principal: Principal,
    State(identity): State<Arc<IdentityApi>>,
    conn: DbConn,
    Path(uid): Path<i32>,
) -> Result<Json<SessionGenerationResponse>, AppError> {
    conn.run(move |mut conn| async move {
        let token_gen = identity.revoke_sessions(&mut conn, &principal, uid)?;
        Ok(Json(SessionGenerationResponse { uid, token_gen }))
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new()
        .routes(routes!(get_session_generation))
        .routes(routes!(post_revoke_sessions))
}
