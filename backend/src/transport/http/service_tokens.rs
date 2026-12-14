use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::identity::dto::service_tokens::{
    CreateServiceTokenRequest, CreateServiceTokenResponse, ListServiceTokensResponse,
    RotateServiceTokenResponse,
};
use crate::features::identity::IdentityApi;
use crate::transport::http::extractors::DbConn;

#[derive(Debug, Deserialize, utoipa::IntoParams)]
struct ServiceTokenPath {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    #[param(value_type = String)]
    id: i64,
}

#[utoipa::path(
    post,
    path = "/",
    tag = "service-tokens",
    request_body = CreateServiceTokenRequest,
    responses(
        (status = 201, description = "Service token created", body = CreateServiceTokenResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn post_service_token(
    actor: Actor,
    State(identity): State<Arc<IdentityApi>>,
    conn: DbConn,
    Json(body): Json<CreateServiceTokenRequest>,
) -> Result<(StatusCode, Json<CreateServiceTokenResponse>), AppError> {
    conn.run(move |mut conn| async move {
        let response = identity
            .create_service_token(&mut conn, &actor, body)
            .await?;
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

#[utoipa::path(
    get,
    path = "/",
    tag = "service-tokens",
    responses(
        (status = 200, description = "Service tokens", body = ListServiceTokensResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn get_service_tokens(
    actor: Actor,
    State(identity): State<Arc<IdentityApi>>,
    conn: DbConn,
) -> Result<Json<ListServiceTokensResponse>, AppError> {
    conn.run(
        move |mut conn| async move { identity.list_service_tokens(&mut conn, &actor).map(Json) },
    )
    .await
}

#[utoipa::path(
    delete,
    path = "/{id}",
    tag = "service-tokens",
    params(ServiceTokenPath),
    responses(
        (status = 204, description = "Service token revoked")
    ),
    security(("bearer_jwt" = []))
)]
async fn delete_service_token(
    actor: Actor,
    State(identity): State<Arc<IdentityApi>>,
    Path(ServiceTokenPath { id }): Path<ServiceTokenPath>,
    conn: DbConn,
) -> Result<StatusCode, AppError> {
    conn.run(move |mut conn| async move {
        identity.revoke_service_token(&mut conn, &actor, id)?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[utoipa::path(
    post,
    path = "/{id}/rotate",
    tag = "service-tokens",
    params(ServiceTokenPath),
    responses(
        (status = 200, description = "Service token rotated", body = RotateServiceTokenResponse)
    ),
    security(("bearer_jwt" = []))
)]
async fn post_rotate_service_token(
    actor: Actor,
    State(identity): State<Arc<IdentityApi>>,
    Path(ServiceTokenPath { id }): Path<ServiceTokenPath>,
    conn: DbConn,
) -> Result<Json<RotateServiceTokenResponse>, AppError> {
    conn.run(move |mut conn| async move {
        identity
            .rotate_service_token(&mut conn, &actor, id)
            .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new()
        .routes(routes!(post_service_token, get_service_tokens))
        .routes(routes!(delete_service_token, post_rotate_service_token))
}
