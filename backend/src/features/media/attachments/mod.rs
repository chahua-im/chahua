mod db;
pub mod dto;
mod policy;
pub mod snapshots;

#[cfg(test)]
mod dto_tests;
#[cfg(test)]
mod list_tests;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use diesel::PgConnection;

use self::dto::{
    AttachmentConfigResponse, AttachmentUploadPurpose, ChatAttachmentResponse,
    ListChatAttachmentsQuery, ListChatAttachmentsResponse, UploadUrlRequest, UploadUrlResponse,
};
use crate::errors::AppError;
use crate::features::chats::members::check_membership;
use crate::features::identity::avatars::AvatarService;
use crate::features::identity::user::lookup_user_profiles;
use crate::features::media::storage::{attachment_content_disposition, MediaStore};
use crate::features::messages::core::build_sender;
use crate::models::Attachment;
use crate::utils::ids::{self, IdGen};

#[derive(diesel::Queryable)]
struct AttachmentMessageRow {
    message_id: i64,
    sender_uid: i32,
    message_created_at: DateTime<Utc>,
}

pub struct Attachments {
    id_gen: Arc<IdGen>,
    storage: MediaStore,
    avatars: Arc<AvatarService>,
    max_file_size_bytes: i64,
}

impl Attachments {
    pub fn new(
        id_gen: Arc<IdGen>,
        storage: MediaStore,
        avatars: Arc<AvatarService>,
        max_file_size_bytes: i64,
    ) -> Self {
        Self {
            id_gen,
            storage,
            avatars,
            max_file_size_bytes,
        }
    }

    pub fn config(&self) -> AttachmentConfigResponse {
        AttachmentConfigResponse {
            max_file_size_bytes: self.max_file_size_bytes,
        }
    }

    /// Returns the signed URL and headers for a direct upload. The attachment
    /// record is created only after signing succeeds, before the client sends the file.
    pub async fn create_upload_url(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        payload: UploadUrlRequest,
    ) -> Result<UploadUrlResponse, AppError> {
        let (content_type, purpose) =
            policy::validate_upload_request(&payload, self.max_file_size_bytes)?;
        let id = ids::next_id(&self.id_gen).await.map_err(|error| {
            tracing::error!(?error, "next_id for attachment");
            AppError::Internal("Failed to generate ID")
        })?;
        let key = self
            .storage
            .attachment_key(&payload.filename, &uuid::Uuid::new_v4().to_string());
        // Legacy clients omit purpose and expect no signed disposition header.
        let disposition = (matches!(purpose, AttachmentUploadPurpose::File)
            && payload.purpose.is_some())
        .then(|| attachment_content_disposition(&payload.filename));
        let upload = self
            .storage
            .presign_upload(
                &key,
                content_type.as_ref(),
                payload.size,
                disposition.as_deref(),
                Duration::minutes(15),
            )
            .await?;

        db::insert(
            conn,
            &Attachment {
                id,
                uploader_uid: Some(uid),
                file_name: payload.filename,
                kind: content_type.to_string(),
                external_reference: key,
                size: payload.size,
                created_at: Utc::now(),
                deleted_at: None,
                width: payload.width,
                height: payload.height,
            },
        )?;

        Ok(UploadUrlResponse {
            attachment_id: id.to_string(),
            upload_url: upload.upload_url,
            upload_headers: upload.upload_headers,
        })
    }

    /// Lists attachments for a chat member, newest message first. A page can
    /// exceed the requested limit to keep each message's attachments together.
    pub fn list_for_chat(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        query: ListChatAttachmentsQuery,
    ) -> Result<ListChatAttachmentsResponse, AppError> {
        let limit = policy::page_limit(&query)?;
        check_membership(conn, chat_id, uid)?;
        let rows = db::load_attachment_messages(
            conn,
            chat_id,
            query.kind,
            limit,
            query.before,
            query.after,
        )?;
        let (messages, has_more) = policy::select_page(rows, limit, query.after.is_some());
        let message_ids: Vec<_> = messages.iter().map(|row| row.message_id).collect();
        let attachments = db::load_matching_attachments(conn, &message_ids, query.kind)?;
        let (older_cursor, newer_cursor) =
            policy::attachment_cursors(&messages, has_more, query.before, query.after);

        let sender_uids: Vec<_> = messages
            .iter()
            .map(|row| row.sender_uid)
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let avatars = self.avatars.lookup(&sender_uids);
        let profiles = lookup_user_profiles(conn, &sender_uids).unwrap_or_default();
        let messages: HashMap<_, _> = messages
            .into_iter()
            .map(|row| (row.message_id, row))
            .collect();
        let mut response = Vec::with_capacity(attachments.len());
        for (message_id, position, attachment) in attachments {
            let message = &messages[&message_id];
            response.push(ChatAttachmentResponse {
                id: attachment.id,
                message_id,
                message_created_at: message.message_created_at,
                sender: build_sender(message.sender_uid, &avatars, &profiles),
                url: self.storage.public_url(&attachment.external_reference),
                kind: attachment.kind,
                size: attachment.size,
                file_name: attachment.file_name,
                width: attachment.width,
                height: attachment.height,
                order: position,
            });
        }
        Ok(ListChatAttachmentsResponse {
            attachments: response,
            older_cursor,
            newer_cursor,
        })
    }
}
