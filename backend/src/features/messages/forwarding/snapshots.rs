use super::super::metadata::*;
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

pub(in crate::features::messages) fn forwarded_bundle_item_original_message_id(
    item: &ForwardedBundlePayloadItem,
) -> i64 {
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
    match crate::infra::link_previews::snapshot_metadata(metadata)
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

pub(in crate::features::messages) fn load_thread_reply_counts<'a>(
    conn: &mut PgConnection,
    messages: impl IntoIterator<Item = &'a Message>,
) -> QueryResult<HashMap<i64, i64>> {
    use crate::db::schema::thread_meta::dsl as t;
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

pub(in crate::features::messages) fn stored_forwarded_thread_reply_count(
    message: &Message,
) -> Option<i64> {
    message
        .metadata
        .as_ref()?
        .pointer("/forward/threadReplyCount")?
        .as_i64()
}

pub(crate) fn capture_forwarded_thread_reply_counts(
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

pub(in crate::features::messages) fn build_forwarded_message_snapshot(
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
        metadata: snapshot_link_metadata(source_message),
        mention_uids: source_message
            .message
            .as_deref()
            .map(extract_mention_uids)
            .unwrap_or_default(),
    })
}

pub(in crate::features::messages) fn build_forwarded_bundle_ref_snapshot(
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
    sources: crate::features::messages::forwarding::bundles::ForwardSources,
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
            crate::features::messages::forwarding::bundles::source_placeholder(message, true)?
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

pub(in crate::features::messages) fn preview_snapshot_from_item(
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
                    .clone()
                    .map(crate::infra::link_previews::summary_metadata),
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

pub(in crate::features::messages) fn build_forwarded_preview_items(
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

pub(crate) fn load_forwarded_bundle_previews(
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
    media: &crate::infra::media::MediaStore,
    avatars: &crate::infra::avatars::AvatarService,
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
    let attachments = crate::features::messages::attachments::snapshots::load_attachment_responses(
        conn,
        media,
        attachment_ids,
    )?;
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

pub(in crate::features::messages) fn collect_forwarded_bundle_item_uids(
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

pub(in crate::features::messages) fn collect_forwarded_preview_item_uids(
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

pub(in crate::features::messages) fn forwarded_reply_response(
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

pub(in crate::features::messages) fn forwarded_messages_preview_response(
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

pub(in crate::features::messages) fn forwarded_bundle_item_response(
    media: &crate::infra::media::MediaStore,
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
            metadata: snapshot.metadata.clone().map(|metadata| {
                crate::infra::link_previews::project_stored_metadata(metadata, media, Utc::now())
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
