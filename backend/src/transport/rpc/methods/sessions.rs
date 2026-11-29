use crate::dto::rpc::sessions::SessionsListClientsParams;
use crate::dto::ws::OnlineClientConnectionResponse;
use crate::errors::AppError;
use crate::transport::rpc::RpcCallContext;
use crate::AppState;

pub async fn list_clients(
    context: &RpcCallContext,
    services: &AppState,
    _: SessionsListClientsParams,
) -> Result<Vec<OnlineClientConnectionResponse>, AppError> {
    crate::transport::ws::operations::get_online_clients(
        context.verified_session()?,
        services.ws_registry.as_ref(),
        services.client_tracking.as_ref(),
    )
}
