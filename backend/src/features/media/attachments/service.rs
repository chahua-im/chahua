use super::{db, policy};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::{Duration, Utc};
use diesel::PgConnection;

use super::dto::{
    AttachmentUploadPurpose, ChatAttachmentResponse, ListChatAttachmentsQuery,
    ListChatAttachmentsResponse, UploadUrlRequest, UploadUrlResponse,
};
use crate::errors::AppError;
use crate::features::identity::avatars::AvatarService;
use crate::features::identity::user::lookup_user_profiles;
use crate::features::media::storage::{attachment_content_disposition, MediaStore};
use crate::features::messages::core::build_sender;
use crate::models::Attachment;
use crate::utils::ids::{self, IdGen};

pub(super) struct Attachments {
    id_gen: Arc<IdGen>,
    storage: MediaStore,
    avatars: Arc<AvatarService>,
}

impl Attachments {
    pub(super) fn new(
        id_gen: Arc<IdGen>,
        storage: MediaStore,
        avatars: Arc<AvatarService>,
    ) -> Self {
        Self {
            id_gen,
            storage,
            avatars,
        }
    }

    pub(super) async fn create_upload_url(
        &self,
        conn: &mut PgConnection,
        uploader_uid: i32,
        payload: UploadUrlRequest,
        content_type: mime::Mime,
        purpose: AttachmentUploadPurpose,
    ) -> Result<UploadUrlResponse, AppError> {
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
                uploader_uid: Some(uploader_uid),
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

    pub(super) async fn download_url(
        &self,
        conn: &mut PgConnection,
        id: i64,
        public_url: &str,
    ) -> Result<String, AppError> {
        // A download link requires the same public URL already shared with the
        // recipient (including snapshots). An attachment ID alone grants no access.
        let (key, filename) = db::download_source(conn, id)?
            .filter(|(key, _)| self.storage.public_url(key) == public_url)
            .ok_or(AppError::NotFound("Attachment not found"))?;
        self.storage.presign_download(&key, &filename).await
    }

    pub(super) fn list_for_chat(
        &self,
        conn: &mut PgConnection,
        chat_id: i64,
        query: ListChatAttachmentsQuery,
        limit: i64,
    ) -> Result<ListChatAttachmentsResponse, AppError> {
        let rows = db::load_attachment_messages(conn, chat_id, &query, limit)?;
        let (messages, has_more) = policy::select_page(rows, limit, query.after.is_some());
        let message_ids: Vec<_> = messages.iter().map(|row| row.message_id).collect();
        let attachments = db::load_matching_attachments(conn, &message_ids, query.kind)?;
        let (older_cursor, newer_cursor) =
            policy::attachment_cursors(&messages, has_more, query.before, query.after);

        let senders = query.include_sender.unwrap_or(true).then(|| {
            let sender_uids: Vec<_> = messages
                .iter()
                .map(|row| row.sender_uid)
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            let avatars = self.avatars.lookup(&sender_uids);
            let profiles = lookup_user_profiles(conn, &sender_uids).unwrap_or_default();
            (avatars, profiles)
        });
        let messages: HashMap<_, _> = messages
            .into_iter()
            .map(|row| (row.message_id, row))
            .collect();
        let mut response = Vec::with_capacity(attachments.len());
        for (message_id, position, spoilered, attachment) in attachments {
            let message = &messages[&message_id];
            response.push(ChatAttachmentResponse {
                id: attachment.id,
                spoilered,
                message_id,
                message_created_at: message.message_created_at,
                sender: senders
                    .as_ref()
                    .map(|(avatars, profiles)| build_sender(message.sender_uid, avatars, profiles)),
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
