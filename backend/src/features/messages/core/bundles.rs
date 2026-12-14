//! Load stored bundles and project their snapshots using the viewer's current media access.

use std::collections::{HashMap, HashSet};

use chrono::Utc;
use diesel::prelude::*;

use super::{
    build_mention_info, build_sender,
    projection::{build_message_sticker_response, load_favorited_sticker_ids, load_sticker_rows},
    snapshots::preview_snapshot_from_item,
};
use crate::{
    errors::AppError,
    features::{
        identity::{
            avatars::AvatarService,
            user::{lookup_user_profiles, UserProfile},
        },
        media::{
            attachments::{dto::AttachmentResponse, snapshots::load_attachment_responses},
            link_previews,
            storage::MediaStore,
        },
        messages::dto::{
            ForwardedBundlePayloadItem, ForwardedMessagePreviewResponse,
            ForwardedMessagePreviewSnapshot, ForwardedMessageResponse,
            ForwardedMessagesPreviewResponse, ForwardedMessagesPreviewSnapshot,
            ForwardedMessagesResponse, ForwardedReplyResponse, ForwardedReplySnapshot,
            MessagePreviewAttachment,
        },
        stickers::dto::StickerSummary,
    },
    models::{ForwardedBundle, MessageType},
    schema::{forwarded_bundles, group_membership, messages as messages_schema},
};

pub const FORWARDED_PREVIEW_LIMIT: usize = 3;

pub(super) fn forwarded_bundle_item_original_message_id(item: &ForwardedBundlePayloadItem) -> i64 {
    match item {
        ForwardedBundlePayloadItem::MessageSnapshot { snapshot } => snapshot.original_message_id,
        ForwardedBundlePayloadItem::ForwardedBundleRef { bundle_ref } => {
            bundle_ref.original_message_id
        }
    }
}

/// Read only compact preview JSON when hydrating conversation rows.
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

/// Check chat membership and the visibility of the forwarding message before opening its bundle.
pub fn load_chat_forwarded_bundle_id(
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

/// Resolve only the authorized root or a bundle recorded as its child.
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

/// Project immutable message content with current avatars, sticker favorites and attachment availability.
pub fn forwarded_messages_response_from_items(
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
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
    let attachments = load_attachment_responses(conn, media, attachment_ids)?;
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

pub(super) fn collect_forwarded_bundle_item_uids(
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

pub(super) fn collect_forwarded_preview_item_uids(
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

pub(super) fn forwarded_reply_response(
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

pub(super) fn forwarded_messages_preview_response(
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

pub(super) fn forwarded_bundle_item_response(
    media: &MediaStore,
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
                link_previews::project_stored_metadata(metadata, media, Utc::now())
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
