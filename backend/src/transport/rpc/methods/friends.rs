use crate::errors::AppError;
use crate::features::social::dto::friends::{
    FriendAddInfoResponse, FriendPresenceSettingsResponse, FriendReadReceiptSettingsResponse,
    FriendRelationshipResponse, FriendRequestResponse, FriendSettingsResponse,
    ListFriendRequestHistoryResponse, ListFriendsResponse, PendingFriendRequestCountResponse,
};
use crate::features::social::{CreateFriendRequestResult, FriendRequestDecision};
use crate::transport::rpc::dto::friends::{
    FriendsAcceptRequestParams, FriendsArchiveRequestParams, FriendsCreateRequestParams,
    FriendsGetAddInfoParams, FriendsGetPendingRequestCountParams, FriendsGetPresenceSettingsParams,
    FriendsGetReadReceiptSettingsParams, FriendsGetRelationshipParams, FriendsGetSettingsParams,
    FriendsListParams, FriendsListRequestsParams, FriendsRejectRequestParams, FriendsRemoveParams,
    FriendsUpdatePresenceSettingsParams, FriendsUpdateReadReceiptSettingsParams,
    FriendsUpdateSettingsParams,
};
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    _: FriendsListParams,
) -> Result<ListFriendsResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services.social.get_friends(&mut conn, principal)
}

pub async fn get_relationship(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsGetRelationshipParams,
) -> Result<FriendRelationshipResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .get_friend_relationship(&mut conn, principal, params.uid)
}

pub async fn remove(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsRemoveParams,
) -> Result<(), AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .delete_friend(&mut conn, principal, params.uid)
}

pub async fn create_request(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsCreateRequestParams,
) -> Result<FriendRequestResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    let result = services
        .social
        .create_friend_request(&mut conn, principal, params.body, &services.metrics)
        .await?;
    Ok(match result {
        CreateFriendRequestResult::Created(response)
        | CreateFriendRequestResult::AutoAccepted(response) => response,
    })
}

pub async fn list_requests(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsListRequestsParams,
) -> Result<ListFriendRequestHistoryResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .list_friend_request_history(&mut conn, principal, params.query)
}

pub async fn get_pending_request_count(
    context: &RpcCallContext,
    services: &RpcServices,
    _: FriendsGetPendingRequestCountParams,
) -> Result<PendingFriendRequestCountResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .count_pending_incoming_requests(&mut conn, principal)
}

pub async fn accept_request(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsAcceptRequestParams,
) -> Result<FriendRequestResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .resolve_friend_request(
            &mut conn,
            principal,
            params.request_id,
            FriendRequestDecision::Accept,
            &services.metrics,
        )
        .await
}

pub async fn reject_request(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsRejectRequestParams,
) -> Result<FriendRequestResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .resolve_friend_request(
            &mut conn,
            principal,
            params.request_id,
            FriendRequestDecision::Reject,
            &services.metrics,
        )
        .await
}

pub async fn archive_request(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsArchiveRequestParams,
) -> Result<(), AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .archive_friend_request(&mut conn, principal, params.request_id)
}

pub async fn get_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    _: FriendsGetSettingsParams,
) -> Result<FriendSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.social.get_my_friend_settings(&mut conn, &actor)
}

pub async fn update_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsUpdateSettingsParams,
) -> Result<FriendSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .update_my_friend_settings(&mut conn, &actor, params.body)
}

pub async fn get_add_info(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsGetAddInfoParams,
) -> Result<FriendAddInfoResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .social
        .get_user_friend_add_info(&mut conn, principal, params.uid)
}

pub async fn get_presence_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsGetPresenceSettingsParams,
) -> Result<FriendPresenceSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .get_friend_presence_settings(&mut conn, &actor, params.uid)
}

pub async fn update_presence_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsUpdatePresenceSettingsParams,
) -> Result<FriendPresenceSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .update_friend_presence_settings(&mut conn, &actor, params.uid, params.body)
}

pub async fn get_read_receipt_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsGetReadReceiptSettingsParams,
) -> Result<FriendReadReceiptSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .get_friend_read_receipt_settings(&mut conn, &actor, params.uid)
}

pub async fn update_read_receipt_settings(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FriendsUpdateReadReceiptSettingsParams,
) -> Result<FriendReadReceiptSettingsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .social
        .update_friend_read_receipt_settings(&mut conn, &actor, params.uid, params.body)
}
