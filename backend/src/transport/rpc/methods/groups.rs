use crate::errors::AppError;
use crate::features::chats::dto::{
    groups::{
        AvatarUploadUrlResponse, ChatNotificationSettingResponse, CreateChatResponse,
        GroupInfoResponse, ListGroupsResponse, MuteResponse,
    },
    members::{ListMembersResponse, MemberResponse},
    speaking::{GroupSpeakingModeResponse, MemberSpeakingModeResponse},
};
use crate::transport::rpc::dto::groups::{
    GroupsAddMemberParams, GroupsCreateAvatarUploadUrlParams, GroupsCreateParams, GroupsGetParams,
    GroupsListMembersParams, GroupsListParams, GroupsMuteParams, GroupsRemoveMemberParams,
    GroupsUnmuteParams, GroupsUpdateMemberParams, GroupsUpdateMemberSpeakingModeParams,
    GroupsUpdateNotificationSettingParams, GroupsUpdateParams, GroupsUpdateSpeakingModeParams,
};
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsListParams,
) -> Result<ListGroupsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.chats.list_groups(&mut conn, &actor, params.query)
}

pub async fn create(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsCreateParams,
) -> Result<CreateChatResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .create_group(&mut conn, &actor, params.body)
        .await
}

pub async fn get(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsGetParams,
) -> Result<GroupInfoResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.chats.get_group(&mut conn, &actor, params.chat_id)
}

pub async fn update(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsUpdateParams,
) -> Result<GroupInfoResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .update_group(&mut conn, &actor, params.chat_id, params.body)
}

pub async fn create_avatar_upload_url(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsCreateAvatarUploadUrlParams,
) -> Result<AvatarUploadUrlResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .create_avatar_upload_url(&mut conn, &actor, params.chat_id, params.body)
        .await
}

pub async fn mute(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsMuteParams,
) -> Result<MuteResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .mute(&mut conn, &actor, params.chat_id, params.body)
}

pub async fn unmute(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsUnmuteParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.chats.unmute(&mut conn, &actor, params.chat_id)
}

pub async fn update_notification_setting(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsUpdateNotificationSettingParams,
) -> Result<ChatNotificationSettingResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .update_notification_setting(&mut conn, &actor, params.chat_id, params.body)
}

pub async fn update_speaking_mode(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsUpdateSpeakingModeParams,
) -> Result<GroupSpeakingModeResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .update_speaking_mode(
            &mut conn,
            &actor,
            params.chat_id,
            params.body,
            &services.metrics,
        )
        .await
}

pub async fn list_members(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsListMembersParams,
) -> Result<ListMembersResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .list_members(&mut conn, &actor, params.chat_id, params.query)
}

pub async fn add_member(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsAddMemberParams,
) -> Result<MemberResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .add_member(
            &mut conn,
            &actor,
            params.chat_id,
            params.body,
            &services.metrics,
        )
        .await
}

pub async fn remove_member(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsRemoveMemberParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .remove_member(
            &mut conn,
            &actor,
            params.chat_id,
            params.uid,
            params.query,
            &services.metrics,
        )
        .await
}

pub async fn update_member(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsUpdateMemberParams,
) -> Result<MemberResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .update_member(
            &mut conn,
            &actor,
            params.chat_id,
            params.uid,
            params.body,
            &services.metrics,
        )
        .await
}

pub async fn update_member_speaking_mode(
    context: &RpcCallContext,
    services: &RpcServices,
    params: GroupsUpdateMemberSpeakingModeParams,
) -> Result<MemberSpeakingModeResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .update_member_speaking_mode(
            &mut conn,
            &actor,
            params.chat_id,
            params.uid,
            params.body,
            &services.metrics,
        )
        .await
}
