//! Message domain: composition rules, sending, previews and response hydration.
//!
//! Handlers own HTTP concerns and delegate here, so background services never
//! need to reach into a handler module for message logic.

pub(super) use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub(super) use chrono::{DateTime, Utc};
pub(super) use diesel::prelude::*;
pub(super) use diesel::PgConnection;

pub(super) use crate::features::messages::previews::load_message_previews;

pub(super) use crate::db::schema::{
    attachments, forwarded_bundles, group_membership, groups, media, message_attachments,
    message_mentions, message_reactions, messages as messages_schema, stickers,
    user_favorite_stickers,
};
pub(super) use crate::dto::attachments::{AttachmentResponse, AttachmentSnapshot};
pub(super) use crate::dto::messages::{
    ForwardedBundlePayloadItem, ForwardedBundleRefSnapshot, ForwardedFromInfo,
    ForwardedMessagePreviewResponse, ForwardedMessagePreviewSnapshot, ForwardedMessageResponse,
    ForwardedMessageSnapshot, ForwardedMessagesPreviewResponse, ForwardedMessagesPreviewSnapshot,
    ForwardedMessagesResponse, ForwardedReplyResponse, ForwardedReplySnapshot,
    ForwardedStickerSnapshot, ForwardedStickerSnapshotDetails, MentionInfo, MessagePreview,
    MessagePreviewAttachment, MessagePreviewSticker, MessageResponse, ReactionReactor,
    ReactionSummary, ThreadInfo,
};
pub(super) use crate::dto::stickers::{StickerMediaResponse, StickerSummary};
pub(super) use crate::dto::users::User;
pub(super) use crate::dto::ws::{NotificationPayload, NotificationType, ServerWsMessage};
pub(super) use crate::errors::AppError;
pub(super) use crate::features::chats::speaking;
pub(super) use crate::features::chats::speaking::SpeakingAction;
pub(super) use crate::features::social::graph as social;
pub(super) use crate::features::social::graph::DmSendAuthorizationError;
pub(super) use crate::infra::auth::user_provider::{
    lookup_user_profiles, lookup_usernames, UserProfile,
};
pub(super) use crate::infra::avatars::AvatarService;
pub(super) use crate::infra::media::MediaStore;
pub(super) use crate::infra::metrics::Metrics;
pub(super) use crate::infra::push::{
    PushJob, PushMessagePreview, PushMessagePreviewSticker, PushService,
};
pub(super) use crate::infra::realtime::registry::ConnectionRegistry;
pub(super) use crate::models::{
    Attachment, ForwardPlaceholder, ForwardedBundle, GroupKind, GroupRole, Media, MentionKind,
    Message, MessageAttachment, MessageMention, MessageType, NewMessage, SpeakingMode, Sticker,
    TranscodeStatus,
};
pub(super) use crate::utils::ids;
pub(super) use crate::utils::ids::IdGen;

pub use super::hydration::attach_metadata;
#[cfg(test)]
use super::hydration::load_reaction_details;
pub(crate) use super::hydration::{hydrate_messages, HydrationMode};
pub use super::side_effects::{build_message_side_effects, sync_edited_message_mentions};
#[cfg(test)]
use super::side_effects::{
    build_push_preview_bundle, render_mentions_as_text, sticker_preview_text,
};
pub(crate) use super::types::PreparedForwardOrigin;
pub use super::types::{
    AuthorizedMessageTarget, MessageSendAuthorizationError, MessageWriter, PendingSideEffects,
    PreparedAttachments, PreparedMessageSend, SendMessageOutcome, SendMessageResult,
};
pub use super::writer::authorize_message_send;
#[cfg(test)]
use super::writer::{
    associate_uploads, has_conflict_scope, load_message_attachment_ids,
    validate_idempotent_message_payload,
};
pub(crate) use super::writer::{
    insert_attachment_links, project_message_id_conflict, MessageSendMembership,
    MESSAGE_ID_CONFLICT,
};

pub(in crate::features::messages) use super::forwarding::snapshots::capture_forwarded_bundle_items;
#[cfg(test)]
use super::forwarding::snapshots::{
    build_forwarded_bundle_ref_snapshot, build_forwarded_message_snapshot,
    build_forwarded_preview_items, collect_forwarded_bundle_item_uids,
    forwarded_bundle_item_original_message_id, forwarded_bundle_item_response,
    forwarded_reply_response, preview_snapshot_from_item,
};
pub(crate) use super::forwarding::snapshots::{
    build_forwarded_preview_payload, capture_forwarded_thread_reply_counts,
    load_chat_forwarded_bundle_id, load_forwarded_bundle_previews, snapshot_link_metadata,
};
pub(super) use super::forwarding::snapshots::{
    collect_forwarded_preview_item_uids, forwarded_messages_preview_response,
    load_thread_reply_counts, stored_forwarded_thread_reply_count,
};
pub use super::forwarding::snapshots::{
    deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
    load_forwarded_bundle, load_target_forwarded_bundle_from_root,
};
pub use super::mentions::extract_mention_uids;
pub(super) use super::mentions::parse_mention_token;
pub(super) use super::validation::validate_message_shape;
pub use super::validation::{parse_attachment_ids, validate_message};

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

pub(super) fn load_reply_messages(
    conn: &mut PgConnection,
    reply_ids: &[i64],
) -> QueryResult<Vec<Message>> {
    if reply_ids.is_empty() {
        return Ok(Vec::new());
    }

    messages_schema::table
        .filter(messages_schema::id.eq_any(reply_ids))
        .filter(messages_schema::is_published.eq(true))
        .select(Message::as_select())
        .load::<Message>(conn)
}

pub(super) fn validate_reply_target(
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

pub(super) fn load_sticker_rows(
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

pub(super) fn load_favorited_sticker_ids(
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

pub(super) fn build_message_sticker_response(
    media: &crate::infra::media::MediaStore,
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
    let (message, system_links) = crate::features::messages::system::decode(&message_type, message);
    MessagePreview {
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

pub(crate) fn reply_in_scope(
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

pub(crate) fn redact_forwarded_invite_preview(preview: &mut MessagePreview) {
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
