use crate::errors::AppError;
use crate::features::chats::dto::invites::*;
use crate::transport::rpc::dto::invites::*;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesListParams,
) -> Result<ListInvitesResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.chats.list_invites(&mut conn, uid, params.query)
}

pub async fn create(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesCreateParams,
) -> Result<InviteResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .create_invite(&mut conn, uid, params.body)
        .await
}

pub async fn send(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesSendParams,
) -> Result<SendInviteMessageResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .send_invite_message(&mut conn, uid, params.body, &services.metrics)
        .await
}

pub async fn get(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesGetParams,
) -> Result<InviteResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.chats.get_invite(&mut conn, uid, params.invite_id)
}

pub async fn get_by_code(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesGetByCodeParams,
) -> Result<InvitePreviewResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.chats.preview_invite(&mut conn, uid, params.query)
}

pub async fn update(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesUpdateParams,
) -> Result<InviteResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .update_invite(&mut conn, uid, params.invite_id, params.body)
}

pub async fn delete(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesDeleteParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .revoke_invite(&mut conn, uid, params.invite_id)
}

pub async fn redeem(
    context: &RpcCallContext,
    services: &RpcServices,
    params: InvitesRedeemParams,
) -> Result<RedeemInviteResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .chats
        .redeem_invite(&mut conn, uid, params.body, &services.metrics)
        .await
}
