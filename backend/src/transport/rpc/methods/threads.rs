use crate::errors::AppError;
use crate::features::inbox::dto::conversations::ReadStateResponse;
use crate::features::messages::dto::threads::{
    ListChatThreadsResponse, ListThreadParticipantsResponse, ListThreadsResponse,
    ThreadSubscriptionStatusResponse, UnreadThreadCountResponse,
};
use crate::transport::rpc::dto::threads::*;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsListParams,
) -> Result<ListThreadsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .get_threads(&actor, params.query, &mut conn)
}

pub async fn get_unread_count(
    context: &RpcCallContext,
    services: &RpcServices,
    _params: ThreadsGetUnreadCountParams,
) -> Result<UnreadThreadCountResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.messages.get_unread_thread_count(&actor, &mut conn)
}

pub async fn list_for_chat(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsListForChatParams,
) -> Result<ListChatThreadsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .get_chat_threads(&actor, params.chat_id, params.query, &mut conn)
        .await
}

pub async fn list_participants(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsListParticipantsParams,
) -> Result<ListThreadParticipantsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.messages.get_thread_participants(
        &actor,
        params.chat_id,
        params.thread_root_id,
        params.query,
        &mut conn,
    )
}

pub async fn mark_as_read(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsMarkAsReadParams,
) -> Result<ReadStateResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.messages.mark_thread_read_in_chat(
        &actor,
        params.chat_id,
        params.thread_root_id,
        params.body,
        &mut conn,
    )
}

pub async fn get_read_state(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsGetReadStateParams,
) -> Result<ReadStateResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.messages.get_thread_read_state_in_chat(
        &actor,
        params.chat_id,
        params.thread_root_id,
        &mut conn,
    )
}

pub async fn get_subscription_status(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsGetSubscriptionStatusParams,
) -> Result<ThreadSubscriptionStatusResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.messages.get_subscription_status(
        &actor,
        params.chat_id,
        params.thread_root_id,
        &mut conn,
    )
}

pub async fn subscribe(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsSubscribeParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .subscribe_thread(&actor, params.chat_id, params.thread_root_id, &mut conn)
}

pub async fn unsubscribe(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsUnsubscribeParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .unsubscribe_thread(&actor, params.chat_id, params.thread_root_id, &mut conn)
}

pub async fn set_muted(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsSetMutedParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.messages.set_thread_muted(
        &actor,
        params.chat_id,
        params.thread_root_id,
        params.muted,
        &mut conn,
    )
}

pub async fn archive(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsArchiveParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .archive_thread(&actor, params.chat_id, params.thread_root_id, &mut conn)
}

pub async fn unarchive(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ThreadsUnarchiveParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .unarchive_thread(&actor, params.chat_id, params.thread_root_id, &mut conn)
}

pub async fn list_topic_forward_sources(
    context: &RpcCallContext,
    services: &RpcServices,
    params: crate::transport::rpc::dto::threads::ThreadsListForwardSourcesParams,
) -> Result<crate::transport::rpc::dto::threads::ThreadsListForwardSourcesResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    let messages = services
        .messages
        .list_topic_forward_sources(&actor, params.chat_id, params.thread_root_id, &mut conn)
        .await?;
    Ok(crate::transport::rpc::dto::threads::ThreadsListForwardSourcesResponse { messages })
}
