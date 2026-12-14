use crate::errors::AppError;
use crate::features::media::attachments::dto::{
    AttachmentConfigResponse, ListChatAttachmentsResponse, UploadUrlResponse,
};
use crate::transport::rpc::dto::attachments::*;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list_for_chat(
    context: &RpcCallContext,
    services: &RpcServices,
    params: AttachmentsListForChatParams,
) -> Result<ListChatAttachmentsResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .attachments
        .list_for_chat(&mut conn, &actor, params.chat_id, params.query)
}

pub async fn create_upload_url(
    context: &RpcCallContext,
    services: &RpcServices,
    params: AttachmentsCreateUploadUrlParams,
) -> Result<UploadUrlResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .attachments
        .create_upload_url(&mut conn, &actor, params.body)
        .await
}

pub async fn get_config(
    context: &RpcCallContext,
    services: &RpcServices,
    _params: AttachmentsGetConfigParams,
) -> Result<AttachmentConfigResponse, AppError> {
    let actor = context.actor()?;
    Ok(services.attachments.config(&actor))
}
