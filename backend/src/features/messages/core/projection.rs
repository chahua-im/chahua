//! Common user, sticker and preview projections, including deleted-message redaction.

use chrono::{DateTime, Utc};
use diesel::prelude::*;

use super::extract_mention_uids;
use crate::{
    features::{
        identity::{
            dto::users::User,
            user::{lookup_usernames, UserProfile},
        },
        media::{link_previews::dto::MessageMetadataResponse, storage::MediaStore},
        messages::{
            dto::{
                MentionInfo, MessagePreview, MessagePreviewAttachment, MessagePreviewSticker,
                MessageResponse,
            },
            system_messages,
        },
        stickers::dto::{StickerMediaResponse, StickerSummary},
    },
    models::{Attachment, Media, MessageType, Sticker},
    schema::{media, stickers, user_favorite_stickers},
};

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
    media: &MediaStore,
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

pub(in crate::features::messages) fn attachment_previews(
    map: &std::collections::HashMap<i64, Vec<Attachment>>,
    message_id: i64,
) -> Vec<MessagePreviewAttachment> {
    map.get(&message_id)
        .map(|atts| {
            atts.iter()
                .map(|a| MessagePreviewAttachment {
                    kind: a.kind.clone(),
                    file_name: Some(a.file_name.clone()),
                })
                .collect()
        })
        .unwrap_or_default()
}

pub struct MessagePreviewInput {
    pub metadata: Option<MessageMetadataResponse>,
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

/// Decode stored system links and suppress sensitive fields for deleted targets.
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
        mut attachments,
        deleted_at,
        mention_source,
        mention_uids,
    } = input;
    let is_deleted = deleted_at.is_some();
    if message_type != MessageType::File || attachments.len() != 1 {
        for attachment in &mut attachments {
            attachment.file_name = None;
        }
    }
    let sticker_emoji = sticker_id.and_then(|sid| sticker_emoji_map.get(&sid).cloned());
    let (message, system_links) = system_messages::decode(&message_type, message);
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

#[cfg(test)]
mod tests;
