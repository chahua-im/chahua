use crate::errors::AppError;
use crate::transport::rpc::{RpcCallContext, RpcServices};
use crate::{
    features::messages::dto::pins::{ListPinsResponse, PinResponse},
    transport::rpc::dto::pins::{
        PinsCreateForThreadParams, PinsCreateParams, PinsDeleteForThreadParams, PinsDeleteParams,
        PinsListForThreadParams, PinsListParams,
    },
};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PinsListParams,
) -> Result<ListPinsResponse, AppError> {
    let PinsListParams { chat_id } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .list_pins(&actor, chat_id, &mut conn)
        .await
}

pub async fn create(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PinsCreateParams,
) -> Result<PinResponse, AppError> {
    let PinsCreateParams { chat_id, body } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .create_pin(&actor, chat_id, body, &mut conn, &services.metrics)
        .await
}

pub async fn delete(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PinsDeleteParams,
) -> Result<(), AppError> {
    let PinsDeleteParams { chat_id, pin_id } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .delete_pin(&actor, chat_id, pin_id, &mut conn, &services.metrics)
        .await
}

pub async fn list_for_thread(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PinsListForThreadParams,
) -> Result<ListPinsResponse, AppError> {
    let PinsListForThreadParams {
        chat_id,
        thread_root_id,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .list_thread_pins(&actor, chat_id, thread_root_id, &mut conn)
        .await
}

pub async fn create_for_thread(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PinsCreateForThreadParams,
) -> Result<PinResponse, AppError> {
    let PinsCreateForThreadParams {
        chat_id,
        thread_root_id,
        body,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .create_thread_pin(
            &actor,
            chat_id,
            thread_root_id,
            body,
            &mut conn,
            &services.metrics,
        )
        .await
}

pub async fn delete_for_thread(
    context: &RpcCallContext,
    services: &RpcServices,
    params: PinsDeleteForThreadParams,
) -> Result<(), AppError> {
    let PinsDeleteForThreadParams {
        chat_id,
        thread_root_id,
        pin_id,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .delete_thread_pin(
            &actor,
            chat_id,
            thread_root_id,
            pin_id,
            &mut conn,
            &services.metrics,
        )
        .await
}

pub async fn reorder(
    context: &RpcCallContext,
    services: &RpcServices,
    params: crate::transport::rpc::dto::pins::PinsReorderParams,
) -> Result<crate::features::messages::dto::pins::PinOrderPayload, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .reorder_pins(&actor, params.chat_id, None, params.body, &mut conn)
}

pub async fn reorder_for_thread(
    context: &RpcCallContext,
    services: &RpcServices,
    params: crate::transport::rpc::dto::pins::PinsReorderForThreadParams,
) -> Result<crate::features::messages::dto::pins::PinOrderPayload, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.messages.reorder_pins(
        &actor,
        params.chat_id,
        Some(params.thread_root_id),
        params.body,
        &mut conn,
    )
}
