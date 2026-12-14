use crate::errors::AppError;
use crate::transport::rpc::{RpcCallContext, RpcServices};
use crate::{
    features::messages::dto::ReactionDetailResponse,
    transport::rpc::dto::reactions::{
        ReactionsAddParams, ReactionsListParams, ReactionsRemoveParams,
    },
};

pub async fn list(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ReactionsListParams,
) -> Result<ReactionDetailResponse, AppError> {
    let ReactionsListParams {
        chat_id,
        message_id,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .get_reaction_details(&actor, chat_id, message_id, &mut conn)
}

pub async fn add(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ReactionsAddParams,
) -> Result<(), AppError> {
    let ReactionsAddParams {
        chat_id,
        message_id,
        emoji,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .put_reaction(&actor, chat_id, message_id, emoji, &mut conn)
}

pub async fn remove(
    context: &RpcCallContext,
    services: &RpcServices,
    params: ReactionsRemoveParams,
) -> Result<(), AppError> {
    let ReactionsRemoveParams {
        chat_id,
        message_id,
        emoji,
    } = params;
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .messages
        .delete_reaction(&actor, chat_id, message_id, emoji, &mut conn)
}
