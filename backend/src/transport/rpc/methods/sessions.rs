use crate::errors::AppError;
use crate::features::presence::dto::OnlineClientConnectionResponse;
use crate::transport::rpc::dto::sessions::SessionsListClientsParams;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list_clients(
    context: &RpcCallContext,
    services: &RpcServices,
    _: SessionsListClientsParams,
) -> Result<Vec<OnlineClientConnectionResponse>, AppError> {
    services
        .presence
        .get_online_clients(context.verified_session()?)
}
