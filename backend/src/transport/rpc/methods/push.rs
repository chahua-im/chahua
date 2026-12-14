use crate::errors::AppError;
use crate::features::notifications::dto::push::{
    SubscriptionStatusResponse, VapidPublicKeyResponse,
};
use crate::transport::rpc::dto::push::{
    PushGetSubscriptionStatusParams, PushGetVapidPublicKeyParams, PushSubscribeParams,
    PushUnsubscribeParams,
};
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn get_vapid_public_key(
    _context: &RpcCallContext,
    services: &RpcServices,
    _params: PushGetVapidPublicKeyParams,
) -> Result<VapidPublicKeyResponse, AppError> {
    Ok(services.notifications.vapid_public_key())
}

pub async fn get_subscription_status(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PushGetSubscriptionStatusParams,
) -> Result<SubscriptionStatusResponse, AppError> {
    let session = context.verified_session()?;
    let mut conn = services.db.get()?;
    services.notifications.subscription_status(
        &mut conn,
        session.uid,
        &session.client_id,
        params.query,
    )
}

pub async fn subscribe(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PushSubscribeParams,
) -> Result<(), AppError> {
    let session = context.verified_session()?;
    let mut conn = services.db.get()?;
    services
        .notifications
        .subscribe(
            &mut conn,
            session.uid,
            session.client_id.clone(),
            params.body,
        )
        .await
}

pub async fn unsubscribe(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PushUnsubscribeParams,
) -> Result<(), AppError> {
    let session = context.verified_session()?;
    let mut conn = services.db.get()?;
    services
        .notifications
        .unsubscribe(&mut conn, session.uid, &session.client_id, params.body)
}
