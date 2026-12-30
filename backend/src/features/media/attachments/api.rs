use std::sync::Arc;

use diesel::PgConnection;

use super::dto::{
    AttachmentConfigResponse, ListChatAttachmentsQuery, ListChatAttachmentsResponse,
    UploadUrlRequest, UploadUrlResponse,
};
use super::{policy, service::Attachments};
use crate::errors::AppError;
use crate::features::authorization::{Actor, ChatMember};
use crate::features::identity::avatars::AvatarService;
use crate::features::media::storage::MediaStore;
use crate::features::messages::threads::operations::authorize_thread_in_chat;
use crate::utils::ids::IdGen;

pub struct AttachmentsApi {
    service: Attachments,
    max_file_size_bytes: i64,
}

impl AttachmentsApi {
    pub fn new(
        id_gen: Arc<IdGen>,
        storage: MediaStore,
        avatars: Arc<AvatarService>,
        max_file_size_bytes: i64,
    ) -> Self {
        Self {
            service: Attachments::new(id_gen, storage, avatars),
            max_file_size_bytes,
        }
    }

    pub fn config(&self, _actor: &Actor) -> AttachmentConfigResponse {
        AttachmentConfigResponse {
            max_file_size_bytes: self.max_file_size_bytes,
        }
    }

    /// Returns the signed URL and headers for a direct upload. The attachment
    /// record is created only after signing succeeds, before the client sends the file.
    pub async fn create_upload_url(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        payload: UploadUrlRequest,
    ) -> Result<UploadUrlResponse, AppError> {
        let (content_type, purpose) =
            policy::validate_upload_request(&payload, self.max_file_size_bytes)?;
        self.service
            .create_upload_url(conn, actor.uid(), payload, content_type, purpose)
            .await
    }

    pub async fn download_url(
        &self,
        conn: &mut PgConnection,
        id: i64,
        public_url: &str,
    ) -> Result<String, AppError> {
        self.service.download_url(conn, id, public_url).await
    }

    /// Lists attachments for a chat member, newest message first. A page can
    /// exceed the requested limit to keep each message's attachments together.
    pub fn list_for_chat(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        query: ListChatAttachmentsQuery,
    ) -> Result<ListChatAttachmentsResponse, AppError> {
        let limit = policy::page_limit(&query)?;
        let member = match query.thread_id {
            Some(root) => authorize_thread_in_chat(conn, chat_id, root, actor)?,
            None => ChatMember::authorize(conn, actor, chat_id)?,
        };
        self.service
            .list_for_chat(conn, member.chat_id(), query, limit)
    }
}
