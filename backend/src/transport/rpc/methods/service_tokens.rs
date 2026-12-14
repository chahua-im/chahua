use crate::errors::AppError;
use crate::features::identity::dto::service_tokens::{
    CreateServiceTokenResponse, ListServiceTokensResponse, RotateServiceTokenResponse,
};
use crate::transport::rpc::dto::service_tokens::*;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn create(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ServiceTokensCreateParams,
) -> Result<CreateServiceTokenResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .create_service_token(&mut conn, &actor, params.body)
        .await
}

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    _: ServiceTokensListParams,
) -> Result<ListServiceTokensResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.identity.list_service_tokens(&mut conn, &actor)
}

pub async fn delete(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ServiceTokensDeleteParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .revoke_service_token(&mut conn, &actor, params.id)
}

pub async fn rotate(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ServiceTokensRotateParams,
) -> Result<RotateServiceTokenResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .rotate_service_token(&mut conn, &actor, params.id)
}
