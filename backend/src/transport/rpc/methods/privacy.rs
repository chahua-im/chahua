use crate::errors::AppError;
use crate::features::social::dto::friends::{
    PresenceSettingsResponse, PrivacyExceptionsResponse, ReadReceiptSettingsResponse,
};
use crate::transport::rpc::dto::privacy::{
    PrivacyClearExceptionsParams, PrivacyGetPresenceSettingsParams,
    PrivacyGetReadReceiptSettingsParams, PrivacyListExceptionsParams,
    PrivacyUpdatePresenceSettingsParams, PrivacyUpdateReadReceiptSettingsParams,
};
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn get_presence_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    _: PrivacyGetPresenceSettingsParams,
) -> Result<PresenceSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.social.get_my_presence_settings(&mut conn, &actor)
}

pub async fn update_presence_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PrivacyUpdatePresenceSettingsParams,
) -> Result<PresenceSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .update_my_presence_settings(&mut conn, &actor, params.body)
}

pub async fn get_read_receipt_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    _: PrivacyGetReadReceiptSettingsParams,
) -> Result<ReadReceiptSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .get_my_read_receipt_settings(&mut conn, &actor)
}

pub async fn update_read_receipt_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PrivacyUpdateReadReceiptSettingsParams,
) -> Result<ReadReceiptSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .update_my_read_receipt_settings(&mut conn, &actor, params.body)
}

pub async fn list_exceptions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PrivacyListExceptionsParams,
) -> Result<PrivacyExceptionsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .get_privacy_exceptions(&mut conn, &actor, params.query.kind)
}

pub async fn clear_exceptions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PrivacyClearExceptionsParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .clear_privacy_exceptions(&mut conn, &actor, params.query.kind)
}
