use crate::errors::AppError;
use crate::features::inbox::dto::chats::{
    ListChatsResponse, SearchChatsQuery, SearchChatsResponse, UnreadCountResponse,
    UnreadMentionIdsResponse, UnreadReactionIdsResponse, UnreadReactionsAckResponse,
};
use crate::features::inbox::dto::conversations::{
    AdvanceReadRequest, AdvanceReadResponse, ReadStateResponse, UnreadSnapshotRequest,
    UnreadSnapshotResponse, UnreadStatesRequest, UnreadStatesResponse,
};
use crate::features::inbox::dto::list_sync::EntriesResponse;
use crate::features::inbox::dto::read_receipts::ReadReceiptResponse;
use crate::transport::rpc::dto::chats::*;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub(super) async fn advance_read(
    context: &RpcCallContext,
    services: &RpcServices,
    request: AdvanceReadRequest,
) -> Result<AdvanceReadResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.inbox.advance_read(&mut conn, &actor, request)
}

pub(super) async fn get_unread_snapshot(
    context: &RpcCallContext,
    services: &RpcServices,
    request: UnreadSnapshotRequest,
) -> Result<UnreadSnapshotResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.inbox.unread_snapshot(&mut conn, &actor, request)
}

pub(super) async fn get_unread_states(
    context: &RpcCallContext,
    services: &RpcServices,
    request: UnreadStatesRequest,
) -> Result<UnreadStatesResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.inbox.unread_states(&mut conn, &actor, request)
}

pub(super) async fn get_entries(
    context: &RpcCallContext,
    services: &RpcServices,
    request: UnreadStatesRequest,
) -> Result<EntriesResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.inbox.entries(&mut conn, &actor, request)
}

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsListParams,
) -> Result<ListChatsResponse, AppError> {
    let actor = context.actor()?;
    let stages = services.metrics.api.stages("rpc", "chats.list");
    let pool = stages.start("pool_acquire");
    let mut conn = services.db.get()?;
    drop(pool);
    services.inbox.list(&mut conn, &actor, params.query, stages)
}

pub async fn search(
    context: &RpcCallContext,
    services: &RpcServices,
    params: SearchChatsQuery,
) -> Result<SearchChatsResponse, AppError> {
    let actor = context.actor()?;
    let stages = services.metrics.api.stages("rpc", "chats.search");
    let pool = stages.start("pool_acquire");
    let mut conn = services.db.get()?;
    drop(pool);
    services.inbox.search(
        &mut conn,
        &actor,
        params,
        &services.metrics.chat_search,
        stages,
    )
}

pub async fn get_total_unread_count(
    context: &RpcCallContext,
    services: &RpcServices,
    _params: ChatsGetTotalUnreadCountParams,
) -> Result<UnreadCountResponse, AppError> {
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services.inbox.total_unread_count(&mut conn, principal)
}

pub async fn archive(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsArchiveParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .set_archived(&mut conn, &actor, params.chat_id, true)
}

pub async fn unarchive(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsUnarchiveParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .set_archived(&mut conn, &actor, params.chat_id, false)
}

pub async fn mark_as_read(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsMarkAsReadParams,
) -> Result<ReadStateResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .mark_as_read(&mut conn, &actor, params.chat_id, params.body)
}

pub async fn mark_as_unread(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsMarkAsUnreadParams,
) -> Result<ReadStateResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .mark_as_unread(&mut conn, &actor, params.chat_id, Some(params.body))
}

pub async fn get_unread_count(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsGetUnreadCountParams,
) -> Result<ReadStateResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .unread_count(&mut conn, &actor, params.chat_id)
}

pub async fn get_read_receipt(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsGetReadReceiptParams,
) -> Result<ReadReceiptResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .read_receipt(&mut conn, &actor, params.chat_id, params.query)
}

pub async fn list_mentions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsListMentionsParams,
) -> Result<UnreadMentionIdsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .list_mentions(&mut conn, &actor, params.chat_id, params.query)
}

pub async fn list_unread_reactions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsListUnreadReactionsParams,
) -> Result<UnreadReactionIdsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .list_unread_reactions(&mut conn, &actor, params.chat_id, params.query)
}

pub async fn acknowledge_reactions(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ChatsAcknowledgeReactionsParams,
) -> Result<UnreadReactionsAckResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .inbox
        .acknowledge_reactions(&mut conn, &actor, params.chat_id, params.body)
}
