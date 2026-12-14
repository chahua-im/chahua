use crate::errors::AppError;
use crate::features::chats::dto::groups::{
    NotificationExceptionsCleared, NotificationExceptionsResponse,
};
use crate::features::identity::dto::users::{
    ChatSettings, MeResponse, MemberSummary, NotificationSettingsResponse, SearchUsersResponse,
};
use crate::transport::rpc::dto::users::{
    UsersClearNotificationExceptionsParams, UsersGetMeParams, UsersGetNotificationSettingsParams,
    UsersGetParams, UsersListNotificationExceptionsParams, UsersSearchParams,
    UsersUpdateChatSettingsParams, UsersUpdateNotificationSettingsParams,
    UsersUpdateStickerPackOrderParams,
};
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn get(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersGetParams,
) -> Result<MemberSummary, AppError> {
    context.uid()?;
    let mut conn = services.db.get()?;
    services.identity.get_user(&mut conn, params.uid)
}

pub async fn get_me(
    context: &RpcCallContext,
    services: &RpcServices,
    _params: UsersGetMeParams,
) -> Result<MeResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.identity.get_me(&mut conn, uid)
}

pub async fn update_sticker_pack_order(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersUpdateStickerPackOrderParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .update_sticker_pack_order(&mut conn, uid, params.body)
}

pub async fn update_chat_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersUpdateChatSettingsParams,
) -> Result<ChatSettings, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .update_chat_settings(&mut conn, uid, params.body)
}

pub async fn search(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersSearchParams,
) -> Result<SearchUsersResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.identity.search_users(&mut conn, uid, params.query)
}

pub async fn get_notification_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    _params: UsersGetNotificationSettingsParams,
) -> Result<NotificationSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.notifications.get_settings(&mut conn, uid)
}

pub async fn update_notification_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersUpdateNotificationSettingsParams,
) -> Result<NotificationSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .notifications
        .update_settings(&mut conn, uid, params.body)
}

pub async fn list_notification_exceptions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersListNotificationExceptionsParams,
) -> Result<NotificationExceptionsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .notifications
        .list_exceptions(&mut conn, uid, params.query)
}

pub async fn clear_notification_exceptions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersClearNotificationExceptionsParams,
) -> Result<NotificationExceptionsCleared, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .notifications
        .clear_exceptions(&mut conn, uid, params.query)
}
