use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use super::all_mentions;
use super::core::{
    attach_metadata, insert_attachment_links, load_username_by_uid, parse_attachment_ids,
    parse_spoilered_ids, project_message_id_conflict, record_sender_read,
    sync_edited_message_mentions, validate_message, SendMessageResult, SenderReadPolicy,
    SenderReadPublication, MESSAGE_ID_CONFLICT,
};
use super::message_search::MessageSearchService;
use super::message_visibility::{history_query, MessageVisibility};
use super::MAX_MESSAGES_LIMIT;
use crate::errors::AppError;
use crate::features::authorization::ChatMember;
use crate::features::chats::members::check_membership;
use crate::features::identity::avatars::AvatarService;
use crate::features::identity::user::load_chat_settings_for_chat;
use crate::features::media::attachments::load_message_attachment_links;
use crate::features::media::link_previews::{LinkPreviewJob, LinkPreviewService};
use crate::features::media::storage::MediaStore;
use crate::features::messages::dto::{
    ListMessagesQuery, ListMessagesResponse, MessageResponse, UpdateMessageBody,
};
use crate::features::social::relationships as social;
use crate::models::{Message, MessageType};
use crate::schema::{attachments, group_membership, message_attachments, messages, messages::dsl};
use crate::services::ws_registry::ConnectionRegistry;
use crate::utils::pagination::validate_limit;
use crate::{
    features::notifications::dto::{NotificationPayload, NotificationType},
    services::events::ServerWsMessage,
};

/// Project the same visibility-filtered history windows for interactive reads and replay.
pub(in crate::features) async fn load_history(
    uid: i32,
    chat_id: i64,
    q: ListMessagesQuery,
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListMessagesResponse, AppError> {
    check_membership(conn, chat_id, uid)?;
    project_history(uid, chat_id, q, conn, media, avatars).await
}

pub(super) async fn load_history_for_member(
    member: &ChatMember<'_>,
    q: ListMessagesQuery,
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListMessagesResponse, AppError> {
    project_history(member.uid(), member.chat_id(), q, conn, media, avatars).await
}

async fn project_history(
    uid: i32,
    chat_id: i64,
    q: ListMessagesQuery,
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListMessagesResponse, AppError> {
    let max = validate_limit(q.max, MAX_MESSAGES_LIMIT);

    let q_thread_id = q.thread_id;
    let (chat_settings, kind, membership_message_policy) =
        load_chat_settings_for_chat(conn, uid, chat_id)?;
    let filtering = MessageVisibility {
        kind,
        show_membership_messages: chat_settings.show_membership_messages,
        can_view_membership_messages: membership_message_policy.can_view,
    }
    .hides_membership(q_thread_id);
    let base_query = || history_query(chat_id, q_thread_id, filtering);

    // around=<id>: fetch a window centered on the target message
    if let Some(target) = q.around {
        let half = max / 2;

        // Messages with id >= target, ordered ASC (target first, then newer)
        let newer_rows: Vec<Message> = base_query()
            .filter(dsl::id.ge(target))
            .order(dsl::id.asc())
            .limit(half + 2)
            .select(Message::as_select())
            .load(conn)?;

        // Messages with id < target, ordered DESC (closest to target first)
        let older_rows: Vec<Message> = base_query()
            .filter(dsl::id.lt(target))
            .order(dsl::id.desc())
            .limit(half + 1)
            .select(Message::as_select())
            .load(conn)?;

        let has_older = older_rows.len() as i64 > half;
        let has_newer = newer_rows.len() as i64 > half + 1;

        let older_to_use: Vec<Message> = older_rows.into_iter().take(half as usize).collect();
        let newer_to_use: Vec<Message> = newer_rows.into_iter().take((half + 1) as usize).collect();

        let older_cursor = has_older
            .then(|| older_to_use.last().map(|m| m.id))
            .flatten();
        let newer_cursor = has_newer
            .then(|| newer_to_use.last().map(|m| m.id))
            .flatten();

        // Combine: older reversed (oldest first) + newer (target first, ascending)
        let mut combined: Vec<Message> = older_to_use.into_iter().rev().collect();
        combined.extend(newer_to_use);
        // Preserve an explicitly requested hidden target for exact-link validation.
        // It remains hidden by the client, which positions its visible neighbour.
        if filtering && membership_message_policy.can_view {
            if let Some(target_message) = history_query(chat_id, q_thread_id, false)
                .filter(dsl::id.eq(target))
                .select(Message::as_select())
                .first::<Message>(conn)
                .optional()?
            {
                if target_message
                    .system_kind
                    .is_some_and(|kind| kind.is_membership())
                {
                    combined.push(target_message);
                    combined.sort_by_key(|message| message.id);
                }
            }
        }
        let messages_vec = attach_metadata(conn, combined, media, avatars, uid).await?;

        return Ok(ListMessagesResponse {
            membership_message_policy,
            chat_settings,
            messages: messages_vec,
            next_cursor: older_cursor,
            prev_cursor: newer_cursor,
            older_cursor,
            newer_cursor,
        });
    }

    // after=<id>: fetch messages newer than `after`, ascending order
    if let Some(after) = q.after {
        let rows: Vec<Message> = base_query()
            .filter(dsl::id.gt(after))
            .order(dsl::id.asc())
            .limit(max + 1)
            .select(Message::as_select())
            .load(conn)?;

        let has_more = rows.len() as i64 > max;
        let messages_to_process: Vec<Message> = rows.into_iter().take(max as usize).collect();
        let newer_cursor = has_more
            .then(|| messages_to_process.last().map(|m| m.id))
            .flatten();
        let messages_vec = attach_metadata(conn, messages_to_process, media, avatars, uid).await?;

        return Ok(ListMessagesResponse {
            membership_message_policy,
            chat_settings,
            messages: messages_vec,
            next_cursor: None,
            prev_cursor: newer_cursor,
            older_cursor: None,
            newer_cursor,
        });
    }

    // Default: before cursor, descending (newest first in response, reversed by client)
    let rows: Vec<Message> = match q.before {
        None => base_query()
            .order(dsl::id.desc())
            .limit(max + 1)
            .select(Message::as_select())
            .load(conn),
        Some(before) => base_query()
            .filter(dsl::id.lt(before))
            .order(dsl::id.desc())
            .limit(max + 1)
            .select(Message::as_select())
            .load(conn),
    }?;

    let has_more = rows.len() as i64 > max;
    let messages_to_process: Vec<Message> = rows.into_iter().take(max as usize).collect();
    let older_cursor = has_more
        .then(|| messages_to_process.last().map(|m| m.id))
        .flatten();

    // Reverse to return ASC (oldest first)
    let messages_to_process: Vec<Message> = messages_to_process.into_iter().rev().collect();
    let messages_vec = attach_metadata(conn, messages_to_process, media, avatars, uid).await?;

    Ok(ListMessagesResponse {
        membership_message_policy,
        chat_settings,
        messages: messages_vec,
        next_cursor: older_cursor,
        prev_cursor: None,
        older_cursor,
        newer_cursor: None,
    })
}

const SYSTEM_MESSAGE_TYPE_FORBIDDEN: &str = "System messages cannot be sent by clients";
const INVITE_MESSAGE_TYPE_FORBIDDEN: &str = "Invite messages must be sent through invite APIs";
const FORWARDED_MESSAGE_TYPE_FORBIDDEN: &str =
    "Forwarded messages must be sent through forward APIs";
const PLACEHOLDER_MESSAGE_TYPE_FORBIDDEN: &str =
    "Placeholder messages must be created through forward APIs";

pub(super) fn validate_client_message_type(message_type: &MessageType) -> Result<(), AppError> {
    match message_type {
        MessageType::System => Err(AppError::BadRequest(SYSTEM_MESSAGE_TYPE_FORBIDDEN)),
        MessageType::Invite => Err(AppError::BadRequest(INVITE_MESSAGE_TYPE_FORBIDDEN)),
        MessageType::Forwarded => Err(AppError::BadRequest(FORWARDED_MESSAGE_TYPE_FORBIDDEN)),
        MessageType::Placeholder => Err(AppError::BadRequest(PLACEHOLDER_MESSAGE_TYPE_FORBIDDEN)),
        _ => Ok(()),
    }
}

/// Finish a newly created forward's writes before allocating its read revision.
pub(super) fn record_forward_send(
    conn: &mut PgConnection,
    sent: &SendMessageResult,
    thread_root: Option<&Message>,
) -> QueryResult<(Option<SenderReadPublication>, Vec<i32>)> {
    let read_policy = SenderReadPolicy::IfCaughtUp;
    let (read, subscription_changes) = if let Some(root) = thread_root {
        let state = super::threads::record_thread_send(
            conn,
            &sent.response,
            &sent.side_effects.broadcast_uids,
            root,
            super::threads::ThreadSendOptions {
                subscribe_mentioned_users: false,
                read_policy,
            },
        )?;
        (state.read, state.subscription_changes)
    } else {
        (
            record_sender_read(conn, &sent.response, read_policy)?,
            Vec::new(),
        )
    };
    let read = read
        .map(|read| read.finalize(conn, sent.response.sender.uid))
        .transpose()?;
    Ok((read, subscription_changes))
}

/// Reveal a conflicting message only when it is visible in the requested scope.
pub(super) async fn forward_conflict(
    conn: &mut PgConnection,
    projection: (&MediaStore, &AvatarService),
    client_id: &str,
    uid: i32,
    chat_id: i64,
    thread_id: Option<i64>,
) -> AppError {
    let existing = messages::table
        .filter(dsl::client_generated_id.eq(client_id))
        .filter(dsl::sender_uid.eq(uid))
        .filter(dsl::chat_id.eq(chat_id))
        .filter(dsl::reply_root_id.is_not_distinct_from(thread_id))
        .select(Message::as_select())
        .first(conn)
        .optional();
    match existing {
        Ok(Some(existing)) => {
            project_message_id_conflict(conn, projection, existing, uid, chat_id, thread_id).await
        }
        _ => AppError::Conflict(MESSAGE_ID_CONFLICT),
    }
}

/// Edit projection shared by live requests and replay fixtures.
pub(super) struct MessageEditor<'a> {
    pub restricted_user_group_ids: &'a [i32],
    pub media: &'a MediaStore,
    pub avatars: &'a Arc<AvatarService>,
    pub ws_registry: &'a Arc<ConnectionRegistry>,
    pub message_search: &'a Option<Arc<MessageSearchService>>,
    pub link_previews: &'a Arc<LinkPreviewService>,
}

impl MessageEditor<'_> {
    /// Lock the message and attachments before replacing content, mentions and preview metadata.
    pub(super) async fn edit(
        &self,
        member: &ChatMember<'_>,
        message_id: i64,
        body: UpdateMessageBody,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        let uid = member.uid();
        let chat_id = member.chat_id();
        social::require_chat_writable(conn, chat_id, uid, self.restricted_user_group_ids)?;
        let attachment_ids = parse_attachment_ids(&body.attachment_ids)?;
        let (updated_message, added_mention_uids, previews) =
            conn.transaction::<_, AppError, _>(|conn| {
                use crate::features::chats::speaking;
                use crate::schema::attachments::dsl as a_dsl;
                speaking::lock_chat(conn, chat_id, false)?;
                let message: Message = messages::table
                    .filter(dsl::id.eq(message_id).and(dsl::chat_id.eq(chat_id)))
                    .for_update()
                    .select(Message::as_select())
                    .first(conn)
                    .optional()?
                    .ok_or(AppError::NotFound("Message not found"))?;
                let now = super::previews::next_edit_timestamp(Utc::now(), message.updated_at);
                if message.system_kind.is_some_and(|kind| kind.is_membership())
                    && !load_chat_settings_for_chat(conn, uid, chat_id)?.2.can_view
                {
                    return Err(AppError::NotFound("Message not found"));
                }
                if message.sender_uid != uid {
                    return Err(AppError::Forbidden("You can only edit your own messages"));
                }
                if message.deleted_at.is_some() {
                    return Err(AppError::BadRequest("Cannot edit deleted message"));
                }
                if !message.is_published {
                    return Err(AppError::BadRequest("Cannot edit unpublished message"));
                }
                if message.forwarded_from_message_id.is_some()
                    || message.message_type == MessageType::Placeholder
                {
                    return Err(AppError::Forbidden("Forwarded messages cannot be edited"));
                }
                if !matches!(message.message_type, MessageType::Text) {
                    return Err(AppError::BadRequest("This message type cannot be edited"));
                }
                let (kind, role) = speaking::require_edit(conn, &message, uid)?;
                let requested = attachments::table
                    .filter(a_dsl::id.eq_any(&attachment_ids))
                    .order(a_dsl::id.asc())
                    .for_update()
                    .select(crate::models::Attachment::as_select())
                    .load::<crate::models::Attachment>(conn)?;
                let existing = load_message_attachment_links(conn, message_id)?;
                let spoilered_ids = match &body.spoilered_attachment_ids {
                    Some(raw) => parse_spoilered_ids(raw, &attachment_ids, &message.message_type)?,
                    None => existing
                        .iter()
                        .filter_map(|&(id, spoilered)| spoilered.then_some(id))
                        .collect(),
                };
                let linked_ids = message_attachments::table
                    .filter(message_attachments::attachment_id.eq_any(&attachment_ids))
                    .select(message_attachments::attachment_id)
                    .load::<i64>(conn)?;
                if requested.len() != attachment_ids.len()
                    || requested.iter().any(|attachment| {
                        !existing.iter().any(|(id, _)| *id == attachment.id)
                            && (attachment.deleted_at.is_some()
                                || linked_ids.contains(&attachment.id)
                                || attachment.uploader_uid != Some(uid))
                    })
                {
                    return Err(AppError::BadRequest("Invalid attachment selection"));
                }
                validate_message(
                    &message.message_type,
                    Some(&body.message),
                    message.sticker_id,
                    &requested,
                )?;
                diesel::delete(
                    message_attachments::table
                        .filter(message_attachments::message_id.eq(message_id)),
                )
                .execute(conn)?;
                insert_attachment_links(conn, message_id, &attachment_ids, &spoilered_ids)?;
                let mut previews = crate::features::media::link_previews::prepare_edit(
                    &body.message,
                    body.metadata.as_ref(),
                    message.metadata.as_ref(),
                    Utc::now(),
                )?;
                let has_all = all_mentions::update_after_edit(
                    &mut previews.metadata,
                    &body.message,
                    all_mentions::allowed(kind, &role, message.reply_root_id.is_some()),
                    now,
                );
                self.link_previews.drafts.apply(uid, &mut previews);
                let updated_message: Message =
                    diesel::update(messages::table.filter(dsl::id.eq(message_id)))
                        .set((
                            dsl::message.eq(&body.message),
                            dsl::has_attachments.eq(!attachment_ids.is_empty()),
                            dsl::updated_at.eq(Some(now)),
                            dsl::metadata.eq(&previews.metadata),
                        ))
                        .returning(Message::as_returning())
                        .get_result(conn)?;
                let added_mention_uids =
                    sync_edited_message_mentions(conn, &message, &body.message, uid, now, has_all)?;
                Ok((updated_message, added_mention_uids, previews))
            })?;
        if let Some(search_service) = self.message_search {
            search_service.index_messages(vec![updated_message.id]);
        }
        let edited_thread_root_id = updated_message.reply_root_id;
        let preview_job = (!previews.work.is_empty())
            .then(|| LinkPreviewJob::new(&updated_message, previews.expires_at, previews.work));
        let response = attach_metadata(conn, vec![updated_message], self.media, self.avatars, uid)
            .await?
            .into_iter()
            .next()
            .unwrap();
        let member_uids: Vec<i32> = {
            use crate::schema::group_membership as gm_dsl;
            group_membership::table
                .filter(gm_dsl::chat_id.eq(chat_id))
                .select(group_membership::uid)
                .load(conn)?
        };
        let ws_msg = Arc::new(ServerWsMessage::MessageUpdated(response.clone()));
        self.ws_registry.broadcast_to_uids(&member_uids, ws_msg);
        if let Some(job) = preview_job {
            self.link_previews.enqueue(job);
        }
        if let Some(root_id) = edited_thread_root_id {
            for mentioned_uid in &added_mention_uids {
                super::threads::broadcast_thread_membership_changed_to_user(
                    conn,
                    self.ws_registry,
                    *mentioned_uid,
                    chat_id,
                    root_id,
                )?;
            }
        }
        if !added_mention_uids.is_empty() {
            let actor_name =
                load_username_by_uid(conn, uid)?.unwrap_or_else(|| "Someone".to_string());
            let payload = NotificationPayload {
                notification_type: NotificationType::Mention,
                chat_id,
                message_id,
                thread_root_id: edited_thread_root_id,
                actor_uid: uid,
                actor_name: Some(actor_name),
                reaction: None,
            };
            self.ws_registry.broadcast_to_uids(
                &added_mention_uids,
                Arc::new(ServerWsMessage::Notification(payload)),
            );
        }
        Ok(response)
    }
}

#[cfg(test)]
mod tests;
