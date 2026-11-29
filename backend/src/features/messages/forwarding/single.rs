//! Single-message forwarding keeps message content, shared bundles and a flattened origin.

use std::collections::{HashMap, HashSet};

use diesel::prelude::*;
use serde::{Deserialize, Serialize};

use crate::db::schema::{attachments, message_attachments, messages};
use crate::dto::messages::{ForwardMessageBody, ForwardedFromInfo};
use crate::dto::rpc::messages::ForwardTarget;
use crate::errors::AppError;
use crate::features::messages::forwarding::bundles::{
    acquire_forward_retry_lock, load_forward_sources, source_placeholder,
};
use crate::features::messages::{
    attachment_previews, build_message_preview, build_sender,
    capture_forwarded_thread_reply_counts, extract_mention_uids, redact_forwarded_invite_preview,
    MessagePreviewInput, MessageWriter, PreparedForwardOrigin, PreparedMessageSend,
    MESSAGE_ID_CONFLICT,
};
use crate::infra::auth::user_provider::UserProfile;
use crate::infra::avatars::AvatarService;
use crate::infra::media::MediaStore;
use crate::models::{Attachment, GroupKind, Message, MessageType};

pub(crate) enum PreparedSingleForward {
    Existing(Box<Message>),
    New(Box<PreparedMessageSend>),
}

fn validate_retry(
    existing: &Message,
    uid: i32,
    destination_chat_id: i64,
    thread_id: Option<i64>,
    origin_id: i64,
    bundle_id: Option<i64>,
) -> Result<(), AppError> {
    if existing.sender_uid == uid
        && existing.chat_id == destination_chat_id
        && existing.reply_root_id == thread_id
        && existing.forwarded_from_message_id == Some(origin_id)
        && existing.forwarded_bundle_id == bundle_id
    {
        return Ok(());
    }
    Err(AppError::Conflict(MESSAGE_ID_CONFLICT))
}

impl MessageWriter {
    /// Must run inside the caller's send transaction, after destination authorization.
    /// Retries intentionally still require access to the selected source. Different
    /// copies of the same flattened origin are equivalent for this API.
    pub(crate) async fn prepare_single_forward(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        destination_chat_id: i64,
        destination_kind: GroupKind,
        source_message_id: i64,
        body: &ForwardMessageBody,
    ) -> Result<PreparedSingleForward, AppError> {
        acquire_forward_retry_lock(conn, &body.client_generated_id)?;
        // The shared source lock prevents an edit from replacing attachments during the copy.
        let source = load_forward_sources(conn, uid, body.source_chat_id, &[source_message_id])?
            .selected
            .pop()
            .ok_or(AppError::NotFound("Message not found"))?;
        let origin_id = source.forwarded_from_message_id.unwrap_or(source.id);
        if let Some(existing) = messages::table
            .filter(messages::client_generated_id.eq(&body.client_generated_id))
            .for_update()
            .select(Message::as_select())
            .first::<Message>(conn)
            .optional()?
        {
            if source.message_type == MessageType::Sticker
                && existing.message_type == MessageType::Sticker
                && existing.forwarded_from_message_id.is_none()
                && existing.sticker_id == source.sticker_id
                && existing.sender_uid == uid
                && existing.chat_id == destination_chat_id
                && existing.reply_root_id == body.thread_id
            {
                return Ok(PreparedSingleForward::Existing(Box::new(existing)));
            }
            validate_retry(
                &existing,
                uid,
                destination_chat_id,
                body.thread_id,
                origin_id,
                source.forwarded_bundle_id,
            )?;
            return Ok(PreparedSingleForward::Existing(Box::new(existing)));
        }

        let prepared = self
            .capture_single_forward(
                conn,
                uid,
                &ForwardTarget {
                    chat_id: destination_chat_id,
                    thread_id: body.thread_id,
                    client_generated_id: body.client_generated_id.clone(),
                },
                destination_kind,
                &source,
                body.allow_placeholders,
            )
            .await?;
        Ok(PreparedSingleForward::New(Box::new(prepared)))
    }

    /// Capture content while the source row is locked against edits and recalls.
    pub(in crate::features::messages) async fn capture_single_forward(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        target: &ForwardTarget,
        destination_kind: GroupKind,
        source: &Message,
        allow_pending_audio: bool,
    ) -> Result<PreparedMessageSend, AppError> {
        let media = &self.media;
        let avatars = &self.avatars;
        let origin_id = source.forwarded_from_message_id.unwrap_or(source.id);
        let placeholder = source_placeholder(source, allow_pending_audio)?;
        let thread_reply_counts =
            capture_forwarded_thread_reply_counts(conn, std::slice::from_ref(source))?;
        let mut metadata = placeholder
            .is_none()
            .then(|| crate::features::messages::snapshot_link_metadata(source))
            .flatten()
            .map(|metadata| {
                serde_json::to_value(metadata).expect("snapshot metadata is serializable")
            });
        let thread_reply_count = thread_reply_counts.get(&source.id).copied();
        let origin = capture_forward_origin(conn, media, avatars, uid, source).await?;
        let (quoted_origin, forward_origin) = match origin {
            Some(PreparedForwardOrigin::Resolved(info)) if info.original_reply_to.is_some() => {
                (Some(info), None)
            }
            other => (None, other),
        };
        if quoted_origin.is_some() || thread_reply_count.is_some() {
            let forward = ForwardMetadata {
                origin: quoted_origin,
                thread_reply_count,
            };
            metadata.get_or_insert_with(|| serde_json::json!({}))["forward"] =
                serde_json::to_value(forward).expect("forward metadata is serializable");
        }
        if let Some(reason) = placeholder {
            let prepared = PreparedMessageSend {
                system_kind: None,
                chat_id: target.chat_id,
                chat_kind: destination_kind,
                sender_uid: uid,
                message: Some(reason.as_str().to_owned()),
                metadata,
                message_type: MessageType::Placeholder,
                sticker_id: None,
                reply_to_id: None,
                reply_root_id: target.thread_id,
                client_generated_id: target.client_generated_id.clone(),
                attachments: crate::features::messages::PreparedAttachments::ForwardReferences(
                    vec![],
                ),
                publish_immediately: true,
                forwarded_from_message_id: Some(origin_id),
                forwarded_bundle_id: None,
                forwarded_preview: None,
                forward_origin,
            };
            return Ok(prepared);
        }

        let attachment_ids = message_attachments::table
            .filter(message_attachments::message_id.eq(source.id))
            .order(message_attachments::position.asc())
            .select(message_attachments::attachment_id)
            .load::<i64>(conn)?;
        let mut source_attachments = attachments::table
            .filter(attachments::id.eq_any(&attachment_ids))
            .order(attachments::id.asc())
            .for_share()
            .select(Attachment::as_select())
            .load::<Attachment>(conn)?;
        source_attachments
            .sort_unstable_by_key(|row| attachment_ids.iter().position(|id| *id == row.id));
        if source_attachments
            .iter()
            .any(|attachment| attachment.deleted_at.is_some())
        {
            return Err(AppError::BadRequest(
                "Messages with unavailable attachments cannot be forwarded",
            ));
        }
        let prepared = PreparedMessageSend {
            system_kind: None,
            chat_id: target.chat_id,
            chat_kind: destination_kind,
            sender_uid: uid,
            message: source.message.clone(),
            metadata,
            message_type: source.message_type.clone(),
            sticker_id: source.sticker_id,
            reply_to_id: None,
            reply_root_id: target.thread_id,
            client_generated_id: target.client_generated_id.clone(),
            attachments: crate::features::messages::PreparedAttachments::ForwardReferences(
                source_attachments,
            ),
            publish_immediately: true,
            forwarded_from_message_id: (source.message_type != MessageType::Sticker)
                .then_some(origin_id),
            // Bundles are immutable. Reuse the selected bundle without adding a nesting level;
            // the normal message hydrator loads its compact preview for the send response.
            forwarded_bundle_id: source.forwarded_bundle_id,
            forwarded_preview: None,
            forward_origin,
        };
        Ok(prepared)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ForwardMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<ForwardedFromInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_reply_count: Option<i64>,
}

async fn capture_forward_origin(
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
    uid: i32,
    source: &Message,
) -> Result<Option<PreparedForwardOrigin>, AppError> {
    if source.message_type == MessageType::Sticker {
        return Ok(None);
    }
    if let Some(origin) = frozen_origin(source) {
        return Ok(Some(PreparedForwardOrigin::Resolved(origin)));
    }
    if source.reply_to_id.is_none() && source.forwarded_from_message_id.is_none() {
        return Ok(Some(PreparedForwardOrigin::Source {
            chat_id: source.chat_id,
            message_id: source.id,
            sender_uid: source.sender_uid,
        }));
    }
    if source.message_type == MessageType::Forwarded {
        // A reforwarded card points at the first card, not the selected copy.
        return Ok(None);
    }
    // A pre-snapshot forward may still refer to an original that quoted another message.
    let attribution = Message {
        has_thread: false,
        has_reactions: false,
        message: None,
        ..source.clone()
    };
    let original = crate::features::messages::hydrate_messages(
        conn,
        vec![attribution],
        media,
        avatars,
        uid,
        None,
        crate::features::messages::HydrationMode::ForwardOrigin,
    )
    .await?
    .into_iter()
    .next()
    .ok_or(AppError::Internal("Failed to capture forward origin"))?;
    Ok(original
        .forwarded_from
        .or_else(|| {
            original.reply_to_message.map(|reply| ForwardedFromInfo {
                sender: original.sender,
                original_chat_id: original.chat_id,
                original_message_id: original.id,
                original_reply_to: Some(reply),
            })
        })
        .map(redact_invite_origin)
        .map(PreparedForwardOrigin::Resolved))
}

/// Loaded once for a page, including origins used by ordinary reply previews and
/// by the original reply context inside a forwarded message.
#[derive(Default)]
pub(crate) struct ForwardOrigins {
    frozen: HashMap<i64, ForwardedFromInfo>,
    originals: HashMap<i64, Message>,
    replies: HashMap<i64, Message>,
    reply_scopes: HashMap<i64, (i64, Option<i64>)>,
}

fn load_messages(
    conn: &mut PgConnection,
    ids: &HashSet<i64>,
) -> QueryResult<HashMap<i64, Message>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    messages::table
        .filter(messages::id.eq_any(ids))
        .select(Message::as_select())
        .load::<Message>(conn)
        .map(|rows| rows.into_iter().map(|row| (row.id, row)).collect())
}

impl ForwardOrigins {
    /// Lightweight previews only need attribution, without original replies.
    pub(crate) fn load_attribution<'a>(
        &mut self,
        conn: &mut PgConnection,
        sources: impl Iterator<Item = &'a Message>,
    ) -> QueryResult<()> {
        let mut ids = HashSet::new();
        for message in sources {
            if message.deleted_at.is_some()
                || message.message_type == MessageType::Sticker
                || self.frozen.contains_key(&message.id)
            {
                continue;
            }
            if let Some(origin) = frozen_origin(message) {
                self.frozen.insert(message.id, origin);
            } else if let Some(id) = message.forwarded_from_message_id {
                if !self.originals.contains_key(&id) {
                    ids.insert(id);
                }
            }
        }
        self.originals.extend(load_messages(conn, &ids)?);
        Ok(())
    }

    pub(crate) fn load<'a>(
        &mut self,
        conn: &mut PgConnection,
        displayed: &'a [Message],
        quoted: impl Iterator<Item = &'a Message>,
        include_reply_scopes: bool,
    ) -> QueryResult<()> {
        self.load_attribution(conn, displayed.iter().chain(quoted))?;
        let mut frozen_replies = HashSet::new();
        let mut reply_ids = HashSet::new();
        for message in displayed {
            if message.deleted_at.is_some() || message.message_type == MessageType::Sticker {
                continue;
            }
            if let Some(origin) = self.frozen.get(&message.id) {
                if include_reply_scopes && origin.original_chat_id == message.chat_id {
                    if let Some(reply) = origin
                        .original_reply_to
                        .as_deref()
                        .filter(|r| !r.is_deleted)
                    {
                        frozen_replies.insert(reply.id);
                    }
                }
            } else if let Some(reply_id) = message
                .forwarded_from_message_id
                .and_then(|id| self.originals.get(&id))
                .and_then(|original| original.reply_to_id)
            {
                reply_ids.insert(reply_id);
            }
        }
        let scope_ids: Vec<_> = frozen_replies.difference(&reply_ids).copied().collect();
        if !scope_ids.is_empty() {
            self.reply_scopes = messages::table
                .filter(messages::id.eq_any(scope_ids))
                .filter(messages::is_published.eq(true))
                .filter(messages::deleted_at.is_null())
                .select((messages::id, (messages::chat_id, messages::reply_root_id)))
                .load::<(i64, (i64, Option<i64>))>(conn)?
                .into_iter()
                .collect();
        }
        let mut replies = load_messages(conn, &reply_ids)?;
        replies.retain(|_, message| {
            message.is_published && !message.system_kind.is_some_and(|kind| kind.is_membership())
        });
        self.load_attribution(conn, replies.values())?;
        self.replies = replies;
        Ok(())
    }

    pub(crate) fn replies(&self) -> impl Iterator<Item = &Message> {
        self.replies.values()
    }

    pub(crate) fn can_jump_to_original_reply(
        &self,
        message: &Message,
        origin: &ForwardedFromInfo,
    ) -> bool {
        let Some(reply) = origin
            .original_reply_to
            .as_deref()
            .filter(|r| !r.is_deleted)
        else {
            return false;
        };
        let scope = self.reply_scopes.get(&reply.id).copied().or_else(|| {
            self.replies
                .get(&reply.id)
                .filter(|m| m.deleted_at.is_none())
                .map(|m| (m.chat_id, m.reply_root_id))
        });
        scope.is_some_and(|(chat_id, root)| {
            chat_id == message.chat_id
                && (root == message.reply_root_id || message.reply_root_id == Some(reply.id))
        })
    }

    pub(crate) fn collect_uids(&self, uids: &mut HashSet<i32>) {
        for message in self.originals.values().chain(self.replies.values()) {
            uids.insert(message.sender_uid);
        }
        for reply in self
            .replies
            .values()
            .filter(|reply| reply.deleted_at.is_none())
        {
            if let Some(text) = &reply.message {
                uids.extend(extract_mention_uids(text));
            }
        }
    }

    pub(crate) fn name_for(
        &self,
        message: &Message,
        profiles: &HashMap<i32, UserProfile>,
    ) -> Option<String> {
        if message.deleted_at.is_some() || message.message_type == MessageType::Sticker {
            return None;
        }
        if let Some(origin) = self.frozen.get(&message.id) {
            return origin.sender.name.clone();
        }
        let original = self.originals.get(&message.forwarded_from_message_id?)?;
        profiles.get(&original.sender_uid)?.username.clone()
    }

    pub(crate) fn info_for(
        &self,
        message: &Message,
        avatars: &HashMap<i32, Option<String>>,
        profiles: &HashMap<i32, UserProfile>,
        sticker_emojis: &HashMap<i64, String>,
        attachments: &HashMap<i64, Vec<Attachment>>,
    ) -> Option<ForwardedFromInfo> {
        if message.deleted_at.is_some() || message.message_type == MessageType::Sticker {
            return None;
        }
        if let Some(origin) = self.frozen.get(&message.id) {
            return Some(origin.clone());
        }
        let original = self.originals.get(&message.forwarded_from_message_id?)?;
        let original_reply_to = original
            .reply_to_id
            .and_then(|id| self.replies.get(&id))
            .filter(|reply| {
                reply.chat_id == original.chat_id
                    && crate::features::messages::reply_in_scope(
                        reply.id,
                        reply.reply_root_id,
                        original.reply_root_id,
                    )
            })
            .map(|reply| {
                Box::new(build_message_preview(
                    MessagePreviewInput {
                        metadata: reply
                            .metadata
                            .as_ref()
                            .and_then(crate::infra::link_previews::preview_metadata),
                        system_kind: reply.system_kind,
                        forwarded_from_name: self.name_for(reply, profiles),
                        id: reply.id,
                        client_generated_id: reply.client_generated_id.clone(),
                        created_at: reply.created_at,
                        sender: build_sender(reply.sender_uid, avatars, profiles),
                        message: reply.message.clone(),
                        message_type: reply.message_type.clone(),
                        sticker_id: reply.sticker_id,
                        attachments: attachment_previews(attachments, reply.id),
                        deleted_at: reply.deleted_at,
                        mention_source: reply.message.clone(),
                        mention_uids: None,
                    },
                    sticker_emojis,
                    avatars,
                    profiles,
                ))
            });
        Some(redact_invite_origin(ForwardedFromInfo {
            sender: build_sender(original.sender_uid, avatars, profiles),
            original_chat_id: original.chat_id,
            original_message_id: original.id,
            original_reply_to,
        }))
    }
}

fn redact_invite_origin(mut origin: ForwardedFromInfo) -> ForwardedFromInfo {
    if let Some(reply) = origin.original_reply_to.as_deref_mut() {
        redact_forwarded_invite_preview(reply);
    }
    origin
}

fn frozen_origin(message: &Message) -> Option<ForwardedFromInfo> {
    let origin = message.metadata.as_ref()?.pointer("/forward/origin")?;
    ForwardedFromInfo::deserialize(origin)
        .ok()
        .map(redact_invite_origin)
}

#[cfg(test)]
mod tests;
