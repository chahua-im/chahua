//! Freeze forwarding content and visible external replies at capture time.

use std::collections::{HashMap, HashSet};

use diesel::prelude::*;

use super::{
    bundles::load_forwarded_bundle_previews, extract_mention_uids, projection::load_sticker_rows,
    reply_in_scope, FORWARDED_PREVIEW_LIMIT,
};
use crate::{
    errors::AppError,
    features::{
        media::{
            attachments::dto::AttachmentSnapshot,
            link_previews::{self, dto::StoredMessageMetadata},
        },
        messages::{
            dto::{
                message_sync::ThreadActivity, ForwardedBundlePayloadItem,
                ForwardedBundleRefSnapshot, ForwardedMessagePreviewSnapshot,
                ForwardedMessageSnapshot, ForwardedMessagesPreviewSnapshot, ForwardedReplySnapshot,
                ForwardedStickerSnapshot, ForwardedStickerSnapshotDetails, MessagePreview,
                MessagePreviewAttachment, MessagePreviewSticker, ThreadInfo,
            },
            forwarding,
            message_previews::load_message_previews,
        },
        stickers::dto::StickerSummary,
    },
    models::{Attachment, ForwardPlaceholder, Message, MessageType},
    schema::{attachments, message_attachments},
};

pub(in crate::features::messages) fn redact_forwarded_invite_preview(preview: &mut MessagePreview) {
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
) -> Result<std::collections::HashMap<i64, Vec<(Attachment, bool)>>, AppError> {
    let message_ids: Vec<i64> = source_messages
        .iter()
        .filter(|m| m.has_attachments)
        .map(|m| m.id)
        .collect();
    if message_ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }

    let attachments: Vec<(i64, (Attachment, bool))> = message_attachments::table
        .inner_join(attachments::table)
        .filter(message_attachments::message_id.eq_any(message_ids))
        .order((
            message_attachments::message_id.asc(),
            message_attachments::position.asc(),
        ))
        .select((
            message_attachments::message_id,
            (Attachment::as_select(), message_attachments::spoilered),
        ))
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

pub fn snapshot_link_metadata(message: &Message) -> Option<StoredMessageMetadata> {
    let metadata = message.metadata.as_ref()?;
    match link_previews::snapshot_metadata(metadata)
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

pub(super) fn load_thread_info<'a>(
    conn: &mut PgConnection,
    messages: impl IntoIterator<Item = &'a Message>,
    with_activity: bool,
) -> QueryResult<HashMap<i64, ThreadInfo>> {
    use crate::schema::thread_meta::dsl as t;
    let roots: Vec<_> = messages
        .into_iter()
        .filter(|message| message.has_thread)
        .collect();
    if roots.is_empty() {
        return Ok(HashMap::new());
    }
    let chats: std::collections::HashSet<_> = roots.iter().map(|m| m.chat_id).collect();
    let query = t::thread_meta
        .filter(t::chat_id.eq_any(chats))
        .filter(t::thread_root_id.eq_any(roots.iter().map(|m| m.id)))
        .filter(t::reply_count.gt(0));
    if !with_activity {
        return Ok(query
            .select((t::thread_root_id, t::reply_count, t::last_reply_at))
            .load::<(i64, i64, _)>(conn)?
            .into_iter()
            .map(|(id, reply_count, last_reply_at)| {
                (
                    id,
                    ThreadInfo {
                        last_reply_at,
                        last_reply: None,
                        reply_count,
                        activity: None,
                    },
                )
            })
            .collect());
    }
    let now = chrono::Utc::now();
    Ok(query
        .select((
            t::thread_root_id,
            t::reply_count,
            t::last_reply_at,
            diesel::dsl::lower(t::active_window),
            diesel::dsl::upper(t::active_window),
            t::warm_until,
            t::hot_until,
        ))
        .load::<(i64, i64, _, _, _, _, _)>(conn)?
        .into_iter()
        .map(
            |(id, reply_count, last_reply_at, latest, active, warm, hot)| {
                (
                    id,
                    ThreadInfo {
                        last_reply_at,
                        last_reply: None,
                        reply_count,
                        activity: ThreadActivity::from_deadlines(latest, active, warm, hot, now),
                    },
                )
            },
        )
        .collect())
}

pub(super) fn stored_forwarded_thread_reply_count(message: &Message) -> Option<i64> {
    message
        .metadata
        .as_ref()?
        .pointer("/forward/threadReplyCount")?
        .as_i64()
}

/// Retain counts frozen by earlier forwards and batch-load counts for new sources.
pub(in crate::features::messages) fn capture_forwarded_thread_reply_counts(
    conn: &mut PgConnection,
    sources: &[Message],
) -> QueryResult<HashMap<i64, i64>> {
    let frozen: HashMap<_, _> = sources
        .iter()
        .filter_map(|source| {
            stored_forwarded_thread_reply_count(source).map(|count| (source.id, count))
        })
        .collect();
    let mut counts: HashMap<_, _> = load_thread_info(
        conn,
        sources.iter().filter(|m| !frozen.contains_key(&m.id)),
        false,
    )?
    .into_iter()
    .map(|(id, info)| (id, info.reply_count))
    .collect();
    counts.extend(frozen);
    Ok(counts)
}

fn build_forwarded_message_snapshot(
    source_message: &Message,
    attachments: Vec<(Attachment, bool)>,
    sticker_snapshots: &HashMap<i64, ForwardedStickerSnapshot>,
    reply: Option<ForwardedReplySnapshot>,
    forwarded_thread_reply_count: Option<i64>,
) -> Result<ForwardedMessageSnapshot, AppError> {
    if attachments
        .iter()
        .any(|(attachment, _)| attachment.deleted_at.is_some())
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
            .map(|(attachment, spoilered)| AttachmentSnapshot {
                id: attachment.id,
                spoilered,
            })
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
pub(in crate::features::messages) fn capture_forwarded_bundle_items(
    conn: &mut PgConnection,
    sources: forwarding::ForwardSources,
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
            forwarding::source_placeholder(message, true)?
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
        .map(|(attachment, _)| (attachment.id, attachment.kind.clone()))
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

pub(super) fn preview_snapshot_from_item(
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
                    .map(link_previews::summary_metadata),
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
                    if let Some(current) = stickers.get(&sticker.id) {
                        return Some(current.into());
                    }
                    sticker
                        .details
                        .as_ref()
                        .map(|details| MessagePreviewSticker {
                            emoji: details.emoji.clone(),
                            name: details.name.clone(),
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
                    .map(|kind| MessagePreviewAttachment {
                        kind: kind.clone(),
                        file_name: None,
                    })
            })
        })
        .collect()
}

pub(in crate::features::messages) fn build_forwarded_preview_payload(
    items: &[ForwardedMessagePreviewSnapshot],
) -> Result<serde_json::Value, AppError> {
    serde_json::to_value(&items[..items.len().min(FORWARDED_PREVIEW_LIMIT)])
        .map_err(|_| AppError::Internal("Failed to serialize forwarded message preview"))
}

#[cfg(test)]
mod tests;
