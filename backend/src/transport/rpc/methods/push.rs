use crate::dto::push::{SubscriptionStatusResponse, VapidPublicKeyResponse};
use crate::dto::rpc::push::{
    PushGetSubscriptionStatusParams, PushGetVapidPublicKeyParams, PushSubscribeParams,
    PushUnsubscribeParams,
};
use crate::errors::AppError;
use crate::infra::push::subscriptions as push;
use crate::transport::rpc::RpcCallContext;
use crate::AppState;

pub async fn get_vapid_public_key(
    _context: &RpcCallContext,
    services: &AppState,
    _params: PushGetVapidPublicKeyParams,
) -> Result<VapidPublicKeyResponse, AppError> {
    Ok(push::get_vapid_public_key(services.push_service.as_ref()))
}

pub async fn get_subscription_status(
    context: &RpcCallContext,
    services: &AppState,
    params: PushGetSubscriptionStatusParams,
) -> Result<SubscriptionStatusResponse, AppError> {
    let session = context.verified_session()?;
    let mut conn = services.db.get()?;
    push::get_subscription_status(
        session.uid,
        session.client_id.clone(),
        params.query,
        &mut conn,
    )
}

pub async fn subscribe(
    context: &RpcCallContext,
    services: &AppState,
    params: PushSubscribeParams,
) -> Result<(), AppError> {
    let session = context.verified_session()?;
    let mut conn = services.db.get()?;
    push::post_subscribe(
        session.uid,
        session.client_id.clone(),
        params.body,
        &mut conn,
        services.push_service.as_ref(),
        services.id_gen.as_ref(),
    )
    .await
}

pub async fn unsubscribe(
    context: &RpcCallContext,
    services: &AppState,
    params: PushUnsubscribeParams,
) -> Result<(), AppError> {
    let session = context.verified_session()?;
    let mut conn = services.db.get()?;
    push::post_unsubscribe(
        session.uid,
        session.client_id.clone(),
        params.body,
        &mut conn,
    )
}
