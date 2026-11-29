use crate::dto::friends::{
    FriendAddInfoResponse, FriendPresenceSettingsResponse, FriendReadReceiptSettingsResponse,
    FriendRelationshipResponse, FriendRequestResponse, FriendSettingsResponse,
    ListFriendRequestHistoryResponse, ListFriendsResponse, PendingFriendRequestCountResponse,
};
use crate::dto::rpc::friends::{
    FriendsAcceptRequestParams, FriendsArchiveRequestParams, FriendsCreateRequestParams,
    FriendsGetAddInfoParams, FriendsGetPendingRequestCountParams, FriendsGetPresenceSettingsParams,
    FriendsGetReadReceiptSettingsParams, FriendsGetRelationshipParams, FriendsGetSettingsParams,
    FriendsListParams, FriendsListRequestsParams, FriendsRejectRequestParams, FriendsRemoveParams,
    FriendsUpdatePresenceSettingsParams, FriendsUpdateReadReceiptSettingsParams,
    FriendsUpdateSettingsParams,
};
use crate::errors::AppError;
use crate::features::social::friends::CreateFriendRequestResult;
use crate::transport::rpc::RpcCallContext;
use crate::AppState;

pub async fn list(
    context: &RpcCallContext,
    services: &AppState,
    _: FriendsListParams,
) -> Result<ListFriendsResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services.friends.get_friends(principal, &mut conn).await
}

pub async fn get_relationship(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsGetRelationshipParams,
) -> Result<FriendRelationshipResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .get_friend_relationship(principal, params.uid, &mut conn)
        .await
}

pub async fn remove(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsRemoveParams,
) -> Result<(), AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .delete_friend(principal, params.uid, &mut conn)
        .await
}

pub async fn create_request(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsCreateRequestParams,
) -> Result<FriendRequestResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    let result = services
        .friends
        .create_friend_request(principal, params.body, &mut conn)
        .await?;
    Ok(match result {
        CreateFriendRequestResult::Created(response)
        | CreateFriendRequestResult::AutoAccepted(response) => response,
    })
}

pub async fn list_requests(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsListRequestsParams,
) -> Result<ListFriendRequestHistoryResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .list_friend_request_history(principal, params.query, &mut conn)
        .await
}

pub async fn get_pending_request_count(
    context: &RpcCallContext,
    services: &AppState,
    _: FriendsGetPendingRequestCountParams,
) -> Result<PendingFriendRequestCountResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .count_pending_incoming_requests(principal, &mut conn)
        .await
}

pub async fn accept_request(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsAcceptRequestParams,
) -> Result<FriendRequestResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .accept_friend_request(principal, params.request_id, &mut conn)
        .await
}

pub async fn reject_request(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsRejectRequestParams,
) -> Result<FriendRequestResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .reject_friend_request(principal, params.request_id, &mut conn)
        .await
}

pub async fn archive_request(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsArchiveRequestParams,
) -> Result<(), AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .archive_friend_request(principal, params.request_id, &mut conn)
        .await
}

pub async fn get_settings(
    context: &RpcCallContext,
    services: &AppState,
    _: FriendsGetSettingsParams,
) -> Result<FriendSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .get_my_friend_settings(uid, &mut conn)
        .await
}

pub async fn update_settings(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsUpdateSettingsParams,
) -> Result<FriendSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .update_my_friend_settings(uid, params.body, &mut conn)
        .await
}

pub async fn get_add_info(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsGetAddInfoParams,
) -> Result<FriendAddInfoResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .get_user_friend_add_info(principal, params.uid, &mut conn)
        .await
}

pub async fn get_presence_settings(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsGetPresenceSettingsParams,
) -> Result<FriendPresenceSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .get_friend_presence_settings(uid, params.uid, &mut conn)
        .await
}

pub async fn update_presence_settings(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsUpdatePresenceSettingsParams,
) -> Result<FriendPresenceSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .update_friend_presence_settings(uid, params.uid, params.body, &mut conn)
        .await
}

pub async fn get_read_receipt_settings(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsGetReadReceiptSettingsParams,
) -> Result<FriendReadReceiptSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .get_friend_read_receipt_settings(uid, params.uid, &mut conn)
        .await
}

pub async fn update_read_receipt_settings(
    context: &RpcCallContext,
    services: &AppState,
    params: FriendsUpdateReadReceiptSettingsParams,
) -> Result<FriendReadReceiptSettingsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .friends
        .update_friend_read_receipt_settings(uid, params.uid, params.body, &mut conn)
        .await
}
