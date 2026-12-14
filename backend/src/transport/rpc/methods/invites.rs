use crate::errors::AppError;
use crate::features::chats::dto::invites::*;
use crate::features::chats::ChatsApi;
use crate::transport::rpc::dto::invites::*;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesListParams,
) -> Result<ListInvitesResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.chats.list_invites(&mut conn, &actor, params.query)
}

pub async fn read_access_groups(
    context: &RpcCallContext,
    services: &RpcServices,
    query: InviteCatalogQuery,
) -> Result<InviteReadAccessGroupsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .invite_read_access_groups(&mut conn, &actor, query.chat_id)
}

pub async fn medal_catalog(
    context: &RpcCallContext,
    services: &RpcServices,
    query: InviteCatalogQuery,
) -> Result<InviteMedalCatalogResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .invite_medal_catalog(&mut conn, &actor, query.chat_id)
}

pub async fn create(
    context: &RpcCallContext,
    services: &RpcServices,
    body: CreateInviteBody,
) -> Result<InviteResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.chats.create_invite(&mut conn, &actor, body).await
}

pub async fn send(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesSendParams,
) -> Result<SendInviteMessageResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .send_invite_message(&mut conn, &actor, params.body, &services.metrics)
        .await
}

pub async fn get(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesGetParams,
) -> Result<InviteResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .get_invite(&mut conn, &actor, params.invite_id)
}

pub async fn get_card(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesGetByCodeParams,
) -> Result<InviteCardResponse, AppError> {
    context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .invite_card(&mut conn, &params.query.invite_code)
}

pub async fn get_by_code(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesGetByCodeParams,
) -> Result<InvitePreviewResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .preview_invite(&mut conn, &actor, params.query)
}

pub async fn update(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesUpdateParams,
) -> Result<InviteResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .update_invite(&mut conn, &actor, params.invite_id, params.body)
}

pub async fn delete(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesDeleteParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .revoke_invite(&mut conn, &actor, params.invite_id)
}

pub async fn redeem(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesRedeemParams,
) -> Result<RedeemInviteResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .redeem_invite(&mut conn, &actor, params.body, &services.metrics)
        .await
}

pub async fn apply(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesApplyParams,
) -> Result<InviteJoinRequestResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .apply_for_invite(&actor, params.body, &mut conn)
        .await
}

pub async fn my_join_request(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesMyJoinRequestParams,
) -> Result<MyInviteJoinRequestResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    ChatsApi::my_join_request(&actor, params.query, &mut conn)
}

pub async fn list_join_requests(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesListJoinRequestsParams,
) -> Result<ListInviteJoinRequestsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .list_join_requests(&actor, params.query, &mut conn)
}

pub async fn decide_join_request(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesDecideJoinRequestParams,
) -> Result<InviteJoinRequestResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .decide_join_request(
            &actor,
            params.request_id,
            params.body,
            &mut conn,
            &services.metrics,
        )
        .await
}

pub async fn pending_invite_chats(
    context: &RpcCallContext,
    services: &RpcServices,
    _: InvitesPendingChatsParams,
) -> Result<PendingInviteChatsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    ChatsApi::pending_invite_chats(&actor, &mut conn)
}
