use super::metadata::*;
pub(super) fn sticker_preview_text(emoji: Option<&str>) -> String {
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

pub(super) struct PushPreviewBundle {
    pub(super) message_preview: PushMessagePreview,
    pub(super) body_preview: Option<String>,
}

/// Replace `@[uid:N]` tokens with `@username` for human-readable previews.
pub(super) fn render_mentions_as_text(text: &str, mentions: &[MentionInfo]) -> String {
    if mentions.is_empty() {
        return text.to_string();
    }
    let mention_map: std::collections::HashMap<i32, &str> = mentions
        .iter()
        .filter_map(|m| m.username.as_deref().map(|name| (m.uid, name)))
        .collect();

    let mut result = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut copied_until = 0;
    while i < len {
        if let Some((uid, next)) = parse_mention_token(text, i) {
            result.push_str(&text[copied_until..i]);
            let name = mention_map.get(&uid).copied().unwrap_or("Unknown User");
            result.push('@');
            result.push_str(name);
            i = next;
            copied_until = next;
            continue;
        }
        i += 1;
    }
    result.push_str(&text[copied_until..]);
    result
}

pub(super) fn build_push_preview_bundle(response: &MessageResponse) -> PushPreviewBundle {
    let rendered_message = response
        .message
        .as_deref()
        .map(|text| render_mentions_as_text(text, &response.mentions));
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
        use crate::db::schema::group_membership as gm_dsl;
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
        let push_preview = build_push_preview_bundle(response);
        Some(PushJob {
            chat_id,
            sender_uid,
            sender_username,
            chat_name,
            message_preview: push_preview.message_preview,
            body_preview: push_preview.body_preview,
            message_id: response.id,
            thread_root_id: response.reply_root_id,
            mentioned_uids: mentioned_member_uids.clone(),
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
    if !mention_rows.is_empty() {
        diesel::insert_into(message_mentions::table)
            .values(&mention_rows)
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
                .filter(crate::features::messages::system::membership_allowed())
                .select(group_membership::uid)
                .load(conn)?
        } else {
            member_uids
        },
        push_job,
        notifications,
    })
}

/// Sync `message_mentions` rows with an edited message body.
///
/// Removes rows for mention targets dropped by the edit and inserts rows for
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
) -> Result<Vec<i32>, AppError> {
    let old_uids: std::collections::HashSet<i32> = message
        .message
        .as_deref()
        .map(extract_mention_uids)
        .unwrap_or_default()
        .into_iter()
        .collect();
    let new_uids: std::collections::HashSet<i32> =
        extract_mention_uids(new_text).into_iter().collect();

    let removed: Vec<i32> = old_uids.difference(&new_uids).copied().collect();
    if !removed.is_empty() {
        use crate::db::schema::message_mentions::dsl as mm_dsl;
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

    let added: Vec<i32> = new_uids.difference(&old_uids).copied().collect();
    if added.is_empty() {
        return Ok(Vec::new());
    }

    let member_uids: Vec<i32> = group_membership::table
        .filter(group_membership::chat_id.eq(message.chat_id))
        .select(group_membership::uid)
        .load(conn)?;
    let member_set: std::collections::HashSet<i32> = member_uids.into_iter().collect();
    let added_members: Vec<i32> = added
        .into_iter()
        .filter(|uid| *uid != editor_uid && member_set.contains(uid))
        .collect();
    if added_members.is_empty() {
        return Ok(Vec::new());
    }

    let mention_rows: Vec<MessageMention> = added_members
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
    diesel::insert_into(message_mentions::table)
        .values(&mention_rows)
        // A row can already exist when the message replies to the newly
        // mentioned member (kind='reply'); the explicit @mention wins.
        .on_conflict((
            message_mentions::message_id,
            message_mentions::mentioned_uid,
        ))
        .do_update()
        .set(message_mentions::kind.eq(MentionKind::Mention))
        .execute(conn)?;

    if let Some(thread_root_id) = message.reply_root_id {
        for uid in &added_members {
            crate::features::threads::queries::ensure_thread_subscription(
                conn,
                message.chat_id,
                thread_root_id,
                *uid,
            )?;
        }
    }

    Ok(added_members)
}
