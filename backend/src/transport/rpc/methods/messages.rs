use crate::errors::AppError;
use crate::transport::rpc::{RpcCallContext, RpcServices};
use crate::{
    features::messages::dto::{
        BulkDeletedPayload, FilteredSearchMessagesQuery, ForwardedMessagesResponse,
        ListMessagesResponse, MessageResponse, SearchMessagesResponse,
    },
    transport::rpc::dto::messages::{
        MessagesDeleteManyParams, MessagesDeleteParams, MessagesEditParams,
        MessagesForwardOneParams, MessagesForwardParams, MessagesGetParams,
        MessagesListForwardedBundleMessagesParams, MessagesListForwardedMessagesParams,
        MessagesListParams, MessagesSendInThreadParams, MessagesSendParams,
    },
};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesListParams,
) -> Result<ListMessagesResponse, AppError> {
    let MessagesListParams { chat_id, query } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .list(&actor, chat_id, query, &mut conn)
        .await
}

pub async fn send(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesSendParams,
) -> Result<MessageResponse, AppError> {
    let MessagesSendParams {
        chat_id,
        mark_read,
        body,
    } = params;
    let principal = context.principal()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .send(
            principal,
            chat_id,
            body,
            mark_read.unwrap_or(true),
            &mut conn,
            &services.metrics,
        )
        .await
}

pub async fn search(
    context: &RpcCallContext,
    services: &RpcServices,
    params: FilteredSearchMessagesQuery,
) -> Result<SearchMessagesResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .search_messages(&actor, params, &mut conn, &services.metrics)
        .await
}

pub async fn get(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesGetParams,
) -> Result<MessageResponse, AppError> {
    let MessagesGetParams {
        chat_id,
        message_id,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .get(&actor, chat_id, message_id, &mut conn)
        .await
}

pub async fn edit(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesEditParams,
) -> Result<MessageResponse, AppError> {
    let MessagesEditParams {
        chat_id,
        message_id,
        body,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .edit(&actor, chat_id, message_id, body, &mut conn)
        .await
}

pub async fn delete(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesDeleteParams,
) -> Result<(), AppError> {
    let MessagesDeleteParams {
        chat_id,
        message_id,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .delete(&actor, chat_id, message_id, &mut conn)
        .await
}

pub async fn delete_many(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesDeleteManyParams,
) -> Result<BulkDeletedPayload, AppError> {
    let MessagesDeleteManyParams { chat_id, body } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .delete_many(&actor, chat_id, body, &mut conn)
        .await
}

pub async fn forward(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesForwardParams,
) -> Result<MessageResponse, AppError> {
    let MessagesForwardParams { chat_id, body } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .forward(&actor, chat_id, body, &mut conn, &services.metrics)
        .await
}

pub async fn forward_one(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesForwardOneParams,
) -> Result<MessageResponse, AppError> {
    let MessagesForwardOneParams {
        chat_id,
        message_id,
        body,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .forward_one(
            &actor,
            chat_id,
            message_id,
            body,
            &mut conn,
            &services.metrics,
        )
        .await
}

pub async fn list_forwarded_messages(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesListForwardedMessagesParams,
) -> Result<ForwardedMessagesResponse, AppError> {
    let MessagesListForwardedMessagesParams {
        chat_id,
        message_id,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .list_forwarded_messages(&actor, chat_id, message_id, &mut conn)
}

pub async fn list_forwarded_bundle_messages(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesListForwardedBundleMessagesParams,
) -> Result<ForwardedMessagesResponse, AppError> {
    let MessagesListForwardedBundleMessagesParams {
        chat_id,
        message_id,
        bundle_id,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .list_forwarded_bundle_messages(&actor, chat_id, message_id, bundle_id, &mut conn)
}

pub async fn send_in_thread(
    context: &RpcCallContext,
    services: &RpcServices,
    params: MessagesSendInThreadParams,
) -> Result<MessageResponse, AppError> {
    let MessagesSendInThreadParams {
        chat_id,
        thread_id,
        mark_read,
        body,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .send_in_thread(
            &actor,
            chat_id,
            thread_id,
            body,
            mark_read.unwrap_or(true),
            &mut conn,
            &services.metrics,
        )
        .await
}

pub async fn preview_links(
    context: &RpcCallContext,
    services: &RpcServices,
    params: crate::transport::rpc::dto::messages::MessagesPreviewLinksParams,
) -> Result<Vec<crate::features::media::link_previews::dto::LinkPreviewResponse>, AppError> {
    let actor = context.actor()?;
    services
        .messages
        .preview_links(&services.db, &actor, params.chat_id, params.urls)
        .await
}

pub async fn send_forward(
    context: &RpcCallContext,
    services: &RpcServices,
    params: crate::features::messages::dto::forward::MessagesSendForwardParams,
) -> Result<crate::features::messages::dto::forward::SendForwardResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .send_forward(&mut conn, &actor, params, &services.metrics)
        .await
}
