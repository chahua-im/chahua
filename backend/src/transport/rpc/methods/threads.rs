use crate::dto::conversations::ReadStateResponse;
use crate::dto::rpc::threads::*;
use crate::dto::threads::{
    ListChatThreadsResponse, ListThreadParticipantsResponse, ListThreadsResponse,
    ThreadSubscriptionStatusResponse, UnreadThreadCountResponse,
};
use crate::errors::AppError;
use crate::transport::rpc::RpcCallContext;
use crate::AppState;

pub async fn list(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsListParams,
) -> Result<ListThreadsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::get_threads(
        uid,
        params.query,
        &mut conn,
        &services.media,
        services.avatars.as_ref(),
    )
}

pub async fn get_unread_count(
    context: &RpcCallContext,
    services: &AppState,
    _params: ThreadsGetUnreadCountParams,
) -> Result<UnreadThreadCountResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::get_unread_thread_count(uid, &mut conn)
}

pub async fn list_for_chat(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsListForChatParams,
) -> Result<ListChatThreadsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::get_chat_threads(
        uid,
        params.chat_id,
        params.query,
        &mut conn,
        &services.media,
        services.avatars.as_ref(),
    )
    .await
}

pub async fn list_participants(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsListParticipantsParams,
) -> Result<ListThreadParticipantsResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::get_thread_participants(
        uid,
        params.chat_id,
        params.thread_root_id,
        params.query,
        &mut conn,
        services.avatars.as_ref(),
    )
}

pub async fn mark_as_read(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsMarkAsReadParams,
) -> Result<ReadStateResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::mark_thread_read_in_chat(
        uid,
        params.chat_id,
        params.thread_root_id,
        params.body,
        &mut conn,
        services.unread_service.as_ref(),
        &services.ws_registry,
    )
}

pub async fn get_read_state(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsGetReadStateParams,
) -> Result<ReadStateResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::get_thread_read_state_in_chat(
        uid,
        params.chat_id,
        params.thread_root_id,
        &mut conn,
        services.unread_service.as_ref(),
    )
}

pub async fn get_subscription_status(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsGetSubscriptionStatusParams,
) -> Result<ThreadSubscriptionStatusResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::get_subscription_status(
        uid,
        params.chat_id,
        params.thread_root_id,
        &mut conn,
    )
}

pub async fn subscribe(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsSubscribeParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::subscribe_thread(
        uid,
        params.chat_id,
        params.thread_root_id,
        &mut conn,
        &services.ws_registry,
    )
}

pub async fn unsubscribe(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsUnsubscribeParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::unsubscribe_thread(
        uid,
        params.chat_id,
        params.thread_root_id,
        &mut conn,
        &services.ws_registry,
    )
}

pub async fn archive(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsArchiveParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::archive_thread(
        uid,
        params.chat_id,
        params.thread_root_id,
        &mut conn,
        &services.ws_registry,
    )
}

pub async fn unarchive(
    context: &RpcCallContext,
    services: &AppState,
    params: ThreadsUnarchiveParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    crate::features::threads::service::unarchive_thread(
        uid,
        params.chat_id,
        params.thread_root_id,
        &mut conn,
        &services.ws_registry,
    )
}

pub async fn list_topic_forward_sources(
    context: &RpcCallContext,
    services: &AppState,
    params: crate::dto::rpc::threads::ThreadsListForwardSourcesParams,
) -> Result<crate::dto::rpc::threads::ThreadsListForwardSourcesResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    let sources = crate::features::messages::forwarding::send::load_topic_sources(
        &mut conn,
        uid,
        params.chat_id,
        params.thread_root_id,
    )?;
    let messages = crate::features::messages::hydrate_messages(
        &mut conn,
        sources,
        &services.media,
        &services.avatars,
        uid,
        None,
        crate::features::messages::HydrationMode::ForwardSources,
    )
    .await?;
    Ok(crate::dto::rpc::threads::ThreadsListForwardSourcesResponse { messages })
}
