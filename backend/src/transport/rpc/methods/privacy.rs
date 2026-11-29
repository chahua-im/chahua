use crate::dto::friends::{
    PresenceSettingsResponse, PrivacyExceptionsResponse, ReadReceiptSettingsResponse,
};
use crate::dto::rpc::privacy::{
    PrivacyClearExceptionsParams, PrivacyGetPresenceSettingsParams,
    PrivacyGetReadReceiptSettingsParams, PrivacyListExceptionsParams,
    PrivacyUpdatePresenceSettingsParams, PrivacyUpdateReadReceiptSettingsParams,
};
use crate::errors::AppError;
use crate::transport::rpc::RpcCallContext;
use crate::AppState;

pub async fn get_presence_settings(
    context: &RpcCallContext,
    services: &AppState,
    _: PrivacyGetPresenceSettingsParams,
) -> Result<PresenceSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .get_my_presence_settings(uid, &mut conn)
        .await
}

pub async fn update_presence_settings(
    context: &RpcCallContext,
    services: &AppState,
    params: PrivacyUpdatePresenceSettingsParams,
) -> Result<PresenceSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .update_my_presence_settings(uid, params.body, &mut conn)
        .await
}

pub async fn get_read_receipt_settings(
    context: &RpcCallContext,
    services: &AppState,
    _: PrivacyGetReadReceiptSettingsParams,
) -> Result<ReadReceiptSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .get_my_read_receipt_settings(uid, &mut conn)
        .await
}

pub async fn update_read_receipt_settings(
    context: &RpcCallContext,
    services: &AppState,
    params: PrivacyUpdateReadReceiptSettingsParams,
) -> Result<ReadReceiptSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .update_my_read_receipt_settings(uid, params.body, &mut conn)
        .await
}

pub async fn list_exceptions(
    context: &RpcCallContext,
    services: &AppState,
    params: PrivacyListExceptionsParams,
) -> Result<PrivacyExceptionsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .get_privacy_exceptions(uid, params.query.kind, &mut conn)
        .await
}

pub async fn clear_exceptions(
    context: &RpcCallContext,
    services: &AppState,
    params: PrivacyClearExceptionsParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .clear_privacy_exceptions(uid, params.query.kind, &mut conn)
        .await
}
