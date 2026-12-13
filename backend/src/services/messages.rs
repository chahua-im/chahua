//! Message domain: composition rules, sending, previews and response hydration.
//!
//! Handlers own HTTP concerns and delegate here, so background services never
//! need to reach into a handler module for message logic.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgConnection;

use super::message_previews::load_message_previews;

use crate::{
    dto::{
        attachments::{AttachmentResponse, AttachmentSnapshot},
        conversations::{AdvanceReadResponse, ConversationRef},
        messages::{
            ForwardedBundlePayloadItem, ForwardedBundleRefSnapshot, ForwardedFromInfo,
            ForwardedMessagePreviewResponse, ForwardedMessagePreviewSnapshot,
            ForwardedMessageResponse, ForwardedMessageSnapshot, ForwardedMessagesPreviewResponse,
            ForwardedMessagesPreviewSnapshot, ForwardedMessagesResponse, ForwardedReplyResponse,
            ForwardedReplySnapshot, ForwardedStickerSnapshot, ForwardedStickerSnapshotDetails,
            MentionInfo, MessagePreview, MessagePreviewAttachment, MessagePreviewSticker,
            MessageResponse, ReactionReactor, ReactionSummary, ThreadInfo,
        },
        stickers::{StickerMediaResponse, StickerSummary},
        users::User,
        ws::{NotificationPayload, NotificationType, ServerWsMessage},
    },
    errors::AppError,
    metrics::Metrics,
    models::{
        Attachment, ForwardPlaceholder, ForwardedBundle, GroupKind, GroupRole, Media, MentionKind,
        Message, MessageAttachment, MessageMention, MessageType, NewMessage, SpeakingMode, Sticker,
        TranscodeStatus,
    },
    schema::{
        attachments, forwarded_bundles, group_membership, groups, media, message_attachments,
        message_mentions, message_reactions, messages as messages_schema, stickers,
        thread_user_states, user_favorite_stickers,
    },
    services::{
        avatars::AvatarService,
        chat,
        media::MediaStore,
        push::{PushJob, PushMessagePreview, PushMessagePreviewSticker, PushService},
        read_receipts,
        social::{self, DmSendAuthorizationError},
        speaking::{self, SpeakingAction},
        threads,
        unread::{advance, publication},
        user::{lookup_user_profiles, lookup_usernames, UserProfile},
        ws_registry::ConnectionRegistry,
    },
    utils::{
        ids::{self, IdGen},
        transaction::AsyncTransaction,
    },
};

// ---------------------------------------------------------------------------
// Mention extraction
// ---------------------------------------------------------------------------

fn parse_mention_token(text: &str, start: usize) -> Option<(i32, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'@') || bytes.get(start + 1) != Some(&b'[') {
        return None;
    }

    let rest = text.get(start + 2..)?;
    let close = rest.find(']')?;
    let inner = &rest[..close];
    let uid = inner.strip_prefix("uid:")?.parse::<i32>().ok()?;

    Some((uid, start + 2 + close + 1))
}

/// Extract `@[uid:<N>]` tokens from a message string.
pub fn extract_mention_uids(text: &str) -> Vec<i32> {
    let mut uids = Vec::new();

    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if let Some((uid, next)) = parse_mention_token(text, i) {
            if !uids.contains(&uid) {
                uids.push(uid);
            }
            i = next;
            continue;
        }
        i += 1;
    }

    uids
}

// ---------------------------------------------------------------------------
// Send request/result types
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub enum PreparedAttachments {
    Uploads(Vec<i64>),
    ForwardReferences(Vec<Attachment>),
}

impl Default for PreparedAttachments {
    fn default() -> Self {
        Self::Uploads(Vec::new())
    }
}

impl PreparedAttachments {
    fn is_empty(&self) -> bool {
        match self {
            Self::Uploads(ids) => ids.is_empty(),
            Self::ForwardReferences(rows) => rows.is_empty(),
        }
    }

    #[cfg(test)]
    pub(super) fn forward_references(&self) -> &[Attachment] {
        match self {
            Self::ForwardReferences(rows) => rows,
            Self::Uploads(_) => &[],
        }
    }
}

#[derive(Clone)]
pub(crate) enum PreparedForwardOrigin {
    Source {
        chat_id: i64,
        message_id: i64,
        sender_uid: i32,
    },
    Resolved(ForwardedFromInfo),
}

#[derive(Clone)]
pub struct PreparedMessageSend {
    pub system_kind: Option<crate::models::SystemMessageKind>,
    pub forwarded_from_message_id: Option<i64>,
    pub chat_id: i64,
    pub chat_kind: GroupKind,
    pub sender_uid: i32,
    pub message: Option<String>,
    pub metadata: Option<serde_json::Value>,
    pub message_type: MessageType,
    pub sticker_id: Option<i64>,
    pub reply_to_id: Option<i64>,
    pub reply_root_id: Option<i64>,
    pub client_generated_id: String,
    pub attachments: PreparedAttachments,
    pub publish_immediately: bool,
    pub forwarded_bundle_id: Option<i64>,
    pub forwarded_preview: Option<ForwardedMessagesPreviewSnapshot>,
    pub(crate) forward_origin: Option<PreparedForwardOrigin>,
}

/// Authorization failures for a user-originated message send.
#[derive(Debug)]
pub enum MessageSendAuthorizationError {
    NotChatMember,
    ThreadRootNotFound,
    ThreadRootNotText,
    InvalidDmParticipants,
    GroupChatWriteRestricted,
    SpeakingRestricted(SpeakingMode),
    DirectMessage(DmSendAuthorizationError),
    Database(diesel::result::Error),
}

impl From<diesel::result::Error> for MessageSendAuthorizationError {
    fn from(error: diesel::result::Error) -> Self {
        Self::Database(error)
    }
}

impl From<DmSendAuthorizationError> for MessageSendAuthorizationError {
    fn from(error: DmSendAuthorizationError) -> Self {
        Self::DirectMessage(error)
    }
}

impl From<MessageSendAuthorizationError> for AppError {
    fn from(error: MessageSendAuthorizationError) -> Self {
        match error {
            MessageSendAuthorizationError::NotChatMember => {
                AppError::Forbidden("Not a member of this chat")
            }
            MessageSendAuthorizationError::ThreadRootNotFound => {
                AppError::NotFound("Thread root message not found")
            }
            MessageSendAuthorizationError::ThreadRootNotText => {
                AppError::BadRequest("Threads can only be created on text messages")
            }
            MessageSendAuthorizationError::InvalidDmParticipants => {
                // The caller is a member of a DM row but matches neither
                // dm_uid (e.g. a zombie membership); that is a forbidden
                // participant, not a server fault.
                AppError::Forbidden("Not a participant of this chat")
            }
            MessageSendAuthorizationError::GroupChatWriteRestricted => {
                AppError::GroupChatWriteRestricted
            }
            MessageSendAuthorizationError::SpeakingRestricted(mode) => {
                AppError::SpeakingRestricted(mode)
            }
            MessageSendAuthorizationError::DirectMessage(error) => AppError::from(error),
            MessageSendAuthorizationError::Database(error) => AppError::from(error),
        }
    }
}

/// Target context established by [`authorize_message_send`].
pub struct AuthorizedMessageTarget {
    pub kind: GroupKind,
    pub thread_root: Option<Message>,
    sender_role: GroupRole,
}

pub struct SendMessageResult {
    pub inserted_message: Message,
    pub response: MessageResponse,
    pub member_uids: Vec<i32>,
    pub side_effects: PendingSideEffects,
}

pub enum SendMessageOutcome {
    Created(Box<SendMessageResult>),
    Duplicate(Box<MessageResponse>),
}

#[must_use = "side effects must be fired via .fire()"]
pub struct PendingSideEffects {
    pub ws_msg: std::sync::Arc<ServerWsMessage>,
    pub broadcast_uids: Vec<i32>,
    pub push_job: Option<PushJob>,
    pub notifications: Vec<(i32, std::sync::Arc<ServerWsMessage>)>,
}

impl PendingSideEffects {
    /// Fire WS broadcast and push notification. Call after transaction commit.
    pub fn fire(self, ws_registry: &Arc<ConnectionRegistry>, push_service: &Arc<PushService>) {
        ws_registry.broadcast_to_uids(&self.broadcast_uids, self.ws_msg);
        if let Some(job) = self.push_job {
            push_service.enqueue(job);
        }
        // The send path clones one payload Arc for every mentioned member; group
        // adjacent equal payloads so each broadcast goes out in a single registry
        // pass instead of one call per user.
        let mut batched: Vec<(std::sync::Arc<ServerWsMessage>, Vec<i32>)> = Vec::new();
        for (uid, msg) in self.notifications {
            match batched.last_mut() {
                Some((last_msg, last_uids)) if std::sync::Arc::ptr_eq(last_msg, &msg) => {
                    last_uids.push(uid);
                }
                _ => batched.push((msg, vec![uid])),
            }
        }
        for (msg, uids) in batched {
            ws_registry.broadcast_to_uids(&uids, msg);
        }
    }
}

pub struct SendPreparedMessageDeps<'a> {
    pub id_gen: &'a Arc<IdGen>,
    pub media: &'a MediaStore,
    pub avatars: &'a Arc<AvatarService>,
    pub metrics: &'a Arc<Metrics>,
}

// ---------------------------------------------------------------------------
// Shared helper functions
// ---------------------------------------------------------------------------

pub fn load_username_by_uid(conn: &mut PgConnection, uid: i32) -> QueryResult<Option<String>> {
    lookup_usernames(conn, &[uid]).map(|mut names| names.remove(&uid))
}

pub fn load_usernames_by_uids(
    conn: &mut PgConnection,
    uids: &[i32],
) -> std::collections::HashMap<i32, Option<String>> {
    lookup_usernames(conn, uids)
        .unwrap_or_default()
        .into_iter()
        .map(|(uid, name)| (uid, Some(name)))
        .collect()
}

fn load_reply_messages(conn: &mut PgConnection, reply_ids: &[i64]) -> QueryResult<Vec<Message>> {
    if reply_ids.is_empty() {
        return Ok(Vec::new());
    }

    messages_schema::table
        .filter(messages_schema::id.eq_any(reply_ids))
        .filter(messages_schema::is_published.eq(true))
        .select(Message::as_select())
        .load::<Message>(conn)
}

fn validate_reply_target(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_id: Option<i64>,
    reply_to_id: i64,
) -> Result<(), AppError> {
    let reply_msg = messages_schema::table
        .filter(messages_schema::id.eq(reply_to_id))
        .filter(messages_schema::chat_id.eq(chat_id))
        .filter(messages_schema::is_published.eq(true))
        .select((messages_schema::reply_root_id, messages_schema::system_kind))
        .first::<(Option<i64>, Option<crate::models::SystemMessageKind>)>(conn)
        .optional()?;

    let Some((reply_root_id, system_kind)) = reply_msg else {
        return Err(AppError::NotFound("Reply target message not found"));
    };

    if system_kind.is_some_and(|kind| kind.is_membership()) {
        return Err(AppError::BadRequest("Cannot reply to membership messages"));
    }
    if !reply_in_scope(reply_to_id, reply_root_id, thread_id) {
        return Err(AppError::NotFound("Reply target message not found"));
    }

    Ok(())
}

fn load_sticker_rows(
    conn: &mut PgConnection,
    sticker_ids: &[i64],
) -> QueryResult<std::collections::HashMap<i64, (Sticker, Media)>> {
    if sticker_ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }

    stickers::table
        .inner_join(media::table)
        .filter(stickers::id.eq_any(sticker_ids))
        .select((Sticker::as_select(), Media::as_select()))
        .load::<(Sticker, Media)>(conn)
        .map(|rows| {
            rows.into_iter()
                .map(|(sticker, media_row)| (sticker.id, (sticker, media_row)))
                .collect()
        })
}

fn load_favorited_sticker_ids(
    conn: &mut PgConnection,
    uid: i32,
    sticker_ids: &[i64],
) -> QueryResult<std::collections::HashSet<i64>> {
    if sticker_ids.is_empty() {
        return Ok(std::collections::HashSet::new());
    }

    user_favorite_stickers::table
        .filter(user_favorite_stickers::uid.eq(uid))
        .filter(user_favorite_stickers::sticker_id.eq_any(sticker_ids))
        .select(user_favorite_stickers::sticker_id)
        .load::<i64>(conn)
        .map(|rows| rows.into_iter().collect())
}

fn build_message_sticker_response(
    media: &crate::services::media::MediaStore,
    sticker: &Sticker,
    media_row: &Media,
    is_favorited: bool,
) -> StickerSummary {
    StickerSummary {
        id: sticker.id,
        emoji: sticker.emoji.clone(),
        name: sticker.name.clone(),
        description: sticker.description.clone(),
        created_at: sticker.created_at,
        is_favorited,
        media: StickerMediaResponse {
            id: media_row.id,
            url: media.public_url(&media_row.storage_key),
            content_type: media_row.content_type.clone(),
            size: media_row.size,
            width: media_row.width,
            height: media_row.height,
        },
    }
}

pub fn build_sender(
    uid: i32,
    user_avatars: &std::collections::HashMap<i32, Option<String>>,
    user_profiles: &std::collections::HashMap<i32, UserProfile>,
) -> User {
    let profile = user_profiles.get(&uid);

    User {
        uid,
        avatar_url: user_avatars.get(&uid).cloned().flatten(),
        name: profile.and_then(|profile| profile.username.clone()),
        gender: profile.map(|profile| profile.gender).unwrap_or(0),
        user_group: profile.and_then(|profile| profile.user_group.clone()),
    }
}

pub fn build_mention_info(
    uid: i32,
    user_avatars: &std::collections::HashMap<i32, Option<String>>,
    user_profiles: &std::collections::HashMap<i32, UserProfile>,
) -> MentionInfo {
    let profile = user_profiles.get(&uid);
    MentionInfo {
        uid,
        username: profile.and_then(|p| p.username.clone()),
        avatar_url: user_avatars.get(&uid).cloned().flatten(),
        gender: profile.map(|p| p.gender).unwrap_or(0),
        user_group: profile.and_then(|p| p.user_group.clone()),
    }
}

pub(crate) fn attachment_previews(
    map: &std::collections::HashMap<i64, Vec<Attachment>>,
    message_id: i64,
) -> Vec<MessagePreviewAttachment> {
    map.get(&message_id)
        .map(|atts| {
            atts.iter()
                .map(|a| MessagePreviewAttachment {
                    kind: a.kind.clone(),
                })
                .collect()
        })
        .unwrap_or_default()
}

pub struct MessagePreviewInput {
    pub metadata: Option<crate::dto::link_previews::MessageMetadataResponse>,
    pub system_kind: Option<crate::models::SystemMessageKind>,
    pub forwarded_from_name: Option<String>,
    pub id: i64,
    pub client_generated_id: String,
    pub created_at: DateTime<Utc>,
    pub sender: User,
    pub message: Option<String>,
    pub message_type: MessageType,
    pub sticker_id: Option<i64>,
    pub attachments: Vec<MessagePreviewAttachment>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub mention_source: Option<String>,
    pub mention_uids: Option<Vec<i32>>,
}

pub fn build_message_preview(
    input: MessagePreviewInput,
    sticker_emoji_map: &std::collections::HashMap<i64, String>,
    user_avatars: &std::collections::HashMap<i32, Option<String>>,
    user_profiles: &std::collections::HashMap<i32, UserProfile>,
) -> MessagePreview {
    let MessagePreviewInput {
        metadata,
        system_kind,
        forwarded_from_name,
        id,
        client_generated_id,
        created_at,
        sender,
        message,
        message_type,
        sticker_id,
        attachments,
        deleted_at,
        mention_source,
        mention_uids,
    } = input;
    let is_deleted = deleted_at.is_some();
    let sticker_emoji = sticker_id.and_then(|sid| sticker_emoji_map.get(&sid).cloned());
    let (message, system_links) = super::system_messages::decode(&message_type, message);
    MessagePreview {
        pin_target_preview: None,
        metadata: metadata.filter(|_| !is_deleted),
        system_kind,
        system_links: system_links.filter(|_| !is_deleted),
        forwarded_from_name: forwarded_from_name.filter(|_| !is_deleted),
        id,
        client_generated_id,
        created_at,
        sender,
        message: if is_deleted { None } else { message },
        message_type,
        sticker: sticker_emoji
            .filter(|_| !is_deleted)
            .map(|emoji| MessagePreviewSticker { emoji }),
        attachments: if is_deleted { vec![] } else { attachments },
        is_deleted,
        mentions: mention_source
            .filter(|_| !is_deleted)
            .map(|text| {
                extract_mention_uids(&text)
                    .into_iter()
                    .map(|uid| build_mention_info(uid, user_avatars, user_profiles))
                    .collect()
            })
            .or_else(|| {
                mention_uids.map(|uids| {
                    uids.into_iter()
                        .map(|uid| build_mention_info(uid, user_avatars, user_profiles))
                        .collect()
                })
            })
            .unwrap_or_default(),
    }
}

pub(super) fn reply_in_scope(
    reply_id: i64,
    reply_root_id: Option<i64>,
    thread_id: Option<i64>,
) -> bool {
    match thread_id {
        Some(root) => reply_id == root || reply_root_id == Some(root),
        None => reply_root_id.is_none(),
    }
}

#[cfg(test)]
pub fn message_is_visible_in_thread_scope(message: &Message, thread_root_id: i64) -> bool {
    if !message.is_published {
        return false;
    }

    if message.id == thread_root_id {
        return message.reply_root_id.is_none() && message.has_thread;
    }

    message.reply_root_id == Some(thread_root_id) && message.deleted_at.is_none()
}

pub fn redact_deleted_message_response(response: &mut MessageResponse) {
    if !response.is_deleted {
        return;
    }

    response.message = None;
    response.metadata = None;
    response.system_links = None;
    response.pin_target_preview = None;
    response.sticker = None;
    response.has_attachments = false;
    response.attachments.clear();
    response.reactions.clear();
    response.mentions.clear();
    response.forwarded_preview = None;
    response.forwarded_from = None;
    response.forwarded_thread_reply_count = None;
    response.can_jump_to_original_reply = None;
}

pub const FORWARDED_PREVIEW_LIMIT: usize = 3;

pub(super) fn redact_forwarded_invite_preview(preview: &mut MessagePreview) {
    if preview.message_type == MessageType::Invite {
        preview.message_type = MessageType::Placeholder;
        preview.message =
            (!preview.is_deleted).then(|| ForwardPlaceholder::GroupInvite.as_str().into());
        preview.metadata = None;
        preview.sticker = None;
        preview.attachments.clear();
        preview.mentions.clear();
    }
}

/// Store internal links by ID and freeze visible external quotes in a single batch.
fn capture_forwarded_replies(
    conn: &mut PgConnection,
    sources: &[Message],
    mut targets: Vec<Message>,
) -> HashMap<i64, ForwardedReplySnapshot> {
    let selected: HashSet<_> = sources.iter().map(|m| m.id).collect();
    let mut replies = HashMap::new();
    let mut external: HashMap<i64, Vec<&Message>> = HashMap::new();
    for source in sources {
        if let Some(id) = source.reply_to_id {
            let reply = if selected.contains(&id) {
                ForwardedReplySnapshot::Internal {
                    original_message_id: id,
                }
            } else {
                external.entry(id).or_default().push(source);
                ForwardedReplySnapshot::External { preview: None }
            };
            replies.insert(source.id, reply);
        }
    }
    targets.retain(|target| {
        if target.system_kind.is_some_and(|kind| kind.is_membership()) {
            return false;
        }
        let sources = external
            .get_mut(&target.id)
            .expect("requested reply target");
        sources.retain(|source| {
            target.chat_id == source.chat_id
                && reply_in_scope(target.id, target.reply_root_id, source.reply_root_id)
        });
        !sources.is_empty()
    });
    for (id, mut preview) in load_message_previews(conn, targets, None, |m| m.id) {
        redact_forwarded_invite_preview(&mut preview);
        for source in &external[&id] {
            replies.insert(
                source.id,
                ForwardedReplySnapshot::External {
                    preview: Some(Box::new(preview.clone())),
                },
            );
        }
    }
    replies
}

fn forwarded_bundle_item_original_message_id(item: &ForwardedBundlePayloadItem) -> i64 {
    match item {
        ForwardedBundlePayloadItem::MessageSnapshot { snapshot } => snapshot.original_message_id,
        ForwardedBundlePayloadItem::ForwardedBundleRef { bundle_ref } => {
            bundle_ref.original_message_id
        }
    }
}

fn load_forwarded_sticker_snapshots(
    conn: &mut PgConnection,
    sources: &[&Message],
) -> QueryResult<HashMap<i64, ForwardedStickerSnapshot>> {
    let ids: Vec<_> = sources.iter().filter_map(|m| m.sticker_id).collect();
    Ok(load_sticker_rows(conn, &ids)?
        .into_iter()
        .map(|(id, (sticker, media))| {
            (
                id,
                ForwardedStickerSnapshot {
                    id,
                    details: Some(ForwardedStickerSnapshotDetails {
                        media_id: media.id,
                        media_storage_key: media.storage_key,
                        emoji: sticker.emoji,
                        name: sticker.name,
                        description: sticker.description,
                        created_at: sticker.created_at,
                        content_type: media.content_type,
                        size: media.size,
                        width: media.width,
                        height: media.height,
                    }),
                },
            )
        })
        .collect())
}

fn load_forwarded_attachment_snapshots(
    conn: &mut PgConnection,
    source_messages: &[&Message],
) -> Result<std::collections::HashMap<i64, Vec<Attachment>>, AppError> {
    let message_ids: Vec<i64> = source_messages
        .iter()
        .filter(|m| m.has_attachments)
        .map(|m| m.id)
        .collect();
    if message_ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }

    let attachments: Vec<(i64, Attachment)> = message_attachments::table
        .inner_join(attachments::table)
        .filter(message_attachments::message_id.eq_any(message_ids))
        .order((
            message_attachments::message_id.asc(),
            message_attachments::position.asc(),
        ))
        .select((message_attachments::message_id, Attachment::as_select()))
        .load(conn)?;

    let mut by_message_id = std::collections::HashMap::new();
    for (message_id, attachment) in attachments {
        by_message_id
            .entry(message_id)
            .or_insert_with(Vec::new)
            .push(attachment);
    }
    Ok(by_message_id)
}

pub(crate) fn snapshot_link_metadata(
    message: &Message,
) -> Option<crate::dto::link_previews::StoredMessageMetadata> {
    let metadata = message.metadata.as_ref()?;
    match crate::services::link_previews::snapshot_metadata(metadata)
        .and_then(|snapshot| snapshot.map(serde_json::from_value).transpose())
    {
        Ok(snapshot) => snapshot,
        Err(_) => {
            tracing::warn!(
                message_id = message.id,
                "invalid link preview metadata in snapshot source"
            );
            None
        }
    }
}

fn load_thread_reply_counts<'a>(
    conn: &mut PgConnection,
    messages: impl IntoIterator<Item = &'a Message>,
) -> QueryResult<HashMap<i64, i64>> {
    use crate::schema::thread_meta::dsl as t;
    let roots: Vec<_> = messages
        .into_iter()
        .filter(|message| message.has_thread)
        .collect();
    if roots.is_empty() {
        return Ok(HashMap::new());
    }
    let chats: std::collections::HashSet<_> = roots.iter().map(|m| m.chat_id).collect();
    Ok(t::thread_meta
        .filter(t::chat_id.eq_any(chats))
        .filter(t::thread_root_id.eq_any(roots.iter().map(|m| m.id)))
        .filter(t::reply_count.gt(0))
        .select((t::thread_root_id, t::reply_count))
        .load::<(i64, i64)>(conn)?
        .into_iter()
        .collect())
}

fn stored_forwarded_thread_reply_count(message: &Message) -> Option<i64> {
    message
        .metadata
        .as_ref()?
        .pointer("/forward/threadReplyCount")?
        .as_i64()
}

pub(super) fn capture_forwarded_thread_reply_counts(
    conn: &mut PgConnection,
    sources: &[Message],
) -> QueryResult<HashMap<i64, i64>> {
    let frozen: HashMap<_, _> = sources
        .iter()
        .filter_map(|source| {
            stored_forwarded_thread_reply_count(source).map(|count| (source.id, count))
        })
        .collect();
    let mut counts =
        load_thread_reply_counts(conn, sources.iter().filter(|m| !frozen.contains_key(&m.id)))?;
    counts.extend(frozen);
    Ok(counts)
}

fn build_forwarded_message_snapshot(
    source_message: &Message,
    attachments: Vec<Attachment>,
    sticker_snapshots: &HashMap<i64, ForwardedStickerSnapshot>,
    reply: Option<ForwardedReplySnapshot>,
    forwarded_thread_reply_count: Option<i64>,
) -> Result<ForwardedMessageSnapshot, AppError> {
    if attachments
        .iter()
        .any(|attachment| attachment.deleted_at.is_some())
    {
        return Err(AppError::BadRequest(
            "Messages with unavailable attachments cannot be forwarded",
        ));
    }
    let sticker = source_message
        .sticker_id
        .map(|sticker_id| {
            sticker_snapshots
                .get(&sticker_id)
                .cloned()
                .ok_or(AppError::Internal("Forwarded sticker snapshot missing"))
        })
        .transpose()?;

    Ok(ForwardedMessageSnapshot {
        forwarded_thread_reply_count,
        original_message_id: source_message.id,
        original_chat_id: source_message.chat_id,
        message: source_message.message.clone(),
        message_type: source_message.message_type.clone(),
        sender_uid: source_message.sender_uid,
        original_created_at: source_message.created_at,
        sticker,
        reply,
        attachments: attachments
            .into_iter()
            .map(|attachment| AttachmentSnapshot { id: attachment.id })
            .collect(),
        metadata: snapshot_link_metadata(source_message).map(Box::new),
        mention_uids: source_message
            .message
            .as_deref()
            .map(extract_mention_uids)
            .unwrap_or_default(),
    })
}

fn build_forwarded_bundle_ref_snapshot(
    source_message: &Message,
    referenced_bundle_previews: &std::collections::HashMap<i64, ForwardedMessagesPreviewSnapshot>,
    reply: Option<ForwardedReplySnapshot>,
    forwarded_thread_reply_count: Option<i64>,
) -> Result<ForwardedBundleRefSnapshot, AppError> {
    let forwarded_bundle_id = source_message
        .forwarded_bundle_id
        .ok_or(AppError::BadRequest(
            "Forwarded source message has no bundle",
        ))?;
    let preview = referenced_bundle_previews
        .get(&forwarded_bundle_id)
        .cloned()
        .ok_or(AppError::BadRequest("Forwarded source bundle not found"))?;

    Ok(ForwardedBundleRefSnapshot {
        forwarded_thread_reply_count,
        original_message_id: source_message.id,
        original_chat_id: source_message.chat_id,
        forwarded_bundle_id,
        message: source_message.message.clone(),
        message_type: source_message.message_type.clone(),
        sender_uid: source_message.sender_uid,
        original_created_at: source_message.created_at,
        reply,
        preview,
    })
}

/// Capture the immutable, durable forwarding payload directly from message rows.
///
/// Capture selected items from their rows and retain only the display summary
/// of visible replies outside the bundle.
pub(super) fn capture_forwarded_bundle_items(
    conn: &mut PgConnection,
    sources: super::forwarding::ForwardSources,
    permits: impl Fn(i64, ForwardPlaceholder) -> bool,
) -> Result<
    (
        Vec<ForwardedBundlePayloadItem>,
        Vec<ForwardedMessagePreviewSnapshot>,
    ),
    AppError,
> {
    use crate::errors::ForwardPlaceholderConsent;
    let source_messages = sources.selected.as_slice();
    let referenced_bundle_ids: Vec<i64> = source_messages
        .iter()
        .filter(|message| matches!(&message.message_type, MessageType::Forwarded))
        .filter_map(|message| message.forwarded_bundle_id)
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    let referenced_bundle_previews = load_forwarded_bundle_previews(conn, &referenced_bundle_ids)?;
    let mut placeholders = std::collections::HashMap::new();
    let mut needs_confirmation = std::collections::HashMap::new();
    for message in source_messages {
        let reason = if message.message_type == MessageType::Invite {
            Some(ForwardPlaceholder::GroupInvite)
        } else if message.message_type == MessageType::Forwarded
            && message
                .forwarded_bundle_id
                .and_then(|id| referenced_bundle_previews.get(&id))
                .is_some_and(|preview| preview.contains_forwarded_messages)
        {
            Some(ForwardPlaceholder::NestedForward)
        } else {
            super::forwarding::source_placeholder(message, true)?
        };
        if let Some(reason) = reason {
            placeholders.insert(message.id, reason);
            // Stored placeholders and group invitations don't require fresh consent.
            if matches!(
                message.message_type,
                MessageType::Audio | MessageType::Forwarded
            ) {
                needs_confirmation.insert(message.id, reason);
            }
        }
    }
    if needs_confirmation
        .iter()
        .any(|(&id, &reason)| !permits(id, reason))
    {
        return Err(AppError::ForwardPlaceholderRequired(
            ForwardPlaceholderConsent {
                by_message: needs_confirmation,
            },
        ));
    }
    // Temporary media keys are never included in placeholders.
    let stable_sources: Vec<_> = source_messages
        .iter()
        .filter(|message| !placeholders.contains_key(&message.id))
        .collect();
    let mut attachment_snapshots = load_forwarded_attachment_snapshots(conn, &stable_sources)?;
    let preview_kinds: HashMap<i64, String> = source_messages
        .iter()
        .take(FORWARDED_PREVIEW_LIMIT)
        .filter_map(|message| attachment_snapshots.get(&message.id))
        .flatten()
        .map(|attachment| (attachment.id, attachment.kind.clone()))
        .collect();
    let sticker_snapshots = load_forwarded_sticker_snapshots(conn, &stable_sources)?;
    let thread_reply_counts = capture_forwarded_thread_reply_counts(conn, source_messages)?;
    let mut replies = capture_forwarded_replies(conn, source_messages, sources.external_replies);

    let items: Vec<_> = source_messages
        .iter()
        .map(|source_message| {
            let forwarded_thread_reply_count = thread_reply_counts.get(&source_message.id).copied();
            let reply = replies.remove(&source_message.id);
            if let Some(&reason) = placeholders.get(&source_message.id) {
                return Ok(ForwardedBundlePayloadItem::MessageSnapshot {
                    snapshot: ForwardedMessageSnapshot {
                        forwarded_thread_reply_count,
                        original_message_id: source_message.id,
                        original_chat_id: source_message.chat_id,
                        message: Some(reason.as_str().to_owned()),
                        message_type: MessageType::Placeholder,
                        sender_uid: source_message.sender_uid,
                        original_created_at: source_message.created_at,
                        sticker: None,
                        reply,
                        attachments: Vec::new(),
                        metadata: None,
                        mention_uids: Vec::new(),
                    },
                });
            }
            if matches!(&source_message.message_type, MessageType::Forwarded) {
                Ok(ForwardedBundlePayloadItem::ForwardedBundleRef {
                    bundle_ref: build_forwarded_bundle_ref_snapshot(
                        source_message,
                        &referenced_bundle_previews,
                        reply,
                        forwarded_thread_reply_count,
                    )?,
                })
            } else {
                Ok(ForwardedBundlePayloadItem::MessageSnapshot {
                    snapshot: build_forwarded_message_snapshot(
                        source_message,
                        attachment_snapshots
                            .remove(&source_message.id)
                            .unwrap_or_default(),
                        &sticker_snapshots,
                        reply,
                        forwarded_thread_reply_count,
                    )?,
                })
            }
        })
        .collect::<Result<_, AppError>>()?;
    let preview = build_forwarded_preview_items(&items, &preview_kinds);
    Ok((items, preview))
}

fn preview_snapshot_from_item(
    item: &ForwardedBundlePayloadItem,
    stickers: &HashMap<i64, StickerSummary>,
    attachment_preview: &impl Fn(i64) -> Option<MessagePreviewAttachment>,
) -> ForwardedMessagePreviewSnapshot {
    match item {
        ForwardedBundlePayloadItem::MessageSnapshot { snapshot } => {
            ForwardedMessagePreviewSnapshot {
                forwarded_thread_reply_count: snapshot.forwarded_thread_reply_count,
                metadata: snapshot
                    .metadata
                    .as_deref()
                    .cloned()
                    .map(super::link_previews::summary_metadata),
                original_message_id: snapshot.original_message_id,
                original_chat_id: snapshot.original_chat_id,
                message: snapshot.message.clone(),
                message_type: snapshot.message_type.clone(),
                sender_uid: snapshot.sender_uid,
                original_created_at: snapshot.original_created_at,
                attachments: snapshot
                    .attachments
                    .iter()
                    .filter_map(|attachment| attachment_preview(attachment.id))
                    .collect(),
                sticker: snapshot.sticker.as_ref().and_then(|sticker| {
                    let emoji = stickers
                        .get(&sticker.id)
                        .map(|current| &current.emoji)
                        .or_else(|| sticker.details.as_ref().map(|details| &details.emoji))?;
                    Some(MessagePreviewSticker {
                        emoji: emoji.clone(),
                    })
                }),
                mention_uids: snapshot.mention_uids.clone(),
            }
        }
        ForwardedBundlePayloadItem::ForwardedBundleRef { bundle_ref } => {
            ForwardedMessagePreviewSnapshot {
                forwarded_thread_reply_count: bundle_ref.forwarded_thread_reply_count,
                metadata: None,
                original_message_id: bundle_ref.original_message_id,
                original_chat_id: bundle_ref.original_chat_id,
                message: bundle_ref.message.clone(),
                message_type: bundle_ref.message_type.clone(),
                sender_uid: bundle_ref.sender_uid,
                original_created_at: bundle_ref.original_created_at,
                attachments: Vec::new(),
                sticker: None,
                mention_uids: Vec::new(),
            }
        }
    }
}

fn build_forwarded_preview_items(
    items: &[ForwardedBundlePayloadItem],
    attachment_kinds: &HashMap<i64, String>,
) -> Vec<ForwardedMessagePreviewSnapshot> {
    let stickers = HashMap::new();
    items
        .iter()
        .take(FORWARDED_PREVIEW_LIMIT)
        .map(|item| {
            preview_snapshot_from_item(item, &stickers, &|id| {
                attachment_kinds
                    .get(&id)
                    .map(|kind| MessagePreviewAttachment { kind: kind.clone() })
            })
        })
        .collect()
}

pub(crate) fn build_forwarded_preview_payload(
    items: &[ForwardedMessagePreviewSnapshot],
) -> Result<serde_json::Value, AppError> {
    serde_json::to_value(&items[..items.len().min(FORWARDED_PREVIEW_LIMIT)])
        .map_err(|_| AppError::Internal("Failed to serialize forwarded message preview"))
}

pub(super) fn load_forwarded_bundle_previews(
    conn: &mut PgConnection,
    bundle_ids: &[i64],
) -> Result<std::collections::HashMap<i64, ForwardedMessagesPreviewSnapshot>, AppError> {
    if bundle_ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }

    let bundles: Vec<(i64, i32, Vec<i64>, serde_json::Value)> = forwarded_bundles::table
        .filter(forwarded_bundles::id.eq_any(bundle_ids))
        .select((
            forwarded_bundles::id,
            forwarded_bundles::item_count,
            forwarded_bundles::child_bundle_ids,
            forwarded_bundles::preview,
        ))
        .load(conn)?;

    if bundles.len() != bundle_ids.len() {
        return Err(AppError::BadRequest("Forwarded source bundle not found"));
    }

    bundles
        .into_iter()
        .map(|(id, item_count, child_bundle_ids, preview)| {
            let messages: Vec<ForwardedMessagePreviewSnapshot> = serde_json::from_value(preview)
                .map_err(|_| {
                    AppError::Internal("Failed to deserialize forwarded message preview")
                })?;
            Ok((
                id,
                ForwardedMessagesPreviewSnapshot {
                    total: item_count as usize,
                    contains_forwarded_messages: !child_bundle_ids.is_empty(),
                    messages,
                },
            ))
        })
        .collect()
}

pub fn load_forwarded_bundle(
    conn: &mut PgConnection,
    bundle_id: i64,
) -> Result<ForwardedBundle, AppError> {
    forwarded_bundles::table
        .filter(forwarded_bundles::id.eq(bundle_id))
        .select(ForwardedBundle::as_select())
        .first(conn)
        .optional()?
        .ok_or(AppError::NotFound("Forwarded messages not found"))
}

pub fn deserialize_forwarded_bundle_payload(
    bundle: ForwardedBundle,
) -> Result<(usize, Vec<ForwardedBundlePayloadItem>), AppError> {
    let total = bundle.item_count as usize;
    let items: Vec<ForwardedBundlePayloadItem> = serde_json::from_value(bundle.payload)
        .map_err(|_| AppError::Internal("Failed to deserialize forwarded messages"))?;
    Ok((total, items))
}

pub(crate) fn load_chat_forwarded_bundle_id(
    conn: &mut PgConnection,
    chat_id: i64,
    message_id: i64,
    uid: i32,
) -> Result<i64, AppError> {
    let is_member = diesel::select(diesel::dsl::exists(
        group_membership::table.filter(
            group_membership::chat_id
                .eq(chat_id)
                .and(group_membership::uid.eq(uid)),
        ),
    ))
    .get_result::<bool>(conn)?;
    if !is_member {
        return Err(AppError::Forbidden("Not a member of this chat"));
    }

    let (message_type, bundle_id) = messages_schema::table
        .filter(
            messages_schema::id
                .eq(message_id)
                .and(messages_schema::chat_id.eq(chat_id))
                .and(messages_schema::deleted_at.is_null())
                .and(messages_schema::is_published.eq(true)),
        )
        .select((
            messages_schema::message_type,
            messages_schema::forwarded_bundle_id,
        ))
        .first::<(MessageType, Option<i64>)>(conn)
        .optional()?
        .ok_or(AppError::NotFound("Message not found"))?;
    if message_type != MessageType::Forwarded {
        return Err(AppError::BadRequest("Message is not a forwarded message"));
    }
    bundle_id.ok_or(AppError::NotFound("Forwarded messages not found"))
}

pub fn load_target_forwarded_bundle_from_root(
    conn: &mut PgConnection,
    root_bundle_id: i64,
    target_bundle_id: i64,
) -> Result<ForwardedBundle, AppError> {
    if root_bundle_id != target_bundle_id {
        let child_bundle_ids = forwarded_bundles::table
            .filter(forwarded_bundles::id.eq(root_bundle_id))
            .select(forwarded_bundles::child_bundle_ids)
            .first::<Vec<i64>>(conn)
            .optional()?
            .ok_or(AppError::NotFound("Forwarded messages not found"))?;
        if !child_bundle_ids.contains(&target_bundle_id) {
            return Err(AppError::NotFound("Forwarded messages not found"));
        }
    }

    load_forwarded_bundle(conn, target_bundle_id)
}

pub fn forwarded_messages_response_from_items(
    conn: &mut PgConnection,
    media: &crate::services::media::MediaStore,
    avatars: &crate::services::avatars::AvatarService,
    current_user_uid: i32,
    total: usize,
    items: Vec<ForwardedBundlePayloadItem>,
) -> Result<ForwardedMessagesResponse, AppError> {
    let mut attachment_ids = HashSet::new();
    for item in &items {
        if let ForwardedBundlePayloadItem::MessageSnapshot { snapshot } = item {
            attachment_ids.extend(snapshot.attachments.iter().map(|attachment| attachment.id));
        }
    }
    let attachments =
        super::attachment_snapshots::load_attachment_responses(conn, media, attachment_ids)?;
    let mut forwarded_uids = std::collections::HashSet::new();
    collect_forwarded_bundle_item_uids(&items, &mut forwarded_uids);
    let forwarded_uids: Vec<i32> = forwarded_uids.into_iter().collect();
    let user_avatars = avatars.lookup(&forwarded_uids);
    let user_profiles = lookup_user_profiles(conn, &forwarded_uids).unwrap_or_default();

    let mut sticker_ids = std::collections::HashSet::new();
    collect_forwarded_bundle_item_sticker_ids(&items, &mut sticker_ids);
    let sticker_ids: Vec<i64> = sticker_ids.into_iter().collect();
    let favorited_sticker_ids =
        load_favorited_sticker_ids(conn, current_user_uid, &sticker_ids).unwrap_or_default();
    let stickers: HashMap<_, _> = load_sticker_rows(conn, &sticker_ids)
        .unwrap_or_default()
        .into_iter()
        .map(|(id, (sticker, row))| {
            (
                id,
                build_message_sticker_response(
                    media,
                    &sticker,
                    &row,
                    favorited_sticker_ids.contains(&id),
                ),
            )
        })
        .collect();
    let items_by_original_message_id: std::collections::HashMap<i64, &ForwardedBundlePayloadItem> =
        items
            .iter()
            .map(|item| (forwarded_bundle_item_original_message_id(item), item))
            .collect();
    let messages = items
        .iter()
        .map(|item| {
            forwarded_bundle_item_response(
                media,
                item,
                &items_by_original_message_id,
                &stickers,
                &user_avatars,
                &user_profiles,
                &attachments,
            )
        })
        .collect();

    Ok(ForwardedMessagesResponse { total, messages })
}

fn collect_forwarded_bundle_item_uids(
    items: &[ForwardedBundlePayloadItem],
    uids: &mut std::collections::HashSet<i32>,
) {
    for item in items {
        match item {
            ForwardedBundlePayloadItem::MessageSnapshot { snapshot } => {
                uids.insert(snapshot.sender_uid);
                uids.extend(snapshot.mention_uids.iter().copied());
            }
            ForwardedBundlePayloadItem::ForwardedBundleRef { bundle_ref } => {
                uids.insert(bundle_ref.sender_uid);
                collect_forwarded_preview_item_uids(&bundle_ref.preview.messages, uids);
            }
        }
    }
}

fn collect_forwarded_preview_item_uids(
    items: &[ForwardedMessagePreviewSnapshot],
    uids: &mut std::collections::HashSet<i32>,
) {
    for item in items {
        uids.insert(item.sender_uid);
        uids.extend(item.mention_uids.iter().copied());
    }
}

fn collect_forwarded_bundle_item_sticker_ids(
    items: &[ForwardedBundlePayloadItem],
    sticker_ids: &mut std::collections::HashSet<i64>,
) {
    for item in items {
        if let ForwardedBundlePayloadItem::MessageSnapshot { snapshot } = item {
            if let Some(sticker) = &snapshot.sticker {
                sticker_ids.insert(sticker.id);
            }
        }
    }
}

fn forwarded_preview_item_response(
    item: &ForwardedMessagePreviewSnapshot,
    user_avatars: &std::collections::HashMap<i32, Option<String>>,
    user_profiles: &std::collections::HashMap<i32, UserProfile>,
) -> ForwardedMessagePreviewResponse {
    ForwardedMessagePreviewResponse {
        forwarded_thread_reply_count: item.forwarded_thread_reply_count,
        metadata: item.metadata.clone(),
        original_message_id: item.original_message_id,
        original_chat_id: item.original_chat_id,
        message: item.message.clone(),
        message_type: item.message_type.clone(),
        sender: build_sender(item.sender_uid, user_avatars, user_profiles),
        original_created_at: item.original_created_at,
        attachments: item.attachments.clone(),
        sticker: item.sticker.clone(),
        mentions: item
            .mention_uids
            .iter()
            .copied()
            .map(|uid| build_mention_info(uid, user_avatars, user_profiles))
            .collect(),
    }
}

fn forwarded_reply_response(
    reply: Option<&ForwardedReplySnapshot>,
    items_by_original_message_id: &std::collections::HashMap<i64, &ForwardedBundlePayloadItem>,
    stickers: &HashMap<i64, StickerSummary>,
    user_avatars: &std::collections::HashMap<i32, Option<String>>,
    user_profiles: &std::collections::HashMap<i32, UserProfile>,
    attachments: &HashMap<i64, AttachmentResponse>,
) -> Option<ForwardedReplyResponse> {
    reply.map(|reply| match reply {
        ForwardedReplySnapshot::External { preview } => ForwardedReplyResponse::External {
            preview: preview.clone(),
        },
        ForwardedReplySnapshot::Internal {
            original_message_id,
        } => items_by_original_message_id
            .get(original_message_id)
            .map(|target| ForwardedReplyResponse::Internal {
                original_message_id: *original_message_id,
                preview: Box::new(forwarded_preview_item_response(
                    &preview_snapshot_from_item(target, stickers, &|id| {
                        attachments
                            .get(&id)
                            .map(|attachment| MessagePreviewAttachment {
                                kind: attachment.kind.clone(),
                            })
                    }),
                    user_avatars,
                    user_profiles,
                )),
            })
            .unwrap_or(ForwardedReplyResponse::External { preview: None }),
    })
}

fn forwarded_messages_preview_response(
    total: usize,
    contains_forwarded_messages: bool,
    items: &[ForwardedMessagePreviewSnapshot],
    user_avatars: &std::collections::HashMap<i32, Option<String>>,
    user_profiles: &std::collections::HashMap<i32, UserProfile>,
) -> ForwardedMessagesPreviewResponse {
    ForwardedMessagesPreviewResponse {
        total,
        contains_forwarded_messages,
        messages: items
            .iter()
            .map(|item| forwarded_preview_item_response(item, user_avatars, user_profiles))
            .collect(),
    }
}

fn forwarded_bundle_item_response(
    media: &crate::services::media::MediaStore,
    item: &ForwardedBundlePayloadItem,
    items_by_original_message_id: &std::collections::HashMap<i64, &ForwardedBundlePayloadItem>,
    stickers: &HashMap<i64, StickerSummary>,
    user_avatars: &std::collections::HashMap<i32, Option<String>>,
    user_profiles: &std::collections::HashMap<i32, UserProfile>,
    attachments: &HashMap<i64, AttachmentResponse>,
) -> ForwardedMessageResponse {
    match item {
        ForwardedBundlePayloadItem::MessageSnapshot { snapshot } => ForwardedMessageResponse {
            forwarded_thread_reply_count: snapshot.forwarded_thread_reply_count,
            original_message_id: snapshot.original_message_id,
            original_chat_id: snapshot.original_chat_id,
            message: snapshot.message.clone(),
            message_type: snapshot.message_type.clone(),
            sender: build_sender(snapshot.sender_uid, user_avatars, user_profiles),
            original_created_at: snapshot.original_created_at,
            sticker: snapshot
                .sticker
                .as_ref()
                .and_then(|sticker| stickers.get(&sticker.id))
                .cloned(),
            reply: forwarded_reply_response(
                snapshot.reply.as_ref(),
                items_by_original_message_id,
                stickers,
                user_avatars,
                user_profiles,
                attachments,
            ),
            attachments: snapshot
                .attachments
                .iter()
                .filter_map(|attachment| attachments.get(&attachment.id).cloned())
                .collect(),
            metadata: snapshot.metadata.as_deref().cloned().map(|metadata| {
                crate::services::link_previews::project_stored_metadata(metadata, media, Utc::now())
            }),
            mentions: snapshot
                .mention_uids
                .iter()
                .copied()
                .map(|uid| build_mention_info(uid, user_avatars, user_profiles))
                .collect(),
            forwarded_bundle_id: None,
            forwarded_preview: None,
        },
        ForwardedBundlePayloadItem::ForwardedBundleRef { bundle_ref } => ForwardedMessageResponse {
            forwarded_thread_reply_count: bundle_ref.forwarded_thread_reply_count,
            original_message_id: bundle_ref.original_message_id,
            original_chat_id: bundle_ref.original_chat_id,
            message: bundle_ref.message.clone(),
            message_type: bundle_ref.message_type.clone(),
            sender: build_sender(bundle_ref.sender_uid, user_avatars, user_profiles),
            original_created_at: bundle_ref.original_created_at,
            sticker: None,
            reply: forwarded_reply_response(
                bundle_ref.reply.as_ref(),
                items_by_original_message_id,
                stickers,
                user_avatars,
                user_profiles,
                attachments,
            ),
            attachments: Vec::new(),
            metadata: None,
            mentions: Vec::new(),
            forwarded_bundle_id: Some(bundle_ref.forwarded_bundle_id),
            forwarded_preview: Some(forwarded_messages_preview_response(
                bundle_ref.preview.total,
                bundle_ref.preview.contains_forwarded_messages,
                &bundle_ref.preview.messages,
                user_avatars,
                user_profiles,
            )),
        },
    }
}

fn sticker_preview_text(emoji: Option<&str>) -> String {
    match emoji.filter(|value| !value.trim().is_empty()) {
        Some(emoji) => format!("[Sticker] {emoji}"),
        None => "[Sticker]".to_string(),
    }
}

fn attachment_preview_text(kind: Option<&str>) -> &'static str {
    match kind {
        Some(kind) if kind.starts_with("image/") => "[Image]",
        Some(kind) if kind.starts_with("video/") => "[Video]",
        Some(kind) if kind.starts_with("audio/") => "[Voice message]",
        Some(_) | None => "[Attachment]",
    }
}

struct PushPreviewBundle {
    message_preview: PushMessagePreview,
    body_preview: Option<String>,
}

fn append_personal_mentions(result: &mut String, text: &str, names: Option<&HashMap<i32, &str>>) {
    let Some(names) = names else {
        result.push_str(text);
        return;
    };
    let mut i = 0;
    let mut copied_until = 0;
    while i < text.len() {
        if let Some((uid, next)) = parse_mention_token(text, i) {
            result.push_str(&text[copied_until..i]);
            let name = names.get(&uid).copied().unwrap_or("Unknown User");
            result.push('@');
            result.push_str(name);
            i = next;
            copied_until = next;
            continue;
        }
        i += 1;
    }
    result.push_str(&text[copied_until..]);
}

fn render_push_mentions(
    text: &str,
    mentions: &[MentionInfo],
    everyone: bool,
) -> (String, Vec<usize>) {
    use super::push::{ALL_MENTION_FALLBACK, MESSAGE_PREVIEW_MAX};
    let names = (!mentions.is_empty()).then(|| {
        mentions
            .iter()
            .filter_map(|m| m.username.as_deref().map(|name| (m.uid, name)))
            .collect()
    });
    let mut result = String::with_capacity(text.len());
    if !everyone {
        append_personal_mentions(&mut result, text, names.as_ref());
        return (result, Vec::new());
    }
    let mut offsets = Vec::new();
    let mut start = 0;
    let mut utf16 = 0;
    let mut remaining = MESSAGE_PREVIEW_MAX;
    super::all_mentions::visit_tokens(text, |index| {
        let from = result.len();
        append_personal_mentions(&mut result, &text[start..index], names.as_ref());
        let literal = &result[from..];
        remaining -= literal.chars().take(remaining).count();
        if remaining > 0 {
            utf16 += literal.encode_utf16().count();
            offsets.push(utf16);
            utf16 += ALL_MENTION_FALLBACK.len();
            remaining -= 1;
        }
        result.push_str(ALL_MENTION_FALLBACK);
        start = index + super::all_mentions::TOKEN.len();
    });
    append_personal_mentions(&mut result, &text[start..], names.as_ref());
    // Keep enough text for the preview even if each translated label takes one character.
    let limit = MESSAGE_PREVIEW_MAX + offsets.len() * (ALL_MENTION_FALLBACK.len() - 1);
    if let Some((end, _)) = result.char_indices().nth(limit) {
        result.truncate(end);
        result.push('…');
    }
    (result, offsets)
}

fn build_push_preview_bundle(response: &MessageResponse) -> PushPreviewBundle {
    let everyone = !response.is_deleted
        && response
            .metadata
            .as_ref()
            .is_some_and(|m| m.mentions_everyone);
    let (rendered_message, all_mention_offsets) = response
        .message
        .as_deref()
        .map(|text| {
            let (text, offsets) = render_push_mentions(text, &response.mentions, everyone);
            (Some(text), offsets)
        })
        .unwrap_or_default();
    let sticker = response.sticker.as_ref().and_then(|sticker| {
        (!sticker.emoji.trim().is_empty()).then(|| PushMessagePreviewSticker {
            emoji: sticker.emoji.clone(),
        })
    });
    let push_attachments: Vec<MessagePreviewAttachment> = response
        .attachments
        .iter()
        .map(|a| MessagePreviewAttachment {
            kind: a.kind.clone(),
        })
        .collect();
    let is_deleted = response.is_deleted;

    let body_preview = if is_deleted {
        None
    } else {
        match response.message_type {
            MessageType::Invite => Some("sent an invite".to_string()),
            MessageType::Sticker => Some(sticker_preview_text(
                response.sticker.as_ref().map(|s| s.emoji.as_str()),
            )),
            MessageType::File => Some(
                attachment_preview_text(
                    response
                        .attachments
                        .first()
                        .map(|attachment| attachment.kind.as_str()),
                )
                .to_string(),
            ),
            MessageType::Forwarded => Some("forwarded messages".to_string()),
            MessageType::Placeholder => Some(
                response
                    .message
                    .as_deref()
                    .and_then(ForwardPlaceholder::from_code)
                    .map(ForwardPlaceholder::notification_text)
                    .unwrap_or("[Unavailable message]")
                    .to_owned(),
            ),
            _ => rendered_message.clone(),
        }
    };

    let preview_message = if is_deleted {
        None
    } else {
        match response.message_type {
            MessageType::Invite | MessageType::Forwarded => None,
            _ => rendered_message,
        }
    };

    PushPreviewBundle {
        message_preview: PushMessagePreview {
            message: preview_message,
            all_mention_offsets,
            message_type: response.message_type.clone(),
            sticker,
            attachments: push_attachments,
            is_deleted,
        },
        body_preview,
    }
}

pub fn build_message_side_effects(
    conn: &mut PgConnection,
    response: &MessageResponse,
    sender_uid: i32,
    chat_id: i64,
    enqueue_push: bool,
    notify_mentions: bool,
) -> Result<PendingSideEffects, AppError> {
    let member_uids: Vec<i32> = {
        use crate::schema::group_membership as gm_dsl;
        group_membership::table
            .filter(gm_dsl::chat_id.eq(chat_id))
            .select(group_membership::uid)
            .load(conn)?
    };

    let ws_msg = std::sync::Arc::new(ServerWsMessage::Message(response.clone()));

    let is_system_message = matches!(response.message_type, MessageType::System);
    let member_set: std::collections::HashSet<i32> = member_uids.iter().copied().collect();
    // Persisted mention rows and the push job's mention list must agree: both are
    // member-filtered and exclude the sender. Derive the list once.
    let mentioned_member_uids: Vec<i32> = if is_system_message || !notify_mentions {
        Vec::new()
    } else if response
        .metadata
        .as_ref()
        .is_some_and(|m| m.mentions_everyone)
    {
        member_uids
            .iter()
            .copied()
            .filter(|uid| *uid != sender_uid)
            .collect()
    } else {
        response
            .message
            .as_deref()
            .map(extract_mention_uids)
            .unwrap_or_default()
            .into_iter()
            .filter(|uid| *uid != sender_uid && member_set.contains(uid))
            .collect()
    };
    // A reply to someone's message rides the mention pipeline as a kind='reply'
    // row. Apply the same filters as mentions (member, not the sender); replying
    // to a system message notifies no one.
    let reply_target_uid: Option<i32> = if is_system_message {
        None
    } else {
        response
            .reply_to_message
            .as_ref()
            .filter(|target| !matches!(target.message_type, MessageType::System))
            .map(|target| target.sender.uid)
            .filter(|uid| *uid != sender_uid && member_set.contains(uid))
    };
    let push_job = if enqueue_push && !is_system_message {
        let sender_username =
            load_username_by_uid(conn, sender_uid)?.unwrap_or_else(|| "Someone".to_string());
        let chat_name = groups::table
            .filter(groups::dsl::id.eq(chat_id))
            .select(groups::dsl::name)
            .first::<String>(conn)
            .unwrap_or_else(|_| "Chat".to_string());
        let preview = build_push_preview_bundle(response);
        Some(PushJob {
            chat_id,
            sender_uid,
            sender_username,
            chat_name,
            message_preview: preview.message_preview,
            body_preview: preview.body_preview,
            message_id: response.id,
            thread_root_id: response.reply_root_id,
            mentioned_uids: mentioned_member_uids.iter().copied().collect(),
            reply_target_uid,
        })
    } else {
        None
    };

    // Persist @mentions and direct a `Notification` realtime event to each
    // mentioned member. A reply to someone's message is persisted as a
    // kind='reply' row and notified the same way; when a message both mentions
    // and replies to the same person, only the mention row/event is produced.
    let reply_notification_uid =
        reply_target_uid.filter(|uid| !mentioned_member_uids.contains(uid));
    let mut mention_rows: Vec<MessageMention> = mentioned_member_uids
        .iter()
        .map(|uid| MessageMention {
            message_id: response.id,
            mentioned_uid: *uid,
            chat_id,
            thread_root_id: response.reply_root_id,
            created_at: response.created_at,
            kind: MentionKind::Mention,
        })
        .collect();
    if let Some(uid) = reply_notification_uid {
        mention_rows.push(MessageMention {
            message_id: response.id,
            mentioned_uid: uid,
            chat_id,
            thread_root_id: response.reply_root_id,
            created_at: response.created_at,
            kind: MentionKind::Reply,
        });
    }
    // Bound the number of PostgreSQL bind parameters for large groups.
    for batch in mention_rows.chunks(5000) {
        diesel::insert_into(message_mentions::table)
            .values(batch)
            .on_conflict_do_nothing()
            .execute(conn)?;
    }

    let mut notifications: Vec<(i32, std::sync::Arc<ServerWsMessage>)> = Vec::new();
    if !mentioned_member_uids.is_empty() || reply_notification_uid.is_some() {
        // Reuse the push job's username when available so the same send only
        // looks the sender's name up once.
        let actor_name = if let Some(job) = &push_job {
            job.sender_username.clone()
        } else {
            load_username_by_uid(conn, sender_uid)?.unwrap_or_else(|| "Someone".to_string())
        };
        if !mentioned_member_uids.is_empty() {
            let payload = NotificationPayload {
                notification_type: NotificationType::Mention,
                chat_id,
                message_id: response.id,
                thread_root_id: response.reply_root_id,
                actor_uid: sender_uid,
                actor_name: Some(actor_name.clone()),
                reaction: None,
            };
            let notification = std::sync::Arc::new(ServerWsMessage::Notification(payload));
            for uid in &mentioned_member_uids {
                notifications.push((*uid, notification.clone()));
            }
        }
        if let Some(uid) = reply_notification_uid {
            let payload = NotificationPayload {
                notification_type: NotificationType::Reply,
                chat_id,
                message_id: response.id,
                thread_root_id: response.reply_root_id,
                actor_uid: sender_uid,
                actor_name: Some(actor_name),
                reaction: None,
            };
            notifications.push((
                uid,
                std::sync::Arc::new(ServerWsMessage::Notification(payload)),
            ));
        }
    }

    Ok(PendingSideEffects {
        ws_msg,
        broadcast_uids: if response
            .system_kind
            .is_some_and(|kind| kind.is_membership())
        {
            group_membership::table
                .inner_join(groups::table)
                .filter(groups::id.eq(chat_id))
                .filter(super::system_messages::membership_allowed())
                .select(group_membership::uid)
                .load(conn)?
        } else {
            member_uids
        },
        push_job,
        notifications,
    })
}

/// Sync `message_mentions` rows with an edited message body and its authorized
/// `has_all` state. Removes rows for mention targets dropped by the edit and inserts rows for
/// newly mentioned members (member-filtered, excluding the editor), mirroring
/// `build_message_side_effects`. Newly mentioned members of a thread reply are
/// auto-subscribed. Returns the uids of newly mentioned members so the caller
/// can notify them post-commit. `message` must be the pre-edit row (the old
/// body is diffed against `new_text`).
///
/// Reply rows (kind='reply') are never deleted by this diff: dropping an
/// @mention on the message's reply target downgrades their row back to
/// 'reply', and adding an @mention over an existing reply row upgrades it to
/// 'mention'.
pub fn sync_edited_message_mentions(
    conn: &mut PgConnection,
    message: &Message,
    new_text: &str,
    editor_uid: i32,
    edited_at: DateTime<Utc>,
    has_all: bool,
) -> Result<Vec<i32>, AppError> {
    let mut old_uids: HashSet<i32> = message
        .message
        .as_deref()
        .map(extract_mention_uids)
        .unwrap_or_default()
        .into_iter()
        .collect();
    let mut new_uids: HashSet<i32> = extract_mention_uids(new_text).into_iter().collect();

    let snapshot_at = super::all_mentions::snapshot_at(message);
    if snapshot_at.is_some() == has_all && old_uids == new_uids {
        return Ok(Vec::new());
    }
    let broadcast = if has_all && snapshot_at.is_none() {
        let recipients = group_membership::table
            .filter(group_membership::chat_id.eq(message.chat_id))
            .filter(group_membership::uid.ne(editor_uid))
            .select(group_membership::uid)
            .load::<i32>(conn)?;
        new_uids.extend(&recipients);
        // A name in the old body may have belonged to a non-member at the time.
        // Only actual @mention recipients should be excluded from the new alert.
        old_uids = message_mentions::table
            .filter(message_mentions::message_id.eq(message.id))
            .filter(message_mentions::kind.eq(MentionKind::Mention))
            .select(message_mentions::mentioned_uid)
            .load::<i32>(conn)?
            .into_iter()
            .collect();
        Some(recipients)
    } else {
        None
    };
    if let Some(snapshot_at) = snapshot_at {
        // Later personal mentions can have their own recipients beyond the broadcast.
        let original_recipients = message_mentions::table
            .filter(message_mentions::message_id.eq(message.id))
            .filter(message_mentions::created_at.eq(snapshot_at))
            .filter(message_mentions::kind.eq(MentionKind::Mention))
            .select(message_mentions::mentioned_uid);
        if has_all {
            // Unchanged personal mentions cannot affect the diff while the broadcast remains active.
            let changed = old_uids.symmetric_difference(&new_uids);
            let covered = original_recipients
                .filter(message_mentions::mentioned_uid.eq_any(changed))
                .load::<i32>(conn)?;
            old_uids.extend(&covered);
            new_uids.extend(covered);
        } else {
            old_uids.extend(original_recipients.load::<i32>(conn)?);
        }
    }

    let removed: Vec<i32> = old_uids.difference(&new_uids).copied().collect();
    if !removed.is_empty() {
        use crate::schema::message_mentions::dsl as mm_dsl;
        let reply_target_uid: Option<i32> = match message.reply_to_id {
            Some(reply_to_id) => messages_schema::table
                .filter(messages_schema::id.eq(reply_to_id))
                .select(messages_schema::sender_uid)
                .first::<i32>(conn)
                .optional()?,
            None => None,
        };
        let (keep_reply, drop_mentions): (Vec<i32>, Vec<i32>) = removed
            .into_iter()
            .partition(|uid| Some(*uid) == reply_target_uid);
        if !keep_reply.is_empty() {
            diesel::update(
                mm_dsl::message_mentions
                    .filter(mm_dsl::message_id.eq(message.id))
                    .filter(mm_dsl::mentioned_uid.eq_any(&keep_reply)),
            )
            .set(mm_dsl::kind.eq(MentionKind::Reply))
            .execute(conn)?;
        }
        if !drop_mentions.is_empty() {
            diesel::delete(
                mm_dsl::message_mentions
                    .filter(mm_dsl::message_id.eq(message.id))
                    .filter(mm_dsl::mentioned_uid.eq_any(&drop_mentions)),
            )
            .execute(conn)?;
        }
    }

    let added_members = if let Some(recipients) = &broadcast {
        recipients
            .iter()
            .copied()
            .filter(|uid| !old_uids.contains(uid))
            .collect()
    } else {
        let added: Vec<_> = new_uids
            .difference(&old_uids)
            .copied()
            .filter(|uid| *uid != editor_uid)
            .collect();
        if added.is_empty() {
            return Ok(Vec::new());
        }
        group_membership::table
            .filter(group_membership::chat_id.eq(message.chat_id))
            .filter(group_membership::uid.eq_any(added))
            .select(group_membership::uid)
            .load::<i32>(conn)?
    };

    let mention_rows: Vec<MessageMention> = broadcast
        .as_ref()
        .unwrap_or(&added_members)
        .iter()
        .map(|uid| MessageMention {
            message_id: message.id,
            mentioned_uid: *uid,
            chat_id: message.chat_id,
            thread_root_id: message.reply_root_id,
            created_at: edited_at,
            kind: MentionKind::Mention,
        })
        .collect();
    for batch in mention_rows.chunks(5000) {
        let upsert = diesel::insert_into(message_mentions::table)
            .values(batch)
            .on_conflict((
                message_mentions::message_id,
                message_mentions::mentioned_uid,
            ))
            .do_update();
        let kind = message_mentions::kind.eq(MentionKind::Mention);
        if broadcast.is_some() {
            // Recipients already covered by a personal mention share the snapshot too.
            upsert
                .set((kind, message_mentions::created_at.eq(edited_at)))
                .execute(conn)?;
        } else {
            // An explicit @mention upgrades an existing reply row.
            upsert.set(kind).execute(conn)?;
        }
    }

    if let Some(thread_root_id) = message.reply_root_id {
        for uid in &added_members {
            crate::services::threads::ensure_thread_subscription(
                conn,
                message.chat_id,
                thread_root_id,
                *uid,
            )?;
        }
    }

    Ok(added_members)
}

/// Maximum attachments a single message may carry.
pub const MAX_ATTACHMENTS_PER_MESSAGE: usize = 20;

/// Parses attachment IDs while preserving the request order.
///
/// The sequence is part of the message-composition contract. Callers that
/// need a deterministic database lock order must order their query separately.
pub fn parse_attachment_ids(raw_ids: &[String]) -> Result<Vec<i64>, AppError> {
    let mut ids = std::collections::HashSet::with_capacity(raw_ids.len());
    let mut parsed = Vec::with_capacity(raw_ids.len());
    for raw in raw_ids {
        let id = raw
            .parse::<i64>()
            .map_err(|_| AppError::BadRequest("Invalid attachment ID"))?;
        if !ids.insert(id) {
            return Err(AppError::BadRequest("Invalid attachment ID"));
        }
        parsed.push(id);
    }
    if parsed.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AppError::BadRequest(
            "Too many attachments (maximum of 20 allowed)",
        ));
    }
    Ok(parsed)
}

/// Composition rules that need no attachment rows.
///
/// Checked before the message row is inserted so a malformed request cannot
/// reach the database and surface as a foreign-key 500, and so an idempotent
/// retry of a malformed payload is still rejected.
fn validate_message_shape(
    message_type: &MessageType,
    message: Option<&str>,
    sticker_id: Option<i64>,
) -> Result<(), AppError> {
    if matches!(message_type, MessageType::Placeholder)
        && message.and_then(ForwardPlaceholder::from_code).is_none()
    {
        return Err(AppError::BadRequest("Invalid placeholder reason"));
    }
    if sticker_id.is_some() && !matches!(message_type, MessageType::Sticker) {
        return Err(AppError::BadRequest(
            "Sticker ID is only valid for sticker messages",
        ));
    }
    if matches!(message_type, MessageType::Sticker) {
        if sticker_id.is_none() {
            return Err(AppError::BadRequest("Sticker ID is required"));
        }
        if message.is_some_and(|text| !text.trim().is_empty()) {
            return Err(AppError::BadRequest("Sticker messages cannot include text"));
        }
    }
    Ok(())
}

/// Single authority for message composition rules.
///
/// Every send and edit path routes through this function once the attachment
/// rows are loaded, so message-type semantics live in exactly one place.
/// Row-level attachment checks (ownership, deletion, existing linkage) stay
/// with the queries that lock those rows.
pub fn validate_message(
    message_type: &MessageType,
    message: Option<&str>,
    sticker_id: Option<i64>,
    attachments: &[Attachment],
) -> Result<(), AppError> {
    validate_message_shape(message_type, message, sticker_id)?;

    let has_text = message.is_some_and(|text| !text.trim().is_empty());
    let is_visual = |attachment: &Attachment| {
        attachment.kind.starts_with("image/") || attachment.kind.starts_with("video/")
    };

    if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AppError::BadRequest(
            "Too many attachments (maximum of 20 allowed)",
        ));
    }

    match message_type {
        MessageType::Text => {
            if !has_text && attachments.is_empty() {
                Err(AppError::BadRequest("Message cannot be empty"))
            } else if attachments.iter().any(|attachment| !is_visual(attachment)) {
                Err(AppError::BadRequest(
                    "Text messages can only include images or videos",
                ))
            } else {
                Ok(())
            }
        }
        MessageType::File => {
            if has_text {
                Err(AppError::BadRequest("File messages cannot include text"))
            } else if attachments.is_empty() {
                Err(AppError::BadRequest("File messages must include a file"))
            } else {
                Ok(())
            }
        }
        MessageType::Audio => {
            if has_text || attachments.len() != 1 || !attachments[0].kind.starts_with("audio/") {
                Err(AppError::BadRequest(
                    "Voice messages require one audio attachment",
                ))
            } else {
                Ok(())
            }
        }
        MessageType::Sticker => {
            if attachments.is_empty() {
                Ok(())
            } else {
                Err(AppError::BadRequest(
                    "Sticker messages cannot include attachments",
                ))
            }
        }
        MessageType::Placeholder => {
            if attachments.is_empty() {
                Ok(())
            } else {
                Err(AppError::BadRequest(
                    "Placeholder messages cannot include attachments",
                ))
            }
        }
        _ => Ok(()),
    }
}

#[derive(Clone, Copy)]
pub(crate) enum SenderReadPolicy {
    Always,
    IfCaughtUp,
}

impl SenderReadPolicy {
    /// Old clients send forwarding comments as ordinary messages with markRead:false.
    pub(crate) fn from_mark_read(mark_read: bool) -> Self {
        if mark_read {
            Self::Always
        } else {
            Self::IfCaughtUp
        }
    }

    pub(crate) fn lock_chat(self, conn: &mut PgConnection, chat_id: i64) -> QueryResult<()> {
        // A conditional send must not overtake a concurrent send that has
        // allocated a message ID but has not committed it yet.
        speaking::lock_chat(conn, chat_id, matches!(self, Self::IfCaughtUp))
    }
}

/// Authorize a user-originated message send and return its validated target
/// context. Call inside the write transaction, before any other write locks.
/// System messages intentionally bypass this boundary because some
/// lifecycle events are recorded after the actor's membership is removed.
pub fn authorize_message_send(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_id: Option<i64>,
    uid: i32,
    restricted_user_group_ids: &[i32],
) -> Result<AuthorizedMessageTarget, MessageSendAuthorizationError> {
    authorize_sender_message(
        conn,
        chat_id,
        thread_id,
        uid,
        restricted_user_group_ids,
        SenderReadPolicy::Always,
    )
}

pub(crate) fn authorize_sender_message(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_id: Option<i64>,
    uid: i32,
    restricted_user_group_ids: &[i32],
    read_policy: SenderReadPolicy,
) -> Result<AuthorizedMessageTarget, MessageSendAuthorizationError> {
    read_policy.lock_chat(conn, chat_id)?;
    MessageSendMembership::load(conn, chat_id, uid)?
        .ok_or(MessageSendAuthorizationError::NotChatMember)?
        .authorize(conn, chat_id, thread_id, uid, restricted_user_group_ids)
}

#[derive(Queryable)]
pub(super) struct MessageSendMembership {
    kind: GroupKind,
    dm_uid1: Option<i32>,
    dm_uid2: Option<i32>,
    group_mode: SpeakingMode,
    role: GroupRole,
    member_mode: SpeakingMode,
}

impl MessageSendMembership {
    /// Caller holds the destination's speaking lock until the send transaction ends.
    pub(super) fn load(
        conn: &mut PgConnection,
        chat_id: i64,
        uid: i32,
    ) -> QueryResult<Option<Self>> {
        groups::table
            .inner_join(group_membership::table)
            .filter(groups::id.eq(chat_id).and(group_membership::uid.eq(uid)))
            .select((
                groups::kind,
                groups::dm_uid1,
                groups::dm_uid2,
                groups::speaking_mode,
                group_membership::role,
                group_membership::speaking_mode,
            ))
            .first(conn)
            .optional()
    }

    pub(super) fn authorize(
        self,
        conn: &mut PgConnection,
        chat_id: i64,
        thread_id: Option<i64>,
        uid: i32,
        restricted_user_group_ids: &[i32],
    ) -> Result<AuthorizedMessageTarget, MessageSendAuthorizationError> {
        if self.kind == GroupKind::Dm {
            let peer = match (self.dm_uid1, self.dm_uid2) {
                (Some(uid1), Some(uid2)) if uid1 == uid => uid2,
                (Some(uid1), Some(uid2)) if uid2 == uid => uid1,
                _ => return Err(MessageSendAuthorizationError::InvalidDmParticipants),
            };
            social::check_can_dm(conn, uid, peer)?;
        } else if social::group_chat_write_is_restricted(conn, uid, restricted_user_group_ids)? {
            return Err(MessageSendAuthorizationError::GroupChatWriteRestricted);
        }

        let thread_root = thread_id
            .map(|thread_id| {
                let root = messages_schema::table
                    .filter(
                        messages_schema::id
                            .eq(thread_id)
                            .and(messages_schema::chat_id.eq(chat_id))
                            .and(messages_schema::reply_root_id.is_null())
                            .and(messages_schema::is_published.eq(true))
                            .and(
                                messages_schema::deleted_at
                                    .is_null()
                                    .or(messages_schema::has_thread.eq(true)),
                            ),
                    )
                    .select(Message::as_select())
                    .first::<Message>(conn)
                    .optional()?
                    .ok_or(MessageSendAuthorizationError::ThreadRootNotFound)?;

                if root.message_type != MessageType::Text {
                    return Err(MessageSendAuthorizationError::ThreadRootNotText);
                }
                Ok(root)
            })
            .transpose()?;

        let action = match &thread_root {
            None => SpeakingAction::ChatMessage,
            Some(root) if root.has_thread => SpeakingAction::ThreadReply,
            Some(_) => SpeakingAction::CreateThread,
        };
        let mode = speaking::effective_mode(&self.role, self.group_mode, self.member_mode);
        if self.kind == GroupKind::Group && !speaking::allows(mode, action) {
            return Err(MessageSendAuthorizationError::SpeakingRestricted(mode));
        }
        Ok(AuthorizedMessageTarget {
            kind: self.kind,
            thread_root,
            sender_role: self.role,
        })
    }
}

/// A send may update subscriptions as well as its sender's read state. Only
/// cursor or receipt changes generate an advance event.
pub(crate) struct PendingSenderRead {
    conversation: ConversationRef,
    receipt_message_id: Option<i64>,
}

pub(crate) struct SenderReadPublication {
    conversation: ConversationRef,
    progress: AdvanceReadResponse,
    receipt_message_id: Option<i64>,
    revisions: publication::ReadRevisions,
}

pub(crate) fn record_sender_read(
    conn: &mut PgConnection,
    response: &MessageResponse,
    policy: SenderReadPolicy,
) -> QueryResult<Option<PendingSenderRead>> {
    let uid = response.sender.uid;
    let chat_id = response.chat_id;
    let thread_id = response.reply_root_id;
    let conversation = ConversationRef { chat_id, thread_id };
    if matches!(policy, SenderReadPolicy::IfCaughtUp) {
        // Lock the cursor so a concurrent mark-unread cannot slip between
        // the caught-up check and the write. A reply already has a sender row
        // from record_thread_send's subscription step.
        let cursor = match thread_id {
            Some(thread_id) => thread_user_states::table
                .filter(thread_user_states::chat_id.eq(chat_id))
                .filter(thread_user_states::thread_root_id.eq(thread_id))
                .filter(thread_user_states::uid.eq(uid))
                .select(thread_user_states::last_read_message_id)
                .for_no_key_update()
                .first(conn)?,
            None => group_membership::table
                .filter(group_membership::chat_id.eq(chat_id))
                .filter(group_membership::uid.eq(uid))
                .select(group_membership::last_read_message_id)
                .for_no_key_update()
                .first(conn)?,
        };
        if !advance::caught_up_except(conn, uid, conversation, cursor, response.id)? {
            return Ok(None);
        }
    }
    let (advanced, receipt_advanced) = match thread_id {
        Some(thread_id) => (
            threads::mark_thread_as_read(conn, chat_id, thread_id, uid, response.id)?,
            read_receipts::advance_thread_read_receipt(conn, chat_id, thread_id, uid, response.id)?,
        ),
        None => (
            chat::mark_chat_as_read(conn, chat_id, uid, response.id)?,
            read_receipts::advance_chat_read_receipt(conn, chat_id, uid, response.id)?,
        ),
    };
    Ok((advanced || receipt_advanced).then_some(PendingSenderRead {
        conversation,
        receipt_message_id: receipt_advanced.then_some(response.id),
    }))
}

impl PendingSenderRead {
    /// Call as the final operation of the send transaction, after all writes.
    pub(crate) fn finalize(
        self,
        conn: &mut PgConnection,
        uid: i32,
    ) -> QueryResult<SenderReadPublication> {
        let conversation = self.conversation;
        let last_read_message_id = match conversation.thread_id {
            Some(thread_id) => threads::get_thread_last_read_message_id(
                conn,
                conversation.chat_id,
                thread_id,
                uid,
            )?,
            None => chat::get_chat_last_read_message_id(conn, conversation.chat_id, uid)?,
        };
        let caught_up = advance::caught_up(conn, uid, conversation, last_read_message_id)?;
        let revisions = publication::finalize(conn, uid)?;
        Ok(SenderReadPublication {
            conversation,
            progress: AdvanceReadResponse {
                last_read_message_id,
                caught_up,
                personal_revision: revisions.personal_revision,
            },
            receipt_message_id: self.receipt_message_id,
            revisions,
        })
    }
}

impl SenderReadPublication {
    pub(crate) fn publish(
        self,
        conn: &mut PgConnection,
        registry: &Arc<ConnectionRegistry>,
        uid: i32,
    ) -> Result<(), AppError> {
        publication::publish_advance(
            conn,
            registry,
            uid,
            self.conversation,
            self.progress,
            self.receipt_message_id,
            self.revisions,
        )
    }
}

// ---------------------------------------------------------------------------
// send_prepared_message (shared by messages, invites, pins)
// ---------------------------------------------------------------------------

pub async fn send_prepared_message(
    conn: &mut PgConnection,
    deps: SendPreparedMessageDeps<'_>,
    prepared: PreparedMessageSend,
) -> Result<SendMessageOutcome, AppError> {
    if prepared.message_type != MessageType::System {
        // Invites already hold the shared lock from send authorization.
        return send_prepared_message_inner(conn, deps, prepared, false).await;
    }

    // Announcements run after the action they describe commits. They bypass
    // send authorization, but still participate in append ordering.
    let mut transaction = AsyncTransaction::begin(conn)?;
    let conn = transaction.connection();
    speaking::lock_chat(conn, prepared.chat_id, false)?;
    let result = send_prepared_message_inner(conn, deps, prepared, false).await;
    transaction.finish(result)
}

/// Use the authorization from this write transaction. Forwards keep their source's mention metadata.
pub(crate) async fn send_client_message(
    conn: &mut PgConnection,
    deps: SendPreparedMessageDeps<'_>,
    target: &AuthorizedMessageTarget,
    mut prepared: PreparedMessageSend,
) -> Result<SendMessageOutcome, AppError> {
    if super::all_mentions::allowed(
        target.kind,
        &target.sender_role,
        target.thread_root.is_some(),
    ) && prepared.forwarded_from_message_id.is_none()
        && prepared.forwarded_bundle_id.is_none()
        && prepared
            .message
            .as_deref()
            .is_some_and(super::all_mentions::contains)
    {
        super::all_mentions::mark_active(&mut prepared.metadata, None);
    }
    send_prepared_message_inner(conn, deps, prepared, true).await
}

async fn send_prepared_message_inner(
    conn: &mut PgConnection,
    deps: SendPreparedMessageDeps<'_>,
    prepared: PreparedMessageSend,
    return_conflict_copy: bool,
) -> Result<SendMessageOutcome, AppError> {
    let chat_id = prepared.chat_id;
    let chat_kind = prepared.chat_kind;
    let outcome = write_prepared_message_inner(
        conn,
        deps.id_gen,
        deps.media,
        deps.avatars,
        prepared,
        return_conflict_copy,
    )
    .await?;
    if matches!(outcome, SendMessageOutcome::Created(_)) {
        deps.metrics.chat.record_message(chat_id, chat_kind);
    }
    Ok(outcome)
}

/// The forwarding panel records metrics after its multi-message transaction commits.
pub(super) async fn write_prepared_message(
    conn: &mut PgConnection,
    id_gen: &IdGen,
    media: &MediaStore,
    avatars: &AvatarService,
    prepared: PreparedMessageSend,
) -> Result<SendMessageOutcome, AppError> {
    write_prepared_message_inner(conn, id_gen, media, avatars, prepared, false).await
}

async fn write_prepared_message_inner(
    conn: &mut PgConnection,
    id_gen: &IdGen,
    media: &MediaStore,
    avatars: &AvatarService,
    prepared: PreparedMessageSend,
    return_conflict_copy: bool,
) -> Result<SendMessageOutcome, AppError> {
    if prepared.message_type == MessageType::Placeholder
        && (!prepared.attachments.is_empty() || prepared.forwarded_bundle_id.is_some())
    {
        return Err(AppError::BadRequest(
            "Placeholder messages cannot reference media or bundles",
        ));
    }
    if let Some(reply_to_id) = prepared.reply_to_id {
        validate_reply_target(conn, prepared.chat_id, prepared.reply_root_id, reply_to_id)?;
    }
    validate_message_shape(
        &prepared.message_type,
        prepared.message.as_deref(),
        prepared.sticker_id,
    )?;

    let id = ids::next_message_id(id_gen).await.map_err(|e| {
        tracing::error!("ferroid next_message_id: {:?}", e);
        AppError::Internal("ID generation failed")
    })?;

    let now = Utc::now();
    let message_type = prepared.message_type.clone();
    let is_system_message = matches!(message_type, MessageType::System);
    let transcode_status = if matches!(message_type, MessageType::Audio) {
        if prepared.publish_immediately {
            TranscodeStatus::Done
        } else {
            TranscodeStatus::Pending
        }
    } else {
        TranscodeStatus::None
    };

    // Sticker messages never persist text; validation below still inspects the
    // raw request text so a sticker sent with a caption is rejected, not
    // silently trimmed.
    let stored_message = if matches!(prepared.message_type, MessageType::Sticker) {
        None
    } else {
        prepared.message.clone()
    };

    let new_msg = NewMessage {
        system_kind: prepared.system_kind,
        forwarded_from_message_id: prepared.forwarded_from_message_id,
        id,
        message: stored_message.clone(),
        metadata: prepared.metadata.clone(),
        message_type,
        sticker_id: prepared.sticker_id,
        reply_to_id: prepared.reply_to_id,
        reply_root_id: prepared.reply_root_id,
        created_at: now,
        client_generated_id: prepared.client_generated_id.clone(),
        sender_uid: prepared.sender_uid,
        chat_id: prepared.chat_id,
        updated_at: None,
        deleted_at: None,
        has_attachments: !prepared.attachments.is_empty(),
        has_thread: false,
        has_reactions: false,
        is_published: prepared.publish_immediately,
        transcode_status,
        forwarded_bundle_id: prepared.forwarded_bundle_id,
    };

    let inserted_msg: Option<Message> = diesel::insert_into(messages_schema::table)
        .values(&new_msg)
        .on_conflict(messages_schema::client_generated_id)
        .do_nothing()
        .returning(Message::as_returning())
        .get_result(conn)
        .optional()?;
    let Some(inserted_msg) = inserted_msg else {
        let existing = messages_schema::table
            .filter(messages_schema::client_generated_id.eq(&prepared.client_generated_id))
            .for_update()
            .select(Message::as_select())
            .first::<Message>(conn)
            .optional()?
            .ok_or(AppError::Conflict("Duplicate client generated id"))?;
        let existing_attachment_ids = load_message_attachment_ids(conn, existing.id)?;
        if let Err(conflict) = validate_idempotent_message_payload(
            &existing,
            &prepared,
            stored_message.as_deref(),
            &existing_attachment_ids,
        ) {
            return Err(if return_conflict_copy {
                project_message_id_conflict(
                    conn,
                    (media, avatars),
                    existing,
                    prepared.sender_uid,
                    prepared.chat_id,
                    prepared.reply_root_id,
                )
                .await
            } else {
                conflict
            });
        }
        let response = hydrate_messages(
            conn,
            vec![existing],
            media,
            avatars,
            prepared.sender_uid,
            prepared.forwarded_bundle_id.zip(prepared.forwarded_preview),
            HydrationMode::Conversation,
        )
        .await?
        .into_iter()
        .next()
        .ok_or(AppError::Internal("Failed to build message response"))?;
        return Ok(SendMessageOutcome::Duplicate(Box::new(response)));
    };

    let bundle_preview = prepared.forwarded_bundle_id.zip(prepared.forwarded_preview);
    let associated = match prepared.attachments {
        PreparedAttachments::Uploads(ref ids) => {
            associate_uploads(conn, id, prepared.sender_uid, ids)?
        }
        PreparedAttachments::ForwardReferences(rows) => {
            insert_attachment_links(conn, id, &rows.iter().map(|row| row.id).collect::<Vec<_>>())?;
            rows
        }
    };
    validate_message(
        &prepared.message_type,
        prepared.message.as_deref(),
        prepared.sticker_id,
        &associated,
    )?;

    if prepared.publish_immediately && prepared.reply_root_id.is_none() {
        use crate::schema::groups::dsl as g_dsl;
        diesel::update(groups::table.filter(g_dsl::id.eq(prepared.chat_id)))
            .set((
                g_dsl::last_message_id.eq(Some(id)),
                g_dsl::last_message_at.eq(Some(now)),
            ))
            .execute(conn)?;
    }

    let response = hydrate_messages(
        conn,
        vec![inserted_msg.clone()],
        media,
        avatars,
        prepared.sender_uid,
        bundle_preview,
        HydrationMode::Sent {
            message_id: id,
            attachments: associated,
            origin: prepared.forward_origin,
        },
    )
    .await?
    .into_iter()
    .next()
    .ok_or(AppError::Internal("Failed to build message response"))?;
    let (member_uids, side_effects) = if prepared.publish_immediately {
        let side_effects = build_message_side_effects(
            conn,
            &response,
            prepared.sender_uid,
            prepared.chat_id,
            !is_system_message,
            prepared.forwarded_from_message_id.is_none(),
        )?;
        let member_uids = side_effects.broadcast_uids.clone();
        (member_uids, side_effects)
    } else {
        (
            Vec::new(),
            PendingSideEffects {
                ws_msg: std::sync::Arc::new(ServerWsMessage::Message(response.clone())),
                broadcast_uids: Vec::new(),
                push_job: None,
                notifications: Vec::new(),
            },
        )
    };

    Ok(SendMessageOutcome::Created(Box::new(SendMessageResult {
        inserted_message: inserted_msg,
        response,
        member_uids,
        side_effects,
    })))
}

/// Lock in a stable order before binding client-selected uploads to the new message.
fn associate_uploads(
    conn: &mut PgConnection,
    message_id: i64,
    sender_uid: i32,
    ids: &[i64],
) -> Result<Vec<Attachment>, AppError> {
    use crate::schema::attachments::dsl as a;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut rows = attachments::table
        .filter(a::id.eq_any(ids))
        .filter(a::deleted_at.is_null())
        .filter(a::uploader_uid.eq(sender_uid))
        .order(a::id.asc())
        .for_update()
        .select(Attachment::as_select())
        .load::<Attachment>(conn)?;
    let linked_count = message_attachments::table
        .filter(message_attachments::attachment_id.eq_any(ids))
        .count()
        .get_result::<i64>(conn)?;
    if rows.len() != ids.len() || linked_count != 0 {
        return Err(AppError::BadRequest("Invalid attachment selection"));
    }
    insert_attachment_links(conn, message_id, ids)?;
    rows.sort_unstable_by_key(|row| ids.iter().position(|id| *id == row.id));
    Ok(rows)
}

pub(super) fn insert_attachment_links(
    conn: &mut PgConnection,
    message_id: i64,
    ids: &[i64],
) -> Result<(), AppError> {
    let links = ids
        .iter()
        .enumerate()
        .map(|(position, &attachment_id)| {
            Ok(MessageAttachment {
                message_id,
                attachment_id,
                position: i16::try_from(position)
                    .map_err(|_| AppError::BadRequest("Too many attachments"))?,
            })
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    if !links.is_empty() {
        diesel::insert_into(message_attachments::table)
            .values(&links)
            .execute(conn)?;
    }
    Ok(())
}

pub(crate) const MESSAGE_ID_CONFLICT: &str =
    "clientGeneratedId already exists with different payload";

/// The caller selected `existing` by the requested client ID and authorized
/// the destination. Never extend that authorization to another conversation
/// or to an unpublished message. Forwarded bundles are immutable destination
/// snapshots; single-forward attribution also hydrates a live source reply.
pub(crate) async fn project_message_id_conflict(
    conn: &mut PgConnection,
    (media, avatars): (&MediaStore, &AvatarService),
    existing: Message,
    uid: i32,
    chat_id: i64,
    thread_id: Option<i64>,
) -> AppError {
    let conflict = AppError::Conflict(MESSAGE_ID_CONFLICT);
    if !has_conflict_scope(&existing, uid, chat_id, thread_id) {
        return conflict;
    }
    if let Some(origin_id) = existing
        .forwarded_from_message_id
        .filter(|_| existing.deleted_at.is_none())
    {
        let origin_chat = messages_schema::table
            .find(origin_id)
            .filter(messages_schema::is_published.eq(true))
            .select(messages_schema::chat_id)
            .first::<i64>(conn);
        if !origin_chat.is_ok_and(|origin_chat| {
            crate::services::forwarding::check_source_membership(conn, origin_chat, uid).is_ok()
        }) {
            return conflict;
        }
    }
    attach_metadata(conn, vec![existing], media, avatars, uid)
        .await
        .ok()
        .and_then(|mut responses| responses.pop())
        .filter(|response| {
            response.is_deleted
                || response.message_type != MessageType::Forwarded
                || response.forwarded_preview.is_some()
        })
        .map_or(conflict, |response| {
            AppError::MessageIdConflict(Box::new(response))
        })
}

fn has_conflict_scope(existing: &Message, uid: i32, chat_id: i64, thread_id: Option<i64>) -> bool {
    existing.is_published
        && existing.system_kind.is_none()
        && !matches!(existing.message_type, MessageType::System)
        && existing.sender_uid == uid
        && existing.chat_id == chat_id
        && existing.reply_root_id == thread_id
}

fn load_message_attachment_ids(conn: &mut PgConnection, message_id: i64) -> QueryResult<Vec<i64>> {
    message_attachments::table
        .filter(message_attachments::message_id.eq(message_id))
        .select(message_attachments::attachment_id)
        .order(message_attachments::position.asc())
        .load::<i64>(conn)
}

fn validate_idempotent_message_payload(
    existing: &Message,
    prepared: &PreparedMessageSend,
    stored_message: Option<&str>,
    existing_attachment_ids: &[i64],
) -> Result<(), AppError> {
    // Enrichment is mutable; the first accepted metadata wins and is not compared on replay.
    let attachment_ids_match = match &prepared.attachments {
        PreparedAttachments::Uploads(ids) => existing_attachment_ids == ids,
        PreparedAttachments::ForwardReferences(rows) => rows
            .iter()
            .map(|row| row.id)
            .eq(existing_attachment_ids.iter().copied()),
    };

    if existing.chat_id == prepared.chat_id
        && existing.sender_uid == prepared.sender_uid
        && existing.message.as_deref() == stored_message
        && existing.message_type == prepared.message_type
        && existing.system_kind == prepared.system_kind
        && existing.sticker_id == prepared.sticker_id
        && existing.reply_to_id == prepared.reply_to_id
        && existing.reply_root_id == prepared.reply_root_id
        && existing.forwarded_from_message_id == prepared.forwarded_from_message_id
        && existing.forwarded_bundle_id == prepared.forwarded_bundle_id
        && attachment_ids_match
    {
        return Ok(());
    }

    Err(AppError::Conflict(MESSAGE_ID_CONFLICT))
}

struct ReactionDetails {
    message_id: i64,
    emoji: String,
    count: i64,
    reacted_by_me: bool,
    reactor_uids: Vec<i32>,
}

#[derive(diesel::QueryableByName)]
struct SampledReactor {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pair_ordinal: i64,
    #[diesel(sql_type = diesel::sql_types::Integer)]
    user_uid: i32,
}

fn load_reaction_details(
    conn: &mut PgConnection,
    message_ids: &[i64],
    current_user_uid: i32,
) -> Vec<ReactionDetails> {
    if message_ids.is_empty() {
        return Vec::new();
    }

    let counts: Vec<(i64, String, i64)> = message_reactions::table
        .filter(message_reactions::message_id.eq_any(message_ids))
        .group_by((message_reactions::message_id, message_reactions::emoji))
        .select((
            message_reactions::message_id,
            message_reactions::emoji,
            diesel::dsl::count_star(),
        ))
        .order((
            message_reactions::message_id.asc(),
            diesel::dsl::count_star().desc(),
            diesel::dsl::min(message_reactions::created_at).asc(),
            message_reactions::emoji.asc(),
        ))
        .load(conn)
        .unwrap_or_default();

    if counts.is_empty() {
        return Vec::new();
    }

    let mut my_reactions: std::collections::HashSet<(i64, String)> = message_reactions::table
        .filter(message_reactions::message_id.eq_any(message_ids))
        .filter(message_reactions::user_uid.eq(current_user_uid))
        .select((message_reactions::message_id, message_reactions::emoji))
        .load::<(i64, String)>(conn)
        .unwrap_or_default()
        .into_iter()
        .collect();

    // LATERAL lets each pair use the ordered (message_id, emoji, created_at,
    // user_uid) index and stop after five rows rather than ranking all reactors.
    let pair_message_ids: Vec<i64> = counts.iter().map(|(id, _, _)| *id).collect();
    let pair_emojis: Vec<&str> = counts.iter().map(|(_, emoji, _)| emoji.as_str()).collect();
    let samples: Vec<SampledReactor> = diesel::sql_query(
        "SELECT pairs.ordinality AS pair_ordinal, sample.user_uid
         FROM unnest($1::bigint[], $2::text[]) WITH ORDINALITY AS pairs(message_id, emoji, ordinality)
         CROSS JOIN LATERAL (
             SELECT r.user_uid, r.created_at
             FROM message_reactions r
             WHERE r.message_id = pairs.message_id AND r.emoji = pairs.emoji
             ORDER BY r.created_at ASC, r.user_uid ASC
             LIMIT 5
         ) sample
         ORDER BY pairs.ordinality, sample.created_at ASC, sample.user_uid ASC",
    )
    .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(&pair_message_ids)
    .bind::<diesel::sql_types::Array<diesel::sql_types::Text>, _>(&pair_emojis)
    .load(conn)
    .unwrap_or_default();

    let mut details: Vec<ReactionDetails> = counts
        .into_iter()
        .map(|(message_id, emoji, count)| {
            let reacted_by_me = my_reactions.remove(&(message_id, emoji.clone()));
            ReactionDetails {
                message_id,
                emoji,
                count,
                reacted_by_me,
                reactor_uids: Vec::new(),
            }
        })
        .collect();
    for sample in samples {
        details[(sample.pair_ordinal - 1) as usize]
            .reactor_uids
            .push(sample.user_uid);
    }
    details
}

// ---------------------------------------------------------------------------
// attach_metadata (shared by messages, threads, pins)
// ---------------------------------------------------------------------------

/// Attach reply_to_message to a list of messages by fetching referenced messages in one query.
pub async fn attach_metadata(
    conn: &mut PgConnection,
    messages_to_process: Vec<Message>,
    media: &crate::services::media::MediaStore,
    avatars: &crate::services::avatars::AvatarService,
    current_user_uid: i32,
) -> Result<Vec<MessageResponse>, AppError> {
    hydrate_messages(
        conn,
        messages_to_process,
        media,
        avatars,
        current_user_uid,
        None,
        HydrationMode::Conversation,
    )
    .await
}

pub(crate) enum HydrationMode {
    Conversation,
    ForwardSources,
    Sent {
        message_id: i64,
        attachments: Vec<Attachment>,
        origin: Option<PreparedForwardOrigin>,
    },
    ForwardOrigin,
}

pub(crate) async fn hydrate_messages(
    conn: &mut PgConnection,
    messages_to_process: Vec<Message>,
    media: &crate::services::media::MediaStore,
    avatars: &crate::services::avatars::AvatarService,
    current_user_uid: i32,
    bundle_preview: Option<(i64, ForwardedMessagesPreviewSnapshot)>,
    mode: HydrationMode,
) -> Result<Vec<MessageResponse>, AppError> {
    let mut reply_target_contexts: std::collections::HashMap<
        i64,
        std::collections::HashSet<(i64, Option<i64>)>,
    > = std::collections::HashMap::new();
    for message in &messages_to_process {
        if let Some(reply_to_id) = message.reply_to_id {
            reply_target_contexts
                .entry(reply_to_id)
                .or_default()
                .insert((message.chat_id, message.reply_root_id));
        }
    }
    let mut reply_messages_map = HashMap::new();
    if matches!(mode, HydrationMode::ForwardSources) {
        for row in &messages_to_process {
            if row.is_published && reply_target_contexts.contains_key(&row.id) {
                reply_messages_map.insert(row.id, row.clone());
            }
        }
    }
    let missing_ids: Vec<_> = reply_target_contexts
        .keys()
        .copied()
        .filter(|id| !reply_messages_map.contains_key(id))
        .collect();
    for row in load_reply_messages(conn, &missing_ids).unwrap_or_default() {
        reply_messages_map.insert(row.id, row);
    }
    reply_messages_map.retain(|reply_id, reply_msg| {
        if reply_msg
            .system_kind
            .is_some_and(|kind| kind.is_membership())
        {
            return false;
        }
        reply_target_contexts.get(reply_id).is_some_and(|contexts| {
            contexts.iter().any(|(chat_id, thread_id)| {
                reply_msg.chat_id == *chat_id
                    && reply_in_scope(reply_msg.id, reply_msg.reply_root_id, *thread_id)
            })
        })
    });
    let pin_targets = super::message_previews::load_pin_targets(
        conn,
        messages_to_process
            .iter()
            .chain(reply_messages_map.values()),
    )?;
    let origin_only = matches!(mode, HydrationMode::ForwardOrigin);
    let interactive = !matches!(
        mode,
        HydrationMode::ForwardSources | HydrationMode::ForwardOrigin
    );
    let (sent_attachments, sent_origin) = match mode {
        HydrationMode::Sent {
            message_id,
            attachments,
            origin,
        } => (Some((message_id, attachments)), origin),
        _ => (None, None),
    };
    let mut forward_origins = crate::services::single_forwarding::ForwardOrigins::default();
    if let Err(error) = forward_origins.load(
        conn,
        if sent_origin.is_some() {
            &[]
        } else {
            &messages_to_process
        },
        reply_messages_map.values(),
        interactive,
    ) {
        tracing::error!(?error, "failed to load single-forward origins");
    }
    let forwarded_bundle_ids: Vec<i64> = messages_to_process
        .iter()
        .filter(|message| {
            message.deleted_at.is_none() && matches!(&message.message_type, MessageType::Forwarded)
        })
        .filter_map(|message| message.forwarded_bundle_id)
        .filter(|id| bundle_preview.as_ref().is_none_or(|(known, _)| known != id))
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    // Forwarded-list metadata needs only immutable preview JSON, not bundle payloads.
    let mut forwarded_bundle_previews =
        load_forwarded_bundle_previews(conn, &forwarded_bundle_ids)?;

    forwarded_bundle_previews.extend(bundle_preview);

    // Collect reaction details and mentions before resolving profiles/avatars so
    // all referenced UIDs (senders, replies, forwards, reactors, mentions) are
    // fetched in a single batch.
    let reacted_message_ids: Vec<i64> = messages_to_process
        .iter()
        .filter(|m| interactive && m.has_reactions)
        .map(|m| m.id)
        .collect();
    let reaction_details = load_reaction_details(conn, &reacted_message_ids, current_user_uid);

    let mut per_message_mentions: Vec<Vec<i32>> = Vec::with_capacity(messages_to_process.len());
    let mut all_uids = std::collections::HashSet::new();
    for m in &messages_to_process {
        all_uids.insert(m.sender_uid);
        if m.deleted_at.is_none() {
            if let Some(ref text) = m.message {
                let uids = extract_mention_uids(text);
                all_uids.extend(uids.iter().copied());
                per_message_mentions.push(uids);
                continue;
            }
        }
        per_message_mentions.push(Vec::new());
    }
    for reply_msg in reply_messages_map.values() {
        all_uids.insert(reply_msg.sender_uid);
        if reply_msg.deleted_at.is_none() {
            if let Some(ref text) = reply_msg.message {
                all_uids.extend(extract_mention_uids(text));
            }
        }
    }
    for preview in forwarded_bundle_previews.values() {
        collect_forwarded_preview_item_uids(&preview.messages, &mut all_uids);
    }
    forward_origins.collect_uids(&mut all_uids);
    if let Some(PreparedForwardOrigin::Source { sender_uid, .. }) = &sent_origin {
        all_uids.insert(*sender_uid);
    }
    for detail in &reaction_details {
        all_uids.extend(detail.reactor_uids.iter().copied());
    }
    let target_uids: Vec<i32> = all_uids.into_iter().collect();
    let user_avatars = avatars.lookup(&target_uids);
    let user_profiles = lookup_user_profiles(conn, &target_uids).unwrap_or_default();
    let mut resolved_origin = sent_origin.map(|origin| match origin {
        PreparedForwardOrigin::Source {
            chat_id,
            message_id,
            sender_uid,
        } => ForwardedFromInfo {
            original_chat_id: chat_id,
            original_message_id: message_id,
            sender: build_sender(sender_uid, &user_avatars, &user_profiles),
            original_reply_to: None,
        },
        PreparedForwardOrigin::Resolved(info) => info,
    });

    let mut message_attachments_map: std::collections::HashMap<i64, Vec<Attachment>> =
        std::collections::HashMap::new();
    if let Some((message_id, attachments)) = sent_attachments {
        if !attachments.is_empty() {
            message_attachments_map.insert(message_id, attachments);
        }
    }
    let attachment_message_ids: Vec<i64> = messages_to_process
        .iter()
        .filter(|_| !origin_only)
        .chain(reply_messages_map.values())
        .chain(forward_origins.replies())
        .filter(|m| {
            m.has_attachments
                && m.deleted_at.is_none()
                && !message_attachments_map.contains_key(&m.id)
        })
        .map(|m| m.id)
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    if !attachment_message_ids.is_empty() {
        let attachments: Vec<(i64, Attachment)> = match message_attachments::table
            .inner_join(attachments::table)
            .filter(message_attachments::message_id.eq_any(&attachment_message_ids))
            .order((
                message_attachments::message_id.asc(),
                message_attachments::position.asc(),
            ))
            .select((message_attachments::message_id, Attachment::as_select()))
            .load(conn)
        {
            Ok(attachments) => attachments,
            Err(err) => {
                tracing::error!(
                    error = ?err,
                    message_ids = ?attachment_message_ids,
                    "attach_metadata: failed to load attachments"
                );
                Vec::new()
            }
        };
        for (msg_id, att) in attachments {
            message_attachments_map.entry(msg_id).or_default().push(att);
        }
    }

    let sticker_ids: Vec<i64> = messages_to_process
        .iter()
        .filter(|m| m.deleted_at.is_none())
        .filter_map(|m| m.sticker_id)
        .chain(
            reply_messages_map
                .values()
                .filter_map(|reply_msg| reply_msg.sticker_id),
        )
        .chain(
            forward_origins
                .replies()
                .filter(|reply| reply.deleted_at.is_none())
                .filter_map(|reply| reply.sticker_id),
        )
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    let sticker_rows = load_sticker_rows(conn, &sticker_ids).unwrap_or_default();
    let favorited_sticker_ids = if interactive {
        load_favorited_sticker_ids(conn, current_user_uid, &sticker_ids).unwrap_or_default()
    } else {
        Default::default()
    };

    let thread_counts_map =
        load_thread_reply_counts(conn, &messages_to_process).unwrap_or_default();

    // --- Reactions ---
    let mut reaction_summaries_map: std::collections::HashMap<i64, Vec<ReactionSummary>> =
        std::collections::HashMap::new();
    for detail in reaction_details {
        let reactors = if detail.reactor_uids.is_empty() {
            None
        } else {
            Some(
                detail
                    .reactor_uids
                    .into_iter()
                    .map(|uid| ReactionReactor {
                        uid,
                        name: user_profiles
                            .get(&uid)
                            .and_then(|profile| profile.username.clone()),
                        avatar_url: user_avatars.get(&uid).cloned().flatten(),
                        sort_index: None,
                    })
                    .collect(),
            )
        };
        reaction_summaries_map
            .entry(detail.message_id)
            .or_default()
            .push(ReactionSummary {
                emoji: detail.emoji,
                count: detail.count,
                reacted_by_me: Some(detail.reacted_by_me),
                reactors,
            });
    }

    let sticker_emojis = sticker_rows
        .iter()
        .map(|(&id, (sticker, _))| (id, sticker.emoji.clone()))
        .collect();
    let mut responses = Vec::with_capacity(messages_to_process.len());
    for (idx, m) in messages_to_process.into_iter().enumerate() {
        let reply_to_message = m
            .reply_to_id
            .and_then(|reply_id| reply_messages_map.get(&reply_id))
            .filter(|reply_msg| {
                reply_msg.chat_id == m.chat_id
                    && reply_in_scope(reply_msg.id, reply_msg.reply_root_id, m.reply_root_id)
            })
            .map(|reply_msg| {
                if reply_msg.deleted_at.is_none()
                    && reply_msg.has_attachments
                    && message_attachments_map
                        .get(&reply_msg.id)
                        .is_none_or(|attachments| attachments.is_empty())
                {
                    tracing::warn!(
                        reply_id = reply_msg.id,
                        parent_message_id = m.id,
                        chat_id = m.chat_id,
                        "attach_metadata: reply message has_attachments=true but no attachments were hydrated"
                    );
                }

                let mut preview = build_message_preview(
                    MessagePreviewInput {
                        metadata: reply_msg.metadata.as_ref().and_then(super::link_previews::preview_metadata),
                        system_kind: reply_msg.system_kind,
                        forwarded_from_name: forward_origins.name_for(reply_msg, &user_profiles),
                        id: reply_msg.id,
                        client_generated_id: reply_msg.client_generated_id.clone(),
                        created_at: reply_msg.created_at,
                        sender: build_sender(reply_msg.sender_uid, &user_avatars, &user_profiles),
                        message: reply_msg.message.clone(),
                        message_type: reply_msg.message_type.clone(),
                        sticker_id: reply_msg.sticker_id,
                        attachments: attachment_previews(&message_attachments_map, reply_msg.id),
                        deleted_at: reply_msg.deleted_at,
                        mention_source: reply_msg.message.clone(),
                        mention_uids: None,
                    },
                    &sticker_emojis,
                    &user_avatars,
                    &user_profiles,
                );
                preview.pin_target_preview = pin_targets.get(&reply_msg.id).cloned().map(Box::new);
                Box::new(preview)
            });

        let mut attachments = Vec::new();
        if m.deleted_at.is_none() {
            if let Some(atts) = message_attachments_map.get(&m.id) {
                for att in atts {
                    attachments.push(AttachmentResponse {
                        id: att.id,
                        url: media.public_url(&att.external_reference),
                        state: att.deleted_at.is_some().into(),
                        kind: att.kind.clone(),
                        size: att.size,
                        file_name: att.file_name.clone(),
                        width: att.width,
                        height: att.height,
                    });
                }
            }
        }

        let is_deleted = m.deleted_at.is_some();
        let forwarded_bundle_id =
            if !is_deleted && matches!(&m.message_type, MessageType::Forwarded) {
                m.forwarded_bundle_id
            } else {
                None
            };
        let forwarded_preview = forwarded_bundle_id
            .and_then(|bundle_id| forwarded_bundle_previews.get(&bundle_id))
            .map(|preview| {
                forwarded_messages_preview_response(
                    preview.total,
                    preview.contains_forwarded_messages,
                    &preview.messages,
                    &user_avatars,
                    &user_profiles,
                )
            });
        let forwarded_from = resolved_origin.take().or_else(|| {
            forward_origins.info_for(
                &m,
                &user_avatars,
                &user_profiles,
                &sticker_emojis,
                &message_attachments_map,
            )
        });
        let can_jump_to_original_reply = forwarded_from
            .as_ref()
            .is_some_and(|origin| {
                interactive && forward_origins.can_jump_to_original_reply(&m, origin)
            })
            .then_some(true);
        let metadata = m.metadata.as_ref().and_then(|value| {
            match super::link_previews::project_metadata(value, media, Utc::now()) {
                Ok(metadata) => Some(metadata),
                Err(_) => {
                    tracing::warn!(message_id = m.id, "Invalid stored message metadata");
                    None
                }
            }
        });
        let forwarded_thread_reply_count = stored_forwarded_thread_reply_count(&m);
        let audio_pending = !is_deleted && m.audio_pending();
        let (message, system_links) = super::system_messages::decode(&m.message_type, m.message);
        let mut response = MessageResponse {
            pin_target_preview: pin_targets.get(&m.id).cloned().map(Box::new),
            system_kind: m.system_kind,
            system_links,
            forwarded_from,
            can_jump_to_original_reply,
            id: m.id,
            message: if is_deleted { None } else { message },
            metadata,
            audio_pending,
            message_type: m.message_type,
            sticker: m.sticker_id.filter(|_| !is_deleted).and_then(|id| {
                sticker_rows.get(&id).map(|(sticker, row)| {
                    build_message_sticker_response(
                        media,
                        sticker,
                        row,
                        favorited_sticker_ids.contains(&id),
                    )
                })
            }),
            reply_root_id: m.reply_root_id,
            client_generated_id: m.client_generated_id,
            sender: build_sender(m.sender_uid, &user_avatars, &user_profiles),
            chat_id: m.chat_id,
            created_at: m.created_at,
            is_edited: m.updated_at.is_some(),
            is_deleted,
            has_attachments: !is_deleted && m.has_attachments,
            thread_info: thread_counts_map
                .get(&m.id)
                .map(|&reply_count| ThreadInfo { reply_count }),
            forwarded_thread_reply_count,
            reply_to_message,
            attachments,
            reactions: reaction_summaries_map.remove(&m.id).unwrap_or_default(),
            mentions: {
                per_message_mentions[idx]
                    .iter()
                    .map(|&uid| build_mention_info(uid, &user_avatars, &user_profiles))
                    .collect()
            },
            forwarded_bundle_id,
            forwarded_preview,
        };
        redact_deleted_message_response(&mut response);
        responses.push(response);
    }
    Ok(responses)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::{
        build_forwarded_bundle_ref_snapshot, build_forwarded_message_snapshot,
        build_forwarded_preview_items, build_forwarded_preview_payload, build_message_preview,
        build_push_preview_bundle, collect_forwarded_bundle_item_uids, extract_mention_uids,
        forwarded_reply_response, message_is_visible_in_thread_scope, parse_attachment_ids,
        redact_deleted_message_response, render_push_mentions, sticker_preview_text,
        validate_message, validate_message_shape, ForwardedBundlePayloadItem,
        ForwardedMessageSnapshot, ForwardedReplyResponse, ForwardedReplySnapshot,
        ForwardedStickerSnapshot, ForwardedStickerSnapshotDetails, MentionInfo, MessagePreview,
        MessagePreviewAttachment, MessagePreviewInput, MessageResponse,
        MessageSendAuthorizationError, PreparedMessageSend, ReactionSummary, StickerMediaResponse,
        StickerSummary,
    };
    use crate::{
        dto::{attachments::AttachmentResponse, users::User},
        errors::AppError,
        models::{Attachment, GroupKind, Message, MessageType, TranscodeStatus},
        services::{media::test_media_store as media_store, social::DmSendAuthorizationError},
    };
    use axum::{http::StatusCode, response::IntoResponse};
    use chrono::{TimeZone, Utc};
    use serde_json::json;
    use std::collections::{HashMap, HashSet};

    #[test]
    fn database_upload_selection_rejects_foreign_and_linked_attachments() {
        use diesel::{connection::SimpleConnection, Connection};

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = diesel::PgConnection::establish(&url).unwrap();
        conn.test_transaction::<(), AppError, _>(|conn| {
            conn.batch_execute(
                "INSERT INTO groups(id, name) VALUES (-87400, 'attachment-selection');
                 INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id, created_at)
                 VALUES (-87401, -87400, 1, 'text', 'attachment-selection-one', NOW()),
                        (-87402, -87400, 1, 'text', 'attachment-selection-two', NOW());
                 INSERT INTO attachments(id, uploader_uid, kind, external_reference, size, created_at, file_name)
                 VALUES (-87410, 1, 'image/png', 'one', 1, NOW(), 'one'),
                        (-87411, 1, 'image/png', 'two', 1, NOW(), 'two'),
                        (-87412, 2, 'image/png', 'foreign', 1, NOW(), 'foreign');"
            )?;
            assert!(matches!(super::associate_uploads(conn, -87401, 1, &[-87412]), Err(AppError::BadRequest(_))));
            let rows = super::associate_uploads(conn, -87401, 1, &[-87411, -87410])?;
            assert_eq!(rows.iter().map(|row| row.id).collect::<Vec<_>>(), [-87411, -87410]);
            assert_eq!(super::load_message_attachment_ids(conn, -87401)?, [-87411, -87410]);
            assert!(matches!(super::associate_uploads(conn, -87402, 1, &[-87410]), Err(AppError::BadRequest(_))));
            super::insert_attachment_links(conn, -87402, &[-87411, -87410])?;
            conn.batch_execute("DELETE FROM message_attachments WHERE message_id = -87401")?;
            super::insert_attachment_links(conn, -87401, &[-87410, -87411])?;
            assert_eq!(super::load_message_attachment_ids(conn, -87401)?, [-87410, -87411]);
            assert_eq!(super::load_message_attachment_ids(conn, -87402)?, [-87411, -87410]);
            conn.batch_execute("UPDATE attachments SET deleted_at = NOW(), width = 320, height = 240 WHERE id = -87410")?;
            let rows = super::super::attachment_snapshots::load_attachment_responses(
                conn, &media_store("https://media.example"), [-87410, -87411, -87410, -87999],
            )?;
            assert_eq!(rows.len(), 2);
            assert_eq!(rows[&-87410].state, crate::dto::attachments::AttachmentState::Unavailable);
            assert_eq!((rows[&-87410].width, rows[&-87410].height), (Some(320), Some(240)));
            assert!(!rows.contains_key(&-87999));
            Ok(())
        });
    }

    #[test]
    fn attachment_snapshot_loader_propagates_database_errors() {
        use diesel::{connection::SimpleConnection, Connection};

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = diesel::PgConnection::establish(&url).unwrap();
        conn.batch_execute("CREATE TEMP TABLE attachments (id bigint PRIMARY KEY)")
            .unwrap();
        assert!(
            super::super::attachment_snapshots::load_attachment_responses(
                &mut conn,
                &media_store("https://media.example"),
                [1],
            )
            .is_err()
        );
    }

    #[test]
    fn reply_validation_accepts_recalled_targets_in_the_same_conversation() {
        use diesel::{connection::SimpleConnection, Connection};

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = diesel::PgConnection::establish(&url).expect("connect to test database");
        conn.batch_execute(
            "CREATE TEMP TABLE messages (
                 id bigint PRIMARY KEY, chat_id bigint NOT NULL, reply_root_id bigint,
                 system_kind system_message_kind, is_published boolean NOT NULL, deleted_at timestamptz
             );
             INSERT INTO messages VALUES
                 (10, 1, NULL, NULL, TRUE, now()),
                 (11, 1, 10, NULL, TRUE, now()),
                 (12, 1, NULL, NULL, FALSE, NULL),
                 (13, 1, NULL, 'member_joined', TRUE, NULL);",
        )
        .unwrap();

        for (thread_id, target) in [(None, 10), (Some(10), 10), (Some(10), 11)] {
            super::validate_reply_target(&mut conn, 1, thread_id, target).unwrap();
        }
        for (chat_id, thread_id, target) in [
            (1, None, 11),
            (1, Some(20), 11),
            (2, None, 10),
            (1, None, 12),
        ] {
            assert!(matches!(
                super::validate_reply_target(&mut conn, chat_id, thread_id, target),
                Err(AppError::NotFound(_))
            ));
        }
        assert!(matches!(
            super::validate_reply_target(&mut conn, 1, None, 13),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn reaction_details_bound_samples_preserve_counts_and_own_flags() {
        use diesel::{connection::SimpleConnection, Connection};

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = diesel::PgConnection::establish(&url).expect("connect to test database");
        conn.batch_execute(
            "CREATE TEMP TABLE message_reactions (
                 message_id bigint NOT NULL, user_uid integer NOT NULL,
                 emoji varchar(32) NOT NULL, created_at timestamptz NOT NULL,
                 chat_id bigint NOT NULL, thread_id bigint,
                 PRIMARY KEY (message_id, user_uid, emoji)
             );
             INSERT INTO message_reactions (message_id, user_uid, emoji, chat_id, created_at)
             SELECT 1, n, 'alpha', 10,
                    '2026-01-01 00:00:00+00'::timestamptz + ((n - 1) / 2) * interval '1 second'
             FROM generate_series(100, 1, -1) n;
             INSERT INTO message_reactions (message_id, user_uid, emoji, chat_id, thread_id, created_at) VALUES
                 (1, 99, 'beta', 10, NULL, '2026-01-01 00:00:03+00'),
                 (1, 7, 'beta', 10, NULL, '2026-01-01 00:00:01+00'),
                 (1, 3, 'beta', 10, NULL, '2026-01-01 00:00:01+00'),
                 (2, 50, 'alpha', 10, 1, '2026-01-01 00:00:00+00'),
                 (3, 99, 'ignored', 20, NULL, '2026-01-01 00:00:00+00');",
        )
        .unwrap();

        let details = super::load_reaction_details(&mut conn, &[1, 2], 99);
        assert_eq!(details.len(), 3);
        assert_eq!(
            (
                details[0].message_id,
                details[0].emoji.as_str(),
                details[0].count
            ),
            (1, "alpha", 100)
        );
        assert!(details[0].reacted_by_me);
        assert_eq!(details[0].reactor_uids, [1, 2, 3, 4, 5]);
        assert_eq!(
            (
                details[1].message_id,
                details[1].emoji.as_str(),
                details[1].count
            ),
            (1, "beta", 3)
        );
        assert!(details[1].reacted_by_me);
        assert_eq!(details[1].reactor_uids, [3, 7, 99]);
        assert_eq!(
            (
                details[2].message_id,
                details[2].emoji.as_str(),
                details[2].count
            ),
            (2, "alpha", 1)
        );
        assert!(!details[2].reacted_by_me);
        assert_eq!(details[2].reactor_uids, [50]);
        assert!(super::load_reaction_details(&mut conn, &[], 99).is_empty());
    }

    fn attachment(kind: &str) -> Attachment {
        Attachment {
            id: 1,
            uploader_uid: Some(7),
            file_name: "file.bin".to_string(),
            kind: kind.to_string(),
            external_reference: "attachments/file.bin".to_string(),
            size: 10,
            created_at: Utc
                .timestamp_millis_opt(1_700_000_000_000)
                .single()
                .unwrap(),
            deleted_at: None,
            width: None,
            height: None,
        }
    }

    #[test]
    fn validate_message_enforces_type_composition_rules() {
        // Text: needs content, and only visual attachments.
        assert!(validate_message(&MessageType::Text, Some("hi"), None, &[]).is_ok());
        assert!(validate_message(&MessageType::Text, Some("  "), None, &[]).is_err());
        assert!(
            validate_message(&MessageType::Text, None, None, &[attachment("image/png")]).is_ok()
        );
        assert!(validate_message(
            &MessageType::Text,
            Some("hi"),
            None,
            &[attachment("application/pdf")]
        )
        .is_err());

        // File: needs at least one attachment and cannot carry a caption.
        assert!(
            validate_message(&MessageType::File, None, None, &[attachment("image/png")]).is_ok()
        );
        assert!(validate_message(
            &MessageType::File,
            Some("caption"),
            None,
            &[attachment("application/pdf")]
        )
        .is_err());
        assert!(validate_message(&MessageType::File, None, None, &[]).is_err());

        // Audio: exactly one audio attachment and no text.
        assert!(
            validate_message(&MessageType::Audio, None, None, &[attachment("audio/ogg")]).is_ok()
        );
        assert!(validate_message(
            &MessageType::Audio,
            Some("caption"),
            None,
            &[attachment("audio/ogg")]
        )
        .is_err());

        // Sticker: requires an ID, rejects text and attachments.
        assert!(validate_message(&MessageType::Sticker, None, Some(5), &[]).is_ok());
        assert!(validate_message(&MessageType::Sticker, None, None, &[]).is_err());
        assert!(validate_message(&MessageType::Sticker, Some("hi"), Some(5), &[]).is_err());
        assert!(validate_message(
            &MessageType::Sticker,
            None,
            Some(5),
            &[attachment("image/png")]
        )
        .is_err());

        // A sticker ID never belongs on another message type.
        assert!(validate_message(&MessageType::Text, Some("hi"), Some(5), &[]).is_err());
    }

    /// The pre-insert gate keeps a malformed sticker payload out of the database,
    /// so it cannot surface as a foreign-key 500 or be accepted by an idempotent
    /// retry that never reaches the row-aware rules.
    #[test]
    fn validate_message_shape_rejects_sticker_payloads_without_loading_rows() {
        assert!(validate_message_shape(&MessageType::Sticker, None, Some(5)).is_ok());
        assert!(validate_message_shape(&MessageType::Sticker, Some("caption"), Some(5)).is_err());
        assert!(validate_message_shape(&MessageType::Sticker, None, None).is_err());
        assert!(validate_message_shape(&MessageType::Text, Some("hi"), Some(5)).is_err());

        // Row-dependent rules stay out of the pre-insert gate.
        assert!(validate_message_shape(&MessageType::Text, None, None).is_ok());
        assert!(validate_message_shape(&MessageType::File, None, None).is_ok());
    }

    fn message(id: i64, patch: impl FnOnce(&mut Message)) -> Message {
        let mut message = Message {
            system_kind: None,
            forwarded_from_message_id: None,
            id,
            message: Some(format!("message {id}")),
            metadata: None,
            message_type: MessageType::Text,
            reply_to_id: None,
            reply_root_id: None,
            client_generated_id: format!("client-{id}"),
            sender_uid: 7,
            chat_id: 10,
            created_at: Utc
                .timestamp_millis_opt(1_700_000_000_000 + id)
                .single()
                .unwrap(),
            updated_at: None,
            deleted_at: None,
            has_attachments: false,
            has_thread: false,
            has_reactions: false,
            sticker_id: None,
            is_published: true,
            transcode_status: TranscodeStatus::None,
            forwarded_bundle_id: None,
        };
        patch(&mut message);
        message
    }

    fn sender() -> User {
        User {
            uid: 7,
            avatar_url: None,
            name: Some("Alice".to_string()),
            gender: 0,
            user_group: None,
        }
    }

    fn attachment_response() -> AttachmentResponse {
        AttachmentResponse {
            id: 1,
            url: "https://example.com/secret.png".to_string(),
            state: crate::dto::attachments::AttachmentState::Available,
            kind: "image/png".to_string(),
            size: 123,
            file_name: "secret.png".to_string(),
            width: Some(100),
            height: Some(100),
        }
    }

    fn sticker_response() -> StickerSummary {
        StickerSummary {
            id: 1,
            emoji: "🙂".to_string(),
            name: Some("smile".to_string()),
            description: None,
            created_at: Utc::now(),
            is_favorited: false,
            media: StickerMediaResponse {
                id: 2,
                url: "https://example.com/sticker.webp".to_string(),
                content_type: "image/webp".to_string(),
                size: 456,
                width: Some(128),
                height: Some(128),
            },
        }
    }

    fn forwarded_sticker_snapshot() -> ForwardedStickerSnapshot {
        ForwardedStickerSnapshot {
            id: 1,
            details: Some(ForwardedStickerSnapshotDetails {
                media_id: 2,
                media_storage_key: "stickers/smile.webp".to_owned(),
                emoji: "🙂".to_owned(),
                name: Some("smile".to_owned()),
                description: None,
                created_at: Utc.with_ymd_and_hms(2026, 11, 23, 0, 0, 0).unwrap(),
                content_type: "image/webp".to_owned(),
                size: 456,
                width: Some(128),
                height: Some(128),
            }),
        }
    }

    #[test]
    fn unavailable_forwarded_snapshots_project_tombstones_without_source_lookup() {
        let mut attachment = attachment("image/png");
        attachment.id = 3;
        attachment.deleted_at = Some(Utc::now());
        let source = message(10, |_| {});
        assert!(matches!(
            build_forwarded_message_snapshot(
                &source,
                vec![attachment.clone()],
                &HashMap::new(),
                None,
                None,
            ),
            Err(AppError::BadRequest(
                "Messages with unavailable attachments cannot be forwarded"
            ))
        ));
        let mut snapshot =
            build_forwarded_message_snapshot(&source, Vec::new(), &HashMap::new(), None, None)
                .unwrap();
        snapshot.attachments = vec![
            crate::dto::attachments::AttachmentSnapshot { id: 3 },
            crate::dto::attachments::AttachmentSnapshot { id: 999 },
            crate::dto::attachments::AttachmentSnapshot { id: 3 },
        ];
        let item = ForwardedBundlePayloadItem::MessageSnapshot { snapshot };
        let preview = super::preview_snapshot_from_item(&item, &HashMap::new(), &|id| {
            (id == 3).then(|| MessagePreviewAttachment {
                kind: "image/png".to_owned(),
            })
        });
        assert_eq!(
            serde_json::to_value(&preview.attachments).unwrap(),
            json!([{"kind": "image/png"}, {"kind": "image/png"}])
        );
        let mut projected = attachment_response();
        projected.id = 3;
        projected.state = crate::dto::attachments::AttachmentState::Unavailable;
        projected.url = "https://media.example/attachments/old.png".into();
        projected.width = Some(320);
        projected.height = Some(240);
        let response = super::forwarded_bundle_item_response(
            &media_store("https://media.example"),
            &item,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::from([(3, projected)]),
        );
        assert_eq!(response.attachments.len(), 2);
        assert_eq!(
            response.attachments[0].state,
            crate::dto::attachments::AttachmentState::Unavailable
        );
        assert_eq!(
            response.attachments[0].url,
            "https://media.example/attachments/old.png"
        );
        assert_eq!(
            (
                response.attachments[0].width,
                response.attachments[0].height
            ),
            (Some(320), Some(240))
        );
    }

    #[test]
    fn forwarded_sticker_writes_the_legacy_shape_and_reads_id_only_records() {
        let source = message(10, |message| {
            message.message_type = MessageType::Sticker;
            message.message = None;
            message.sticker_id = Some(1);
        });
        let snapshot = build_forwarded_message_snapshot(
            &source,
            vec![attachment("image/png")],
            &HashMap::from([(1, forwarded_sticker_snapshot())]),
            None,
            None,
        )
        .expect("sticker snapshot");

        let value = serde_json::to_value(&snapshot).expect("serialize durable sticker snapshot");
        assert_eq!(
            value["sticker"],
            json!({
                "id": "1",
                "mediaId": "2",
                "mediaStorageKey": "stickers/smile.webp",
                "emoji": "🙂",
                "name": "smile",
                "description": null,
                "createdAt": "2026-11-23T00:00:00Z",
                "contentType": "image/webp",
                "size": 456,
                "width": 128,
                "height": 128,
            })
        );
        let restored: ForwardedMessageSnapshot = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(restored).unwrap(), value);
        let mut reference = value.clone();
        reference["sticker"] = json!({ "id": "1" });
        let restored: ForwardedMessageSnapshot = serde_json::from_value(reference).unwrap();
        let sticker = restored.sticker.as_ref().unwrap();
        assert_eq!(sticker.id, 1);
        assert!(sticker.details.is_none());
        let mut current = sticker_response();
        current.emoji = "🎉".to_owned();
        let preview = super::preview_snapshot_from_item(
            &ForwardedBundlePayloadItem::MessageSnapshot { snapshot: restored },
            &HashMap::from([(1, current)]),
            &|_| None,
        );
        assert_eq!(preview.sticker.unwrap().emoji, "🎉");
        assert!(value["reply"].is_null());
        assert_eq!(value["attachments"], json!([{"id": "1"}]));
    }

    #[test]
    fn link_preview_forward_snapshot_is_immutable_and_projects_current_media() {
        let mut source = message(10, |message| {
            message.metadata = Some(json!({"linkPreviews": [
                {"url":"https://ready.example/", "status":"ready", "title":"Original",
                 "image":{"storageKey":"link-previews/image.webp","width":32,"height":24}},
                {"url":"https://pending.example/", "status":"pending", "expiresAt":"2030-01-01T00:00:00Z"}
            ]}));
        });
        let snapshot =
            build_forwarded_message_snapshot(&source, Vec::new(), &HashMap::new(), None, None)
                .unwrap();
        source.metadata = None;
        source.message = None;
        let mut old = serde_json::to_value(&snapshot).unwrap();
        old.as_object_mut().unwrap().remove("metadata");
        let legacy: ForwardedMessageSnapshot = serde_json::from_value(old).unwrap();
        assert!(legacy.metadata.is_none());
        let item = ForwardedBundlePayloadItem::MessageSnapshot { snapshot };
        let response = super::forwarded_bundle_item_response(
            &media_store("https://new.example"),
            &item,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
        );
        let metadata = response.metadata.unwrap();
        assert_eq!(metadata.link_previews.len(), 1);
        assert_eq!(metadata.link_previews[0].title.as_deref(), Some("Original"));
        assert_eq!(
            metadata.link_previews[0].image.as_ref().unwrap().url,
            "https://new.example/link-previews/image.webp"
        );
        assert!(metadata.link_previews[0].expires_at.is_none());
    }

    #[test]
    fn old_redacted_reply_contains_no_recoverable_preview() {
        let reply: ForwardedReplySnapshot =
            serde_json::from_value(json!({"kind": "redacted"})).unwrap();
        assert!(matches!(
            reply,
            ForwardedReplySnapshot::External { preview: None }
        ));
    }

    #[test]
    fn forwarded_bundle_ref_rejects_missing_source_bundle_preview() {
        let source = message(1, |message| {
            message.message_type = MessageType::Forwarded;
            message.forwarded_bundle_id = Some(100);
        });

        assert!(matches!(
            build_forwarded_bundle_ref_snapshot(&source, &HashMap::new(), None, None),
            Err(AppError::BadRequest("Forwarded source bundle not found"))
        ));
    }

    #[test]
    fn forwarded_internal_reply_preview_comes_from_selected_snapshot() {
        let source = ForwardedBundlePayloadItem::MessageSnapshot {
            snapshot: ForwardedMessageSnapshot {
                forwarded_thread_reply_count: None,
                original_message_id: 1,
                original_chat_id: 20,
                message: Some("source".to_string()),
                message_type: MessageType::Text,
                sender_uid: 7,
                original_created_at: Utc::now(),
                sticker: None,
                reply: Some(ForwardedReplySnapshot::Internal {
                    original_message_id: 2,
                }),
                attachments: Vec::new(),
                metadata: None,
                mention_uids: Vec::new(),
            },
        };
        let target = ForwardedBundlePayloadItem::MessageSnapshot {
            snapshot: ForwardedMessageSnapshot {
                forwarded_thread_reply_count: None,
                original_message_id: 2,
                original_chat_id: 20,
                message: Some("captured target".to_string()),
                message_type: MessageType::Text,
                sender_uid: 8,
                original_created_at: Utc::now(),
                sticker: None,
                reply: None,
                attachments: vec![
                    crate::dto::attachments::AttachmentSnapshot { id: 3 },
                    crate::dto::attachments::AttachmentSnapshot { id: 999 },
                ],
                metadata: None,
                mention_uids: Vec::new(),
            },
        };
        let items = [source, target];
        let items_by_original_message_id = items
            .iter()
            .map(|item| (super::forwarded_bundle_item_original_message_id(item), item))
            .collect();
        let mut attachment = attachment_response();
        attachment.id = 3;
        let reply = match &items[0] {
            ForwardedBundlePayloadItem::MessageSnapshot { snapshot } => forwarded_reply_response(
                snapshot.reply.as_ref(),
                &items_by_original_message_id,
                &HashMap::new(),
                &HashMap::new(),
                &HashMap::new(),
                &HashMap::from([(3, attachment)]),
            ),
            ForwardedBundlePayloadItem::ForwardedBundleRef { .. } => unreachable!(),
        };

        assert!(matches!(
            reply,
            Some(ForwardedReplyResponse::Internal {
                original_message_id: 2,
                preview,
            }) if preview.message.as_deref() == Some("captured target")
                && preview.attachments.len() == 1
                && preview.attachments[0].kind == "image/png"
        ));
    }

    #[test]
    fn forwarded_preview_items_are_compact_and_limited() {
        let item =
            |id, sender_uid, mention_uids, reply| ForwardedBundlePayloadItem::MessageSnapshot {
                snapshot: ForwardedMessageSnapshot {
                    forwarded_thread_reply_count: (id == 1).then_some(12),
                    original_message_id: id,
                    original_chat_id: 20,
                    message: Some(format!("message {id}")),
                    message_type: MessageType::Text,
                    sender_uid,
                    original_created_at: Utc::now(),
                    sticker: Some(forwarded_sticker_snapshot()),
                    reply,
                    attachments: vec![crate::dto::attachments::AttachmentSnapshot { id: id * 10 }],
                    metadata: None,
                    mention_uids,
                },
            };
        let items = vec![
            item(
                1,
                6,
                vec![7],
                Some(ForwardedReplySnapshot::Internal {
                    original_message_id: 4,
                }),
            ),
            item(2, 10, Vec::new(), None),
            item(3, 11, Vec::new(), None),
            item(4, 12, Vec::new(), None),
        ];

        let preview_items =
            build_forwarded_preview_items(&items, &HashMap::from([(10, "image/png".to_owned())]));
        let preview =
            build_forwarded_preview_payload(&preview_items).expect("preview serialization");
        assert_eq!(
            preview.as_array().map(Vec::len),
            Some(super::FORWARDED_PREVIEW_LIMIT)
        );
        assert_eq!(preview[0]["mentionUids"], json!([7]));
        assert_eq!(preview[0]["forwardedThreadReplyCount"], json!(12));
        assert!(preview[1].get("forwardedThreadReplyCount").is_none());
        assert_eq!(preview[0]["attachments"], json!([{ "kind": "image/png" }]));
        let restored: Vec<super::ForwardedMessagePreviewSnapshot> =
            serde_json::from_value(preview.clone()).unwrap();
        assert_eq!(serde_json::to_value(restored).unwrap(), preview);
        assert_eq!(preview[0]["sticker"], json!({ "emoji": "🙂" }));
        assert!(preview[0].get("reply").is_none());
        assert!(!preview.to_string().contains("private/storage-key"));
        assert!(!preview.to_string().contains("private.png"));

        let mut uids = HashSet::new();
        collect_forwarded_bundle_item_uids(&items, &mut uids);
        assert!(uids.is_superset(&HashSet::from([6, 7, 10, 11, 12])));
    }

    #[test]
    fn parse_attachment_ids_preserves_request_order() {
        let raw = vec!["30".to_string(), "10".to_string(), "20".to_string()];

        assert_eq!(parse_attachment_ids(&raw).unwrap(), vec![30, 10, 20]);
    }

    #[test]
    fn sticker_preview_text_includes_emoji_when_available() {
        assert_eq!(sticker_preview_text(Some("🙂")), "[Sticker] 🙂");
        assert_eq!(sticker_preview_text(None), "[Sticker]");
    }

    #[test]
    fn render_mentions_as_text_preserves_cjk_text() {
        let text = "@[uid:7] 你好，世界";
        let mentions = vec![MentionInfo {
            uid: 7,
            username: Some("Alice".to_string()),
            avatar_url: None,
            gender: 0,
            user_group: None,
        }];

        assert_eq!(
            render_push_mentions(text, &mentions, false).0,
            "@Alice 你好，世界"
        );
    }

    #[test]
    fn push_mentions_record_only_active_labels_after_expanding_names_in_utf16() {
        let mentions = [MentionInfo {
            uid: 7,
            username: Some("😀@Everyone".into()),
            avatar_url: None,
            gender: 0,
            user_group: None,
        }];
        let text = "@[uid:7] @[all] `@[all]` @Everyone @[all]";
        let (rendered, offsets) = render_push_mentions(text, &mentions, true);
        assert_eq!(
            rendered,
            "@😀@Everyone @Everyone `@[all]` @Everyone @Everyone"
        );
        assert_eq!(
            offsets,
            [
                "@😀@Everyone ".encode_utf16().count(),
                "@😀@Everyone @Everyone `@[all]` @Everyone "
                    .encode_utf16()
                    .count(),
            ]
        );
        let (literal, offsets) = render_push_mentions(text, &mentions, false);
        assert_eq!(literal, "@😀@Everyone @[all] `@[all]` @Everyone @[all]");
        assert!(offsets.is_empty());
        let (bounded, offsets) = render_push_mentions(&"@[all]".repeat(1000), &[], true);
        assert_eq!(bounded, "@Everyone".repeat(100) + "…");
        assert_eq!(offsets.len(), 100);
        let (late, offsets) = render_push_mentions(&("😀".repeat(100) + "@[all]"), &[], true);
        assert_eq!(late, "😀".repeat(100) + "…");
        assert!(offsets.is_empty());
    }

    #[test]
    fn extract_mention_uids_keeps_scanning_after_cjk_text() {
        let text = "@[uid:7] 你好 @[uid:8]";
        assert_eq!(extract_mention_uids(text), vec![7, 8]);
    }

    #[test]
    fn render_mentions_as_text_leaves_invalid_tokens_untouched() {
        let text = "@[user:7] 你好";
        let mentions = vec![MentionInfo {
            uid: 7,
            username: Some("Alice".to_string()),
            avatar_url: None,
            gender: 0,
            user_group: None,
        }];

        assert_eq!(render_push_mentions(text, &mentions, false).0, text);
        assert!(extract_mention_uids(text).is_empty());
    }

    #[test]
    fn idempotent_message_payload_accepts_identical_top_level_message() {
        let existing = test_message();
        let prepared = test_prepared_message();

        assert!(super::validate_idempotent_message_payload(
            &existing,
            &prepared,
            Some("hello"),
            &[10, 11]
        )
        .is_ok());
    }

    #[test]
    fn idempotent_system_message_payload_compares_event_identity() {
        use crate::models::SystemMessageKind;
        let existing = Message {
            message_type: MessageType::System,
            system_kind: Some(SystemMessageKind::MemberJoined),
            ..test_message()
        };
        let mut prepared = PreparedMessageSend {
            message_type: MessageType::System,
            system_kind: existing.system_kind,
            ..test_prepared_message()
        };
        assert!(super::validate_idempotent_message_payload(
            &existing,
            &prepared,
            Some("hello"),
            &[10, 11]
        )
        .is_ok());
        prepared.system_kind = Some(SystemMessageKind::MemberLeft);
        assert!(super::validate_idempotent_message_payload(
            &existing,
            &prepared,
            Some("hello"),
            &[10, 11]
        )
        .is_err());
    }

    #[test]
    fn idempotent_message_payload_ignores_enriched_metadata() {
        let mut existing = test_message();
        existing.metadata = Some(serde_json::json!({"linkPreviews": []}));
        let prepared = test_prepared_message();

        assert!(super::validate_idempotent_message_payload(
            &existing,
            &prepared,
            Some("hello"),
            &[10, 11]
        )
        .is_ok());
    }

    #[test]
    fn idempotent_message_payload_rejects_different_text() {
        let existing = test_message();
        let prepared = PreparedMessageSend {
            message: Some("different".to_string()),
            ..test_prepared_message()
        };

        assert!(matches!(
            super::validate_idempotent_message_payload(
                &existing,
                &prepared,
                Some("different"),
                &[10, 11]
            ),
            Err(super::AppError::Conflict(_))
        ));
    }

    #[test]
    fn idempotent_message_payload_rejects_different_thread_context() {
        let existing = Message {
            reply_root_id: Some(99),
            ..test_message()
        };
        let prepared = test_prepared_message();

        assert!(matches!(
            super::validate_idempotent_message_payload(
                &existing,
                &prepared,
                Some("hello"),
                &[10, 11]
            ),
            Err(super::AppError::Conflict(_))
        ));
    }

    #[test]
    fn idempotent_message_payload_rejects_different_attachment_set() {
        let existing = test_message();
        let prepared = test_prepared_message();

        assert!(matches!(
            super::validate_idempotent_message_payload(
                &existing,
                &prepared,
                Some("hello"),
                &[10, 12]
            ),
            Err(super::AppError::Conflict(_))
        ));
    }

    #[test]
    fn idempotent_message_payload_rejects_different_attachment_order() {
        let existing = test_message();
        let prepared = test_prepared_message();

        assert!(matches!(
            super::validate_idempotent_message_payload(
                &existing,
                &prepared,
                Some("hello"),
                &[11, 10]
            ),
            Err(super::AppError::Conflict(_))
        ));
    }

    #[test]
    fn idempotent_message_payload_accepts_audio_with_original_attachment_id() {
        let existing = Message {
            message_type: MessageType::Audio,
            message: Some(String::new()),
            has_attachments: true,
            transcode_status: TranscodeStatus::Done,
            ..test_message()
        };
        let prepared = PreparedMessageSend {
            message_type: MessageType::Audio,
            message: Some(String::new()),
            attachments: super::PreparedAttachments::Uploads(vec![55]),
            publish_immediately: false,
            ..test_prepared_message()
        };

        assert!(
            super::validate_idempotent_message_payload(&existing, &prepared, Some(""), &[55])
                .is_ok()
        );
    }

    #[test]
    fn outbox_conflict_scope_excludes_other_senders_and_private_records() {
        let mut existing = test_message();
        assert!(super::has_conflict_scope(&existing, 7, 42, None));
        assert!(!super::has_conflict_scope(&existing, 8, 42, None));
        assert!(!super::has_conflict_scope(&existing, 7, 43, None));
        assert!(!super::has_conflict_scope(&existing, 7, 42, Some(1)));
        existing.is_published = false;
        assert!(!super::has_conflict_scope(&existing, 7, 42, None));
        existing.is_published = true;
        existing.message_type = MessageType::System;
        assert!(!super::has_conflict_scope(&existing, 7, 42, None));
    }

    fn test_message() -> Message {
        Message {
            system_kind: None,
            forwarded_from_message_id: None,
            id: 1,
            message: Some("hello".to_string()),
            metadata: None,
            message_type: MessageType::Text,
            reply_to_id: Some(5),
            reply_root_id: None,
            client_generated_id: "client-1".to_string(),
            sender_uid: 7,
            chat_id: 42,
            created_at: Utc::now(),
            updated_at: None,
            deleted_at: None,
            has_attachments: true,
            has_thread: false,
            has_reactions: false,
            sticker_id: None,
            is_published: true,
            transcode_status: TranscodeStatus::None,
            forwarded_bundle_id: None,
        }
    }

    fn test_prepared_message() -> PreparedMessageSend {
        PreparedMessageSend {
            system_kind: None,
            forwarded_from_message_id: None,
            chat_id: 42,
            chat_kind: GroupKind::Group,
            forwarded_bundle_id: None,
            forwarded_preview: None,
            forward_origin: None,
            sender_uid: 7,
            message: Some("hello".to_string()),
            metadata: None,
            message_type: MessageType::Text,
            sticker_id: None,
            reply_to_id: Some(5),
            reply_root_id: None,
            client_generated_id: "client-1".to_string(),
            attachments: super::PreparedAttachments::Uploads(vec![10, 11]),
            publish_immediately: true,
        }
    }

    #[tokio::test]
    async fn database_all_mention_keeps_one_recipient_snapshot_on_retry_and_edit() {
        use super::{
            authorize_message_send, send_client_message, write_prepared_message,
            SendMessageOutcome, SendPreparedMessageDeps,
        };
        use crate::dto::{
            messages::UpdateMessageBody, rpc::messages::ForwardTarget, ws::ServerWsMessage,
        };
        use crate::schema::message_mentions as mm;
        use crate::services::{
            api::chats::messages::{patch_message, PatchMessageDeps},
            link_previews::LinkPreviewService,
            single_forwarding::{capture_single_forward, SingleForwardDeps},
            ws_registry::ConnectionRegistry,
        };
        use diesel::{
            connection::{InstrumentationEvent, SimpleConnection},
            prelude::*,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let pool = crate::state::DbPool::builder()
            .max_size(1)
            .build(diesel::r2d2::ConnectionManager::new(url))
            .unwrap();
        let mut conn = pool.get().unwrap();
        conn.begin_test_transaction().unwrap();
        conn.batch_execute(
            "INSERT INTO groups (id, name) VALUES (-87490, 'all mention');
            INSERT INTO groups (id, name, kind, dm_uid1, dm_uid2) VALUES (-87492, '', 'dm', 9, 1900087490);
            INSERT INTO friendships (uid1, uid2, initiated_by) VALUES (9, 1900087490, 9);
            INSERT INTO group_membership (chat_id, uid, role) VALUES
                (-87490, 7, 'admin'), (-87490, 8, 'member'), (-87490, 9, 'member'),
                (-87492, 9, 'member'), (-87492, 1900087490, 'admin');
            INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at)
                VALUES (-87491, 'text', 'ordinary-reply-target', 8, -87490, NOW());",
        )
        .unwrap();
        let generator = Arc::new(crate::utils::ids::new_generator(0));
        let media = media_store("https://media.example");
        let metrics = Arc::new(crate::metrics::Metrics::new());
        let avatars = Arc::new(crate::services::avatars::AvatarService::new(
            None,
            metrics.avatars.clone(),
        ));
        let registry = Arc::new(ConnectionRegistry::new(metrics.ws.clone()));
        let previews = LinkPreviewService::start(
            pool.clone(),
            media.clone(),
            avatars.clone(),
            registry.clone(),
            Default::default(),
        );
        let send_authorized = async |conn: &mut PgConnection, mut prepared: PreparedMessageSend| {
            let target = authorize_message_send(
                conn,
                prepared.chat_id,
                prepared.reply_root_id,
                prepared.sender_uid,
                &[],
            )
            .unwrap();
            prepared.chat_kind = target.kind;
            send_client_message(
                conn,
                SendPreparedMessageDeps {
                    id_gen: &generator,
                    media: &media,
                    avatars: &avatars,
                    metrics: &metrics,
                },
                &target,
                prepared,
            )
            .await
            .unwrap()
        };
        let send = PreparedMessageSend {
            chat_id: -87490,
            message: Some("@[all] @[uid:8] `@[all]` @[all]".into()),
            reply_to_id: Some(-87491),
            attachments: Default::default(),
            client_generated_id: "all-mention-send".into(),
            ..test_prepared_message()
        };
        let role_reads = Arc::new(AtomicUsize::new(0));
        let count = role_reads.clone();
        conn.set_instrumentation(move |event: InstrumentationEvent<'_>| {
            if matches!(event, InstrumentationEvent::StartQuery { query, .. }
                if query.to_string().contains(r#""group_membership"."role""#))
            {
                count.fetch_add(1, Ordering::Relaxed);
            }
        });
        let SendMessageOutcome::Created(sent) = send_authorized(&mut conn, send.clone()).await
        else {
            panic!("first send was a duplicate")
        };
        assert_eq!(role_reads.load(Ordering::Relaxed), 1);
        let recipients = HashSet::from([8, 9]);
        let job = sent.side_effects.push_job.unwrap();
        assert_eq!(job.mentioned_uids, recipients);
        assert!(job.body_preview.unwrap().ends_with("`@[all]` @Everyone"));
        assert_eq!(job.message_preview.all_mention_offsets.len(), 2);
        assert!(sent.response.metadata.as_ref().unwrap().mentions_everyone);
        assert_eq!(sent.side_effects.notifications.len(), 2);
        assert_eq!(sent.response.mentions.len(), 1);
        let message = sent.inserted_message;
        conn.batch_execute(
            "INSERT INTO group_membership (chat_id, uid) VALUES (-87490, 10);
            UPDATE group_membership SET role = 'member' WHERE chat_id = -87490 AND uid = 7",
        )
        .unwrap();
        let SendMessageOutcome::Duplicate(retry) = send_authorized(&mut conn, send.clone()).await
        else {
            panic!("retry created a second message")
        };
        assert!(retry.metadata.as_ref().unwrap().mentions_everyone);
        let rows = |conn: &mut PgConnection| {
            mm::table
                .filter(mm::message_id.eq(message.id))
                .select(mm::mentioned_uid)
                .order(mm::mentioned_uid.asc())
                .load::<i32>(conn)
                .unwrap()
        };
        let edit = async |conn: &mut PgConnection, message: &Message, text: &str| {
            patch_message(
                message.sender_uid,
                message.chat_id,
                message.id,
                UpdateMessageBody {
                    message: text.to_owned(),
                    attachment_ids: vec![],
                    metadata: None,
                },
                conn,
                PatchMessageDeps {
                    media: &media,
                    avatars: &avatars,
                    ws_registry: &registry,
                    message_search: &None,
                    link_previews: &previews,
                    restricted_user_group_ids: &[],
                },
            )
            .await
            .unwrap()
        };
        let retained = edit(&mut conn, &message, "still @[all]").await;
        assert!(retained.metadata.unwrap().mentions_everyone);
        assert_eq!(rows(&mut conn), vec![8, 9]);
        let unread = crate::services::unread::UnreadService::new();
        for (uid, expected) in [
            (7, vec![]),
            (8, vec![message.id]),
            (9, vec![message.id]),
            (10, vec![]),
        ] {
            assert_eq!(
                unread
                    .list_chat_unread_mentions(&mut conn, uid, send.chat_id, None, None, 10)
                    .unwrap(),
                expected
            );
        }
        assert!(unread
            .list_chat_unread_mentions(&mut conn, 8, send.chat_id, Some(message.id), None, 10)
            .unwrap()
            .is_empty());
        let forward = async |conn: &mut PgConnection, uid| {
            let original = crate::schema::messages::table
                .find(message.id)
                .first(conn)
                .unwrap();
            capture_single_forward(
                conn,
                SingleForwardDeps {
                    media: &media,
                    avatars: &avatars,
                },
                uid,
                &ForwardTarget {
                    chat_id: send.chat_id,
                    thread_id: None,
                    client_generated_id: uuid::Uuid::new_v4().to_string(),
                },
                GroupKind::Group,
                &original,
                false,
            )
            .await
            .unwrap()
        };
        let forwarded = forward(&mut conn, 8).await;
        let SendMessageOutcome::Created(copy) =
            write_prepared_message(&mut conn, &generator, &media, &avatars, forwarded)
                .await
                .unwrap()
        else {
            panic!("first forward was a duplicate")
        };
        assert!(copy.side_effects.notifications.is_empty());
        assert!(copy.response.metadata.as_ref().unwrap().mentions_everyone);
        assert!(copy
            .side_effects
            .push_job
            .unwrap()
            .mentioned_uids
            .is_empty());
        let listeners = [9, 10].map(|uid| registry.register(uid, "edit-test".into()).1);
        edit(
            &mut conn,
            &message,
            "@[all] @[uid:7] @[uid:9] @[uid:10] @[uid:11]",
        )
        .await;
        assert_eq!(rows(&mut conn), vec![8, 9, 10]);
        let notifications = listeners.map(|mut events| {
            std::iter::from_fn(|| events.try_recv().ok())
                .filter(|event| matches!(event.as_ref(), ServerWsMessage::Notification(_)))
                .count()
        });
        assert_eq!(notifications, [0, 1]);
        edit(&mut conn, &message, "still @[all]").await;
        assert_eq!(rows(&mut conn), vec![8, 9]);
        let removed = edit(&mut conn, &message, "only @[uid:8]").await;
        assert!(!removed.metadata.is_some_and(|m| m.mentions_everyone));
        assert_eq!(rows(&mut conn), vec![8]);
        let plain = edit(&mut conn, &message, "@[all]").await;
        assert!(!plain.metadata.is_some_and(|m| m.mentions_everyone));
        assert_eq!(plain.message.as_deref(), Some("@[all]"));
        let remaining = mm::table
            .filter(mm::message_id.eq(message.id))
            .select((mm::mentioned_uid, mm::kind))
            .load::<(i32, crate::models::MentionKind)>(&mut conn)
            .unwrap();
        assert_eq!(remaining, vec![(8, crate::models::MentionKind::Reply)]);
        conn.batch_execute(
            "UPDATE group_membership SET role = 'admin' WHERE chat_id = -87490 AND uid = 7",
        )
        .unwrap();
        let forwarded = forward(&mut conn, 7).await;
        let SendMessageOutcome::Created(copy) = send_authorized(&mut conn, forwarded).await else {
            panic!("expected a new forward")
        };
        assert_eq!(copy.response.message.as_deref(), Some("@[all]"));
        assert!(!copy.response.metadata.is_some_and(|m| m.mentions_everyone));
        assert!(copy
            .side_effects
            .push_job
            .unwrap()
            .mentioned_uids
            .is_empty());
        for (uid, chat_id, root) in [
            (8, send.chat_id, None),
            (1_900_087_490, -87492, None),
            (7, send.chat_id, Some(message.id)),
        ] {
            let literal = PreparedMessageSend {
                sender_uid: uid,
                chat_id,
                reply_root_id: root,
                reply_to_id: None,
                message: Some("@[all] @[uid:9]".into()),
                client_generated_id: uuid::Uuid::new_v4().to_string(),
                ..send.clone()
            };
            let SendMessageOutcome::Created(saved) = send_authorized(&mut conn, literal).await
            else {
                panic!("expected a new ordinary message")
            };
            assert_eq!(saved.response.message.as_deref(), Some("@[all] @[uid:9]"));
            assert!(!saved.response.metadata.is_some_and(|m| m.mentions_everyone));
            let job = saved.side_effects.push_job.unwrap();
            assert_eq!(job.mentioned_uids, HashSet::from([9]));
            assert!(job.body_preview.unwrap().starts_with("@[all] "));
            assert!(job.message_preview.all_mention_offsets.is_empty());
            let edited = edit(
                &mut conn,
                &saved.inserted_message,
                "updated @[all] @[uid:9]",
            )
            .await;
            assert!(!edited.metadata.is_some_and(|m| m.mentions_everyone));
        }

        let personal = edit(&mut conn, &message, "only @[uid:8] `@[all]`").await;
        assert!(!personal.metadata.is_some_and(|m| m.mentions_everyone));
        assert_eq!(rows(&mut conn), vec![8]);
        let mut listeners =
            [7, 8, 9, 10].map(|uid| registry.register(uid, "new-broadcast".into()).1);
        let mut count_notifications = || {
            listeners.each_mut().map(|events| {
                std::iter::from_fn(|| events.try_recv().ok())
                    .filter(|event| matches!(event.as_ref(), ServerWsMessage::Notification(_)))
                    .count()
            })
        };
        let added = edit(&mut conn, &message, "@[all] @[all] @[uid:8]").await;
        assert!(added.metadata.unwrap().mentions_everyone);
        assert_eq!(rows(&mut conn), vec![8, 9, 10]);
        assert_eq!(count_notifications(), [0, 0, 1, 1]);

        conn.batch_execute("INSERT INTO group_membership (chat_id, uid) VALUES (-87490, 12)")
            .unwrap();
        edit(&mut conn, &message, "still @[all]").await;
        assert_eq!(rows(&mut conn), vec![8, 9, 10]);
        assert_eq!(count_notifications(), [0; 4]);
        edit(&mut conn, &message, "@[all] @[uid:12]").await;
        assert_eq!(rows(&mut conn), vec![8, 9, 10, 12]);
        let removed = edit(&mut conn, &message, "only @[uid:8] @[uid:12]").await;
        assert!(!removed.metadata.is_some_and(|m| m.mentions_everyone));
        assert_eq!(rows(&mut conn), vec![8, 12]);
        assert_eq!(count_notifications(), [0; 4]);
    }

    #[test]
    fn build_push_preview_bundle_uses_typed_invite_preview() {
        let response = super::MessageResponse {
            pin_target_preview: None,
            audio_pending: false,
            system_kind: None,
            system_links: None,
            forwarded_from: None,
            can_jump_to_original_reply: None,
            id: 1,
            message: Some("abc123".to_string()),
            metadata: None,
            message_type: MessageType::Invite,
            sticker: None,
            reply_root_id: None,
            client_generated_id: "cgid".to_string(),
            sender: User {
                uid: 7,
                avatar_url: None,
                name: Some("Alice".to_string()),
                gender: 0,
                user_group: None,
            },
            chat_id: 10,
            created_at: Utc::now(),
            is_edited: false,
            is_deleted: false,
            has_attachments: false,
            thread_info: None,
            forwarded_thread_reply_count: None,
            reply_to_message: None,
            attachments: Vec::new(),
            reactions: Vec::new(),
            mentions: Vec::new(),
            forwarded_bundle_id: None,
            forwarded_preview: None,
        };

        let preview = build_push_preview_bundle(&response);
        assert_eq!(preview.body_preview, Some("sent an invite".to_string()));
        assert_eq!(preview.message_preview.message_type, MessageType::Invite);
        assert_eq!(preview.message_preview.message, None);
    }

    fn audio_preview() -> MessagePreview {
        MessagePreview {
            pin_target_preview: None,
            metadata: None,
            system_kind: None,
            system_links: None,
            forwarded_from_name: None,
            id: 42,
            client_generated_id: "cgid".to_string(),
            created_at: Utc::now(),
            sender: User {
                uid: 7,
                avatar_url: None,
                name: Some("Alice".to_string()),
                gender: 0,
                user_group: None,
            },
            message: Some("voice".to_string()),
            message_type: MessageType::Audio,
            sticker: None,
            attachments: vec![MessagePreviewAttachment {
                kind: "audio/webm".to_string(),
            }],
            is_deleted: false,
            mentions: Vec::new(),
        }
    }

    #[test]
    fn serializes_reply_to_message_type_and_camel_case_keys() {
        let value = serde_json::to_value(audio_preview()).expect("serialize reply_to_message");
        assert_eq!(value["clientGeneratedId"], json!("cgid"));
        assert_eq!(value["messageType"], json!("audio"));
        assert_eq!(value["isDeleted"], json!(false));
        assert_eq!(value["attachments"], json!([{"kind": "audio/webm"}]));
        assert!(value.get("message_type").is_none());
    }

    #[test]
    fn thread_scope_visibility_allows_only_deleted_root_shell_exception() {
        let root_id = 10;
        let deleted_root = message(root_id, |message| {
            message.deleted_at = Some(Utc::now());
            message.has_thread = true;
        });
        let deleted_reply = message(11, |message| {
            message.reply_root_id = Some(root_id);
            message.deleted_at = Some(Utc::now());
        });
        let deleted_non_root = message(12, |message| {
            message.deleted_at = Some(Utc::now());
        });
        let visible_reply = message(13, |message| {
            message.reply_root_id = Some(root_id);
        });

        assert!(message_is_visible_in_thread_scope(&deleted_root, root_id));
        assert!(!message_is_visible_in_thread_scope(&deleted_reply, root_id));
        assert!(!message_is_visible_in_thread_scope(
            &deleted_non_root,
            root_id
        ));
        assert!(message_is_visible_in_thread_scope(&visible_reply, root_id));
    }

    #[test]
    fn deleted_message_response_redaction_preserves_metadata_only() {
        let mut response = MessageResponse {
            pin_target_preview: Some(Box::new(audio_preview())),
            audio_pending: false,
            system_kind: None,
            system_links: Some(crate::dto::messages::SystemMessageLinks {
                uid: Some(42),
                message_id: Some(99),
            }),
            forwarded_from: None,
            can_jump_to_original_reply: None,
            id: 10,
            message: Some("secret root".to_string()),
            metadata: Some(crate::dto::link_previews::MessageMetadataResponse {
                mentions_everyone: false,
                link_previews: vec![crate::dto::link_previews::LinkPreviewResponse {
                    url: "https://example.com/".to_string(),
                    status: crate::dto::link_previews::LinkPreviewStatus::Ready,
                    expires_at: None,
                    title: Some("secret".to_string()),
                    description: None,
                    image: None,
                }],
            }),
            message_type: MessageType::Text,
            sticker: Some(sticker_response()),
            reply_root_id: None,
            client_generated_id: "client-10".to_string(),
            sender: sender(),
            chat_id: 1,
            created_at: Utc::now(),
            is_edited: true,
            is_deleted: true,
            has_attachments: true,
            thread_info: Some(super::ThreadInfo { reply_count: 2 }),
            forwarded_thread_reply_count: Some(12),
            reply_to_message: None,
            attachments: vec![attachment_response()],
            reactions: vec![ReactionSummary {
                emoji: "👍".to_string(),
                count: 1,
                reacted_by_me: Some(true),
                reactors: None,
            }],
            mentions: vec![MentionInfo {
                uid: 9,
                username: Some("Mentioned".to_string()),
                avatar_url: None,
                gender: 0,
                user_group: None,
            }],
            forwarded_bundle_id: None,
            forwarded_preview: None,
        };

        redact_deleted_message_response(&mut response);
        assert!(response.forwarded_thread_reply_count.is_none());

        assert_eq!(response.id, 10);
        assert_eq!(response.client_generated_id, "client-10");
        assert_eq!(response.sender.uid, 7);
        assert!(response.is_edited);
        assert!(response.is_deleted);
        assert_eq!(
            response.thread_info.as_ref().map(|info| info.reply_count),
            Some(2)
        );
        assert_eq!(response.message, None);
        assert!(response.metadata.is_none());
        assert!(response.system_links.is_none());
        assert!(response.pin_target_preview.is_none());
        assert!(response.sticker.is_none());
        assert!(!response.has_attachments);
        assert!(response.attachments.is_empty());
        assert!(response.reactions.is_empty());
        assert!(response.mentions.is_empty());
    }

    #[test]
    fn system_message_previews_decode_storage_and_redact_deleted_links() {
        for deleted_at in [None, Some(Utc::now())] {
            let preview = build_message_preview(
                MessagePreviewInput {
                    metadata: None,
                    system_kind: Some(crate::models::SystemMessageKind::MemberAdded),
                    forwarded_from_name: None,
                    id: 10,
                    client_generated_id: "system-10".into(),
                    created_at: Utc::now(),
                    sender: sender(),
                    message: Some(crate::services::system_messages::with_user(
                        "added 小花".into(),
                        42,
                    )),
                    message_type: MessageType::System,
                    sticker_id: None,
                    attachments: vec![],
                    deleted_at,
                    mention_source: None,
                    mention_uids: None,
                },
                &HashMap::new(),
                &HashMap::new(),
                &HashMap::new(),
            );
            assert_eq!(
                preview.system_kind,
                Some(crate::models::SystemMessageKind::MemberAdded)
            );
            assert_eq!(
                serde_json::to_value(&preview).unwrap()["systemKind"],
                "member_added"
            );
            if deleted_at.is_some() {
                assert!(preview.message.is_none());
                assert!(preview.system_links.is_none());
            } else {
                assert_eq!(preview.message.as_deref(), Some("added 小花"));
                assert_eq!(preview.system_links.unwrap().uid, Some(42));
            }
        }
    }

    #[test]
    fn build_message_preview_deleted_message_clears_sensitive_data() {
        let sticker_map = HashMap::from([(42, "🙂".to_string())]);
        let preview = build_message_preview(
            MessagePreviewInput {
                metadata: Some(crate::dto::link_previews::MessageMetadataResponse {
                    mentions_everyone: false,
                    link_previews: vec![],
                }),
                system_kind: None,
                forwarded_from_name: None,
                id: 10,
                client_generated_id: "client-10".to_string(),
                created_at: Utc::now(),
                sender: sender(),
                message: Some("secret root".to_string()),
                message_type: MessageType::Text,
                sticker_id: Some(42),
                attachments: vec![MessagePreviewAttachment {
                    kind: "image/png".to_string(),
                }],
                deleted_at: Some(Utc::now()),
                mention_source: Some("@mention".to_string()),
                mention_uids: None,
            },
            &sticker_map,
            &HashMap::new(),
            &HashMap::new(),
        );

        assert_eq!(preview.id, 10);
        assert_eq!(preview.client_generated_id, "client-10");
        assert_eq!(preview.sender.uid, 7);
        assert!(preview.is_deleted);
        assert!(preview.metadata.is_none());
        assert_eq!(preview.message, None);
        assert!(preview.sticker.is_none());
        assert!(preview.attachments.is_empty());
        assert!(preview.mentions.is_empty());
    }
    #[test]
    fn message_send_authorization_errors_preserve_http_statuses() {
        let status = |error| AppError::from(error).into_response().status();

        assert_eq!(
            status(MessageSendAuthorizationError::NotChatMember),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status(MessageSendAuthorizationError::ThreadRootNotFound),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            status(MessageSendAuthorizationError::ThreadRootNotText),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(MessageSendAuthorizationError::DirectMessage(
                DmSendAuthorizationError::FriendshipRequired,
            )),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status(MessageSendAuthorizationError::DirectMessage(
                DmSendAuthorizationError::Blocked,
            )),
            StatusCode::FORBIDDEN
        );
    }

    /// Edit-sync is kind-aware: dropping an @mention on the message's reply
    /// target downgrades their row to kind='reply' instead of deleting it, an
    /// unrelated dropped mention is still deleted, and adding an @mention over
    /// an existing reply row upgrades it to kind='mention'. Requires a test
    /// database (`WETTY_TEST_DATABASE_URL`); skipped otherwise.
    #[test]
    fn sync_edited_message_mentions_preserves_reply_rows() {
        use crate::models::MentionKind;
        use crate::schema::message_mentions;
        use crate::schema::messages as messages_schema;
        use diesel::prelude::*;
        use std::sync::atomic::{AtomicI64, Ordering};

        let url = match std::env::var("WETTY_TEST_DATABASE_URL") {
            Ok(u) => u,
            Err(_) => {
                eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
                return;
            }
        };
        let mut conn = diesel::PgConnection::establish(&url).expect("connect to test database");

        static SEQ: AtomicI64 = AtomicI64::new(9_876_576_000);
        let chat_id = SEQ.fetch_add(1, Ordering::SeqCst);
        let target_msg = SEQ.fetch_add(1, Ordering::SeqCst);
        let reply_msg = SEQ.fetch_add(1, Ordering::SeqCst);
        let editor: i32 = 4245;
        let target_author: i32 = 4246;
        let other_mentioned: i32 = 4247;

        let result = conn.transaction::<(), AppError, _>(|conn| {
            diesel::sql_query("INSERT INTO groups (id, name) VALUES ($1, 'edit-sync-test')")
                .bind::<diesel::sql_types::BigInt, _>(chat_id)
                .execute(conn)?;
            for uid in [editor, target_author, other_mentioned] {
                diesel::sql_query("INSERT INTO group_membership (chat_id, uid) VALUES ($1, $2)")
                    .bind::<diesel::sql_types::BigInt, _>(chat_id)
                    .bind::<diesel::sql_types::Integer, _>(uid)
                    .execute(conn)?;
            }
            // The reply target's author is `target_author`.
            diesel::sql_query(
                "INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at) \
                 VALUES ($1, 'text', $2, $3, $4, NOW())",
            )
            .bind::<diesel::sql_types::BigInt, _>(target_msg)
            .bind::<diesel::sql_types::Text, _>(format!("cg-{chat_id}-{target_msg}"))
            .bind::<diesel::sql_types::Integer, _>(target_author)
            .bind::<diesel::sql_types::BigInt, _>(chat_id)
            .execute(conn)?;
            diesel::sql_query(
                "INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, reply_to_id, message, created_at) \
                 VALUES ($1, 'text', $2, $3, $4, $5, $6, NOW())",
            )
            .bind::<diesel::sql_types::BigInt, _>(reply_msg)
            .bind::<diesel::sql_types::Text, _>(format!("cg-{chat_id}-{reply_msg}"))
            .bind::<diesel::sql_types::Integer, _>(editor)
            .bind::<diesel::sql_types::BigInt, _>(chat_id)
            .bind::<diesel::sql_types::BigInt, _>(target_msg)
            .bind::<diesel::sql_types::Text, _>(
                format!("hello @[uid:{target_author}] @[uid:{other_mentioned}]"),
            )
            .execute(conn)?;
            for uid in [target_author, other_mentioned] {
                diesel::sql_query(
                    "INSERT INTO message_mentions (message_id, mentioned_uid, chat_id, thread_root_id, created_at, kind) \
                     VALUES ($1, $2, $3, NULL, NOW(), 'mention')",
                )
                .bind::<diesel::sql_types::BigInt, _>(reply_msg)
                .bind::<diesel::sql_types::Integer, _>(uid)
                .bind::<diesel::sql_types::BigInt, _>(chat_id)
                .execute(conn)?;
            }

            let mut message: Message = messages_schema::table
                .filter(messages_schema::id.eq(reply_msg))
                .first(conn)?;

            // Edit 1: drop both @mentions. The reply target keeps a downgraded
            // row; the unrelated mention is deleted.
            crate::services::messages::sync_edited_message_mentions(
                conn,
                &message,
                "hello there",
                editor,
                Utc::now(),
                false,
            )?;
            let kinds: Vec<MentionKind> = message_mentions::table
                .filter(message_mentions::message_id.eq(reply_msg))
                .select(message_mentions::kind)
                .load(conn)?;
            assert_eq!(kinds, vec![MentionKind::Reply]);

            // Edit 2: re-add the reply target as an @mention. The reply row is
            // upgraded to kind='mention' (mention wins).
            message.message = Some("hello there".to_string());
            let added = crate::services::messages::sync_edited_message_mentions(
                conn,
                &message,
                "hello there @[uid:4246]",
                editor,
                Utc::now(),
                false,
            )?;
            assert_eq!(added, vec![target_author]);
            let kinds: Vec<MentionKind> = message_mentions::table
                .filter(message_mentions::message_id.eq(reply_msg))
                .select(message_mentions::kind)
                .load(conn)?;
            assert_eq!(kinds, vec![MentionKind::Mention]);

            Err(AppError::Internal("rollback"))
        });

        assert!(result.is_err(), "transaction should roll back");
    }
}
