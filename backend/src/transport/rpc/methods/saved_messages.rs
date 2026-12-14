use crate::errors::AppError;
use crate::transport::rpc::{RpcCallContext, RpcServices};
use crate::{
    features::{
        messages::dto::ForwardedMessagesResponse,
        saved_messages::dto::{ListSavedMessagesResponse, SavedMessageResponse},
    },
    transport::rpc::dto::saved_messages::{
        SavedMessagesDeleteByMessageParams, SavedMessagesDeleteParams,
        SavedMessagesListForChatParams, SavedMessagesListForwardedBundleMessagesParams,
        SavedMessagesListForwardedMessagesParams, SavedMessagesListParams, SavedMessagesSaveParams,
    },
};

pub async fn list_for_chat(
    context: &RpcCallContext,
    services: &RpcServices,
    params: SavedMessagesListForChatParams,
) -> Result<ListSavedMessagesResponse, AppError> {
    let SavedMessagesListForChatParams { chat_id, query } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .saved_messages
        .list_chat_saved_messages(&actor, chat_id, query, &mut conn)
}

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: SavedMessagesListParams,
) -> Result<ListSavedMessagesResponse, AppError> {
    let SavedMessagesListParams { query } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .saved_messages
        .list_saved_messages(&actor, query, &mut conn)
}

pub async fn save(
    context: &RpcCallContext,
    services: &RpcServices,
    params: SavedMessagesSaveParams,
) -> Result<SavedMessageResponse, AppError> {
    let SavedMessagesSaveParams { message_id } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .saved_messages
        .put_saved_message(&actor, message_id, &mut conn)
        .await
}

pub async fn delete_by_message(
    context: &RpcCallContext,
    services: &RpcServices,
    params: SavedMessagesDeleteByMessageParams,
) -> Result<(), AppError> {
    let SavedMessagesDeleteByMessageParams { message_id } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .saved_messages
        .delete_saved_message_by_original(&actor, message_id, &mut conn)
}

pub async fn delete(
    context: &RpcCallContext,
    services: &RpcServices,
    params: SavedMessagesDeleteParams,
) -> Result<(), AppError> {
    let SavedMessagesDeleteParams { saved_message_id } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .saved_messages
        .delete_saved_message_by_id(&actor, saved_message_id, &mut conn)
}

pub async fn list_forwarded_messages(
    context: &RpcCallContext,
    services: &RpcServices,
    params: SavedMessagesListForwardedMessagesParams,
) -> Result<ForwardedMessagesResponse, AppError> {
    let SavedMessagesListForwardedMessagesParams { saved_message_id } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .saved_messages
        .get_saved_forwarded_messages(&actor, saved_message_id, &mut conn)
}

pub async fn list_forwarded_bundle_messages(
    context: &RpcCallContext,
    services: &RpcServices,
    params: SavedMessagesListForwardedBundleMessagesParams,
) -> Result<ForwardedMessagesResponse, AppError> {
    let SavedMessagesListForwardedBundleMessagesParams {
        saved_message_id,
        bundle_id,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.saved_messages.get_saved_forwarded_bundle_messages(
        &actor,
        saved_message_id,
        bundle_id,
        &mut conn,
    )
}
