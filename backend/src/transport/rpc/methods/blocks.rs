use crate::errors::AppError;
use crate::features::social::dto::blocks::ListBlocksResponse;
use crate::transport::rpc::dto::blocks::{
    BlocksCreateParams, BlocksDeleteParams, BlocksListParams,
};
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    _: BlocksListParams,
) -> Result<ListBlocksResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services.social.get_blocks(&mut conn, principal)
}

pub async fn create(
    context: &RpcCallContext,
    services: &RpcServices,
    params: BlocksCreateParams,
) -> Result<(), AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .block_user(&mut conn, principal, params.body)
}

pub async fn delete(
    context: &RpcCallContext,
    services: &RpcServices,
    params: BlocksDeleteParams,
) -> Result<(), AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .unblock_user(&mut conn, principal, params.uid)
}
