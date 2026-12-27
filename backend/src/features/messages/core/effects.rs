//! Derive mention rows, broadcast recipients and push previews from one send snapshot.

use std::{collections::HashMap, sync::Arc};

use diesel::prelude::*;

use super::{extract_mention_uids, load_username_by_uid};
use crate::{
    errors::AppError,
    features::{
        messages::{
            dto::{MentionInfo, MessagePreviewAttachment, MessageResponse},
            mention_tokens, system_messages,
        },
        notifications::{
            dto::{NotificationPayload, NotificationType},
            push::{
                sticker_caption, PushJob, PushMessagePreview, PushMessagePreviewSticker,
                PushService,
            },
        },
    },
    models::{ForwardPlaceholder, GroupKind, MentionKind, MessageMention, MessageType},
    schema::{group_membership, groups, message_mentions},
    services::{events::ServerWsMessage, ws_registry::ConnectionRegistry},
};

#[must_use = "side effects must be fired via .fire()"]
pub struct PendingSideEffects {
    pub thread_notice: Option<Arc<ServerWsMessage>>,
    pub ws_msg: std::sync::Arc<ServerWsMessage>,
    pub broadcast_uids: Vec<i32>,
    pub push_job: Option<PushJob>,
    pub notifications: Vec<(i32, std::sync::Arc<ServerWsMessage>)>,
}

impl PendingSideEffects {
    /// Fire WS broadcast and push notification. Call after transaction commit.
    pub fn fire(self, ws_registry: &Arc<ConnectionRegistry>, push_service: &Arc<PushService>) {
        ws_registry.broadcast_with_notice(&self.broadcast_uids, self.ws_msg, self.thread_notice);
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

fn sticker_preview_text(sticker: Option<&PushMessagePreviewSticker>) -> String {
    let caption = sticker_caption(sticker);
    if caption.is_empty() {
        "[Sticker]".to_string()
    } else {
        format!("[Sticker] {caption}")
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

fn render_push_mentions(
    text: &str,
    mentions: &[MentionInfo],
    everyone: bool,
) -> (String, Vec<usize>) {
    use crate::features::notifications::push::{ALL_MENTION_FALLBACK, MESSAGE_PREVIEW_MAX};
    if mentions.is_empty() && !everyone {
        return (text.to_owned(), Vec::new());
    }
    let names: HashMap<i32, &str> = mentions
        .iter()
        .filter_map(|m| m.username.as_deref().map(|name| (m.uid, name)))
        .collect();
    let mut result = String::with_capacity(text.len());
    let mut offsets = Vec::new();
    let mut start = 0;
    let mut after_label = 0;
    let mut utf16 = 0;
    let mut remaining = MESSAGE_PREVIEW_MAX;
    mention_tokens::visit(text, |range, target| {
        result.push_str(&text[start..range.start]);
        start = range.end;
        match target {
            mention_tokens::Target::User(uid) if !mentions.is_empty() => {
                let name = names.get(&uid).copied().unwrap_or("Unknown User");
                result.push('@');
                result.push_str(name);
            }
            mention_tokens::Target::Everyone if everyone => {
                let literal = &result[after_label..];
                remaining -= literal.chars().take(remaining).count();
                if remaining > 0 {
                    utf16 += literal.encode_utf16().count();
                    offsets.push(utf16);
                    utf16 += ALL_MENTION_FALLBACK.len();
                    remaining -= 1;
                }
                result.push_str(ALL_MENTION_FALLBACK);
                after_label = result.len();
            }
            _ => result.push_str(&text[range]),
        }
    });
    result.push_str(&text[start..]);
    if !everyone {
        return (result, offsets);
    }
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
    let sticker = response
        .sticker
        .as_ref()
        .filter(|_| !response.is_deleted)
        .map(PushMessagePreviewSticker::from);
    let push_attachments: Vec<MessagePreviewAttachment> = response
        .attachments
        .iter()
        .map(|a| MessagePreviewAttachment {
            kind: a.kind.clone(),
            file_name: None,
        })
        .collect();
    let is_deleted = response.is_deleted;

    let body_preview = if is_deleted {
        None
    } else {
        match response.message_type {
            MessageType::Invite => Some("sent an invite".to_string()),
            MessageType::Sticker => Some(sticker_preview_text(sticker.as_ref())),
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

/// Persist mention rows and stage the matching notifications inside the send transaction. Fire only after commit.
pub fn build_message_side_effects(
    conn: &mut PgConnection,
    response: &MessageResponse,
    sender_uid: i32,
    chat_id: i64,
    enqueue_push: bool,
    notify_mentions: bool,
) -> Result<PendingSideEffects, AppError> {
    let ws_msg = Arc::new(ServerWsMessage::Message(response.clone()));
    if response
        .system_kind
        .is_some_and(|kind| kind.is_membership())
    {
        let broadcast_uids = group_membership::table
            .inner_join(groups::table)
            .filter(groups::id.eq(chat_id))
            .filter(system_messages::membership_allowed())
            .select(group_membership::uid)
            .load(conn)?;
        return Ok(PendingSideEffects {
            thread_notice: None,
            ws_msg,
            broadcast_uids,
            push_job: None,
            notifications: Vec::new(),
        });
    }

    let member_uids: Vec<i32> = {
        use crate::schema::group_membership as gm_dsl;
        group_membership::table
            .filter(gm_dsl::chat_id.eq(chat_id))
            .select(group_membership::uid)
            .load(conn)?
    };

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
        // Senders never receive their own push, so the sender is the DM recipient's peer.
        let chat_name = match groups::table
            .find(chat_id)
            .select((groups::kind, groups::name))
            .first::<(GroupKind, String)>(conn)
        {
            Ok((GroupKind::Dm, _)) => sender_username.clone(),
            Ok((GroupKind::Group, name)) => name,
            Err(_) => "Chat".to_string(),
        };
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
        thread_notice: None,
        ws_msg,
        broadcast_uids: member_uids,
        push_job,
        notifications,
    })
}

#[cfg(test)]
mod tests;
