use crate::errors::AppError;
use crate::features::chats::dto::groups::{
    ListCommonGroupsResponse, NotificationExceptionsCleared, NotificationExceptionsResponse,
};
use crate::features::identity::dto::users::{
    ChatSettings, MeResponse, NotificationSettingsResponse, ProfileMembershipResponse,
    SearchUsersResponse, UserProfileResponse,
};
use crate::transport::rpc::dto::users::{
    UsersClearNotificationExceptionsParams, UsersGetGroupMembershipParams, UsersGetMeParams,
    UsersGetNotificationSettingsParams, UsersGetParams, UsersListCommonGroupsParams,
    UsersListNotificationExceptionsParams, UsersSearchParams, UsersUpdateChatSettingsParams,
    UsersUpdateNotificationSettingsParams, UsersUpdateStickerPackOrderParams,
};
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn get(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersGetParams,
) -> Result<UserProfileResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .get_user(&mut conn, &actor, params.uid, params.group_id)
}

pub async fn get_group_membership(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersGetGroupMembershipParams,
) -> Result<ProfileMembershipResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .get_group_membership(&mut conn, &actor, params.uid, params.group_id)
}

pub async fn list_common_groups(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersListCommonGroupsParams,
) -> Result<ListCommonGroupsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .list_common_groups(&mut conn, &actor, params.uid, params.after, params.limit)
}

pub async fn get_me(
    context: &RpcCallContext,
    services: &RpcServices,
    _params: UsersGetMeParams,
) -> Result<MeResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.identity.get_me(&mut conn, &actor)
}

pub async fn update_sticker_pack_order(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersUpdateStickerPackOrderParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .update_sticker_pack_order(&mut conn, &actor, params.body)
}

pub async fn update_chat_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersUpdateChatSettingsParams,
) -> Result<ChatSettings, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .update_chat_settings(&mut conn, &actor, params.body)
}

pub async fn search(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersSearchParams,
) -> Result<SearchUsersResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .identity
        .search_users(&mut conn, &actor, params.query)
}

pub async fn get_notification_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    _params: UsersGetNotificationSettingsParams,
) -> Result<NotificationSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.notifications.get_settings(&mut conn, &actor)
}

pub async fn update_notification_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersUpdateNotificationSettingsParams,
) -> Result<NotificationSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .notifications
        .update_settings(&mut conn, &actor, params.body)
}

pub async fn list_notification_exceptions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersListNotificationExceptionsParams,
) -> Result<NotificationExceptionsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .notifications
        .list_exceptions(&mut conn, &actor, params.query)
}

pub async fn clear_notification_exceptions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: UsersClearNotificationExceptionsParams,
) -> Result<NotificationExceptionsCleared, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .notifications
        .clear_exceptions(&mut conn, &actor, params.query)
}
