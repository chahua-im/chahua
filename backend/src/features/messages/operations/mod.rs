use super::Messages;
use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use super::all_mentions;
use super::core::{
    attach_metadata, authorize_sender_message, insert_attachment_links, load_username_by_uid,
    parse_attachment_ids, project_message_id_conflict, record_sender_read, send_client_message,
    sync_edited_message_mentions, validate_message, PreparedAttachments, PreparedMessageSend,
    SendMessageOutcome, SendMessageResult, SendPreparedMessageDeps, SenderReadPolicy,
    SenderReadPublication, MESSAGE_ID_CONFLICT,
};
use super::forwarding::prepare_forward_message;
use super::message_search::MessageSearchService;
use super::message_visibility::{history_query, MessageVisibility};
use super::single_forwarding::{prepare_single_forward, PreparedSingleForward, SingleForwardDeps};
use super::MAX_MESSAGES_LIMIT;
use crate::errors::AppError;
use crate::features::authorization::Action as AuthzAction;
use crate::features::chats::{groups::load_requester_group_role, members::check_membership};
use crate::features::identity::authentication::Principal;
use crate::features::identity::avatars::AvatarService;
use crate::features::identity::user::load_chat_settings_for_chat;
use crate::features::media::link_previews::{LinkPreviewJob, LinkPreviewService};
use crate::features::media::storage::MediaStore;
use crate::features::messages::dto::{
    BulkDeleteMessagesBody, CreateMessageBody, ForwardMessageBody, ForwardMessagesBody,
    ListMessagesQuery, ListMessagesResponse, MessageResponse, UpdateMessageBody,
};
use crate::features::social::relationships as social;
use crate::metrics::Metrics;
use crate::models::{GroupRole, Message, MessageType};
use crate::schema::{
    attachments, group_membership, groups, message_attachments, messages, messages::dsl,
};
use crate::services::ws_registry::ConnectionRegistry;
use crate::utils::pagination::validate_limit;
use crate::utils::transaction::AsyncTransaction;
use crate::{
    features::{
        messages::dto::BulkDeletedPayload,
        notifications::dto::{NotificationPayload, NotificationType},
    },
    services::events::ServerWsMessage,
};

/// Project the same visibility-filtered history windows for interactive reads and replay.
pub async fn load_history(
    uid: i32,
    chat_id: i64,
    q: ListMessagesQuery,
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListMessagesResponse, AppError> {
    check_membership(conn, chat_id, uid)?;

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

fn validate_client_message_type(message_type: &MessageType) -> Result<(), AppError> {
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
            &sent.member_uids,
            root,
            super::threads::ThreadSendOptions {
                publish_immediately: true,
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
async fn forward_conflict(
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
pub struct MessageEditor<'a> {
    pub restricted_user_group_ids: &'a [i32],
    pub media: &'a MediaStore,
    pub avatars: &'a Arc<AvatarService>,
    pub ws_registry: &'a Arc<ConnectionRegistry>,
    pub message_search: &'a Option<Arc<MessageSearchService>>,
    pub link_previews: &'a Arc<LinkPreviewService>,
}

impl MessageEditor<'_> {
    /// Lock the message and attachments before replacing content, mentions and preview metadata.
    pub async fn edit(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        body: UpdateMessageBody,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        check_membership(conn, chat_id, uid)?;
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
                let existing_ids = message_attachments::table
                    .filter(message_attachments::message_id.eq(message_id))
                    .select(message_attachments::attachment_id)
                    .load::<i64>(conn)?;
                let linked_ids = message_attachments::table
                    .filter(message_attachments::attachment_id.eq_any(&attachment_ids))
                    .select(message_attachments::attachment_id)
                    .load::<i64>(conn)?;
                if requested.len() != attachment_ids.len()
                    || requested.iter().any(|attachment| {
                        !existing_ids.contains(&attachment.id)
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
                insert_attachment_links(conn, message_id, &attachment_ids)?;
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

impl Messages {
    pub async fn list(
        &self,
        uid: i32,
        chat_id: i64,
        query: ListMessagesQuery,
        conn: &mut PgConnection,
    ) -> Result<ListMessagesResponse, AppError> {
        load_history(uid, chat_id, query, conn, &self.media, &self.avatars).await
    }

    pub async fn edit(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        body: UpdateMessageBody,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        MessageEditor {
            restricted_user_group_ids: &self.restricted_user_group_ids,
            media: &self.media,
            avatars: &self.avatars,
            ws_registry: &self.ws_registry,
            message_search: &self.message_search,
            link_previews: &self.link_previews,
        }
        .edit(uid, chat_id, message_id, body, conn)
        .await
    }

    /// Release the membership check connection before awaiting remote previews.
    pub async fn preview_links(
        &self,
        db: &crate::state::DbPool,
        uid: i32,
        chat_id: i64,
        urls: Vec<String>,
    ) -> Result<Vec<crate::features::media::link_previews::dto::LinkPreviewResponse>, AppError>
    {
        {
            let mut conn = db.get()?;
            check_membership(&mut conn, chat_id, uid)?;
        }
        self.link_previews.drafts.fetch(uid, urls).await
    }

    /// Load one published message, including membership events only when visible.
    pub async fn get(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        check_membership(conn, chat_id, uid)?;

        let message: Message = messages::table
            .filter(
                dsl::id
                    .eq(message_id)
                    .and(dsl::chat_id.eq(chat_id))
                    .and(dsl::deleted_at.is_null())
                    .and(dsl::is_published.eq(true)),
            )
            .select(Message::as_select())
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Message not found"))?;

        if message.system_kind.is_some_and(|kind| kind.is_membership())
            && !load_chat_settings_for_chat(conn, uid, chat_id)?.2.can_view
        {
            return Err(AppError::NotFound("Message not found"));
        }
        let messages_vec =
            attach_metadata(conn, vec![message], &self.media, &self.avatars, uid).await?;
        let response = messages_vec.into_iter().next().unwrap();

        Ok(response)
    }

    /// Resolve the bundle attached to a visible chat message.
    pub fn list_forwarded_messages(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<crate::features::messages::dto::ForwardedMessagesResponse, AppError> {
        use super::core::{
            deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
            load_chat_forwarded_bundle_id, load_forwarded_bundle,
        };
        let bundle_id = load_chat_forwarded_bundle_id(conn, chat_id, message_id, uid)?;
        let bundle = load_forwarded_bundle(conn, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(conn, &self.media, &self.avatars, uid, total, items)
    }

    /// Load a nested bundle only if it is reachable from the visible root.
    pub fn list_forwarded_bundle_messages(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        bundle_id: i64,
        conn: &mut PgConnection,
    ) -> Result<crate::features::messages::dto::ForwardedMessagesResponse, AppError> {
        use super::core::{
            deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
            load_chat_forwarded_bundle_id, load_target_forwarded_bundle_from_root,
        };
        let root_bundle_id = load_chat_forwarded_bundle_id(conn, chat_id, message_id, uid)?;
        let bundle = load_target_forwarded_bundle_from_root(conn, root_bundle_id, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(conn, &self.media, &self.avatars, uid, total, items)
    }

    /// Commit the message and sender read state together. Only new sends trigger publication.
    pub async fn send(
        &self,
        principal: Principal,
        chat_id: i64,
        body: CreateMessageBody,
        mark_read: bool,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<MessageResponse, AppError> {
        let uid = principal.require_user_action(
            conn,
            &self.authz_service,
            AuthzAction::OnBehalfOfMessageSend,
        )?;
        validate_client_message_type(&body.message_type)?;
        let attachment_ids = parse_attachment_ids(&body.attachment_ids)?;
        let publish_immediately = !matches!(body.message_type, MessageType::Audio);
        let mut previews = crate::features::media::link_previews::prepare(
            matches!(
                body.message_type,
                MessageType::Text | MessageType::Audio | MessageType::File
            )
            .then_some(body.message.as_deref())
            .flatten(),
            body.metadata.as_ref(),
            Utc::now(),
        )?;
        self.link_previews.drafts.apply(uid, &mut previews);
        let read_policy = SenderReadPolicy::from_mark_read(mark_read);
        let (send_result, read) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_sender_message(
                    conn,
                    chat_id,
                    None,
                    uid,
                    &self.restricted_user_group_ids,
                    read_policy,
                )?;
                let send_result = send_client_message(
                    conn,
                    SendPreparedMessageDeps {
                        id_gen: &self.id_gen,
                        media: &self.media,
                        avatars: &self.avatars,
                        metrics,
                    },
                    &target,
                    PreparedMessageSend {
                        metadata: previews.metadata,
                        system_kind: None,
                        forwarded_from_message_id: None,
                        chat_id,
                        chat_kind: target.kind,
                        sender_uid: uid,
                        message: body.message,
                        message_type: body.message_type,
                        sticker_id: body.sticker_id,
                        reply_to_id: body.reply_to_id,
                        reply_root_id: None,
                        client_generated_id: body.client_generated_id,
                        attachments: PreparedAttachments::Uploads(attachment_ids),
                        publish_immediately,
                        forwarded_bundle_id: None,
                        forwarded_preview: None,
                        forward_origin: None,
                    },
                )
                .await?;
                let read = match &send_result {
                    SendMessageOutcome::Created(sent) => {
                        record_sender_read(conn, &sent.response, read_policy)?
                            .map(|read| read.finalize(conn, uid))
                            .transpose()?
                    }
                    SendMessageOutcome::Duplicate(_) => None,
                };
                Ok((send_result, read))
            }
            .await;
            transaction.finish(result)?
        };

        let response = match send_result {
            SendMessageOutcome::Created(send_result) => {
                let send_result = *send_result;
                if read.is_none() {
                    self.ws_registry.invalidate_unread(&[uid]);
                }
                send_result
                    .side_effects
                    .fire(&self.ws_registry, &self.push_service);
                if !previews.work.is_empty() {
                    self.link_previews.enqueue(LinkPreviewJob::new(
                        &send_result.inserted_message,
                        previews.expires_at,
                        previews.work,
                    ));
                }
                if let Some(search_service) = &self.message_search {
                    search_service.index_messages(vec![send_result.inserted_message.id]);
                }
                if matches!(send_result.response.message_type, MessageType::Audio) {
                    self.audio_transcode
                        .enqueue_message(send_result.response.id);
                }
                send_result.response
            }
            SendMessageOutcome::Duplicate(response) => *response,
        };

        if let Some(read) = read {
            read.publish(conn, &self.ws_registry, uid)?;
        }
        Ok(response)
    }

    /// Capture several sources in a single bundle and commit it with the sender read state.
    pub async fn forward(
        &self,
        uid: i32,
        dest_chat_id: i64,
        body: ForwardMessagesBody,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<MessageResponse, AppError> {
        let read_policy = SenderReadPolicy::IfCaughtUp;
        let (send_result, read, subscription_changes) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_sender_message(
                    conn,
                    dest_chat_id,
                    body.thread_id,
                    uid,
                    &self.restricted_user_group_ids,
                    read_policy,
                )?;
                let prepared = match prepare_forward_message(
                    conn,
                    self.id_gen.as_ref(),
                    uid,
                    dest_chat_id,
                    target.kind,
                    &body,
                )
                .await
                {
                    Err(AppError::Conflict(MESSAGE_ID_CONFLICT)) => {
                        return Err(forward_conflict(
                            conn,
                            (&self.media, &self.avatars),
                            &body.client_generated_id,
                            uid,
                            dest_chat_id,
                            body.thread_id,
                        )
                        .await);
                    }
                    other => other?,
                };
                let send_result = send_client_message(
                    conn,
                    SendPreparedMessageDeps {
                        id_gen: &self.id_gen,
                        media: &self.media,
                        avatars: &self.avatars,
                        metrics,
                    },
                    &target,
                    prepared,
                )
                .await?;
                let SendMessageOutcome::Created(created) = &send_result else {
                    return Ok((send_result, None, Vec::new()));
                };
                let (read, subscription_changes) =
                    record_forward_send(conn, created, target.thread_root.as_ref())?;
                Ok((send_result, read, subscription_changes))
            }
            .await;
            transaction.finish(result)?
        };

        let created = match send_result {
            SendMessageOutcome::Created(created) => *created,
            SendMessageOutcome::Duplicate(response) => return Ok(*response),
        };
        created
            .side_effects
            .fire(&self.ws_registry, &self.push_service);
        if let Some(read) = read {
            read.publish(conn, &self.ws_registry, uid)?;
        }
        if let Some(thread_id) = body.thread_id {
            for changed_uid in subscription_changes {
                super::threads::broadcast_thread_membership_changed_to_user(
                    conn,
                    &self.ws_registry,
                    changed_uid,
                    dest_chat_id,
                    thread_id,
                )?;
            }
            self.broadcast_thread_send_updates(
                conn,
                dest_chat_id,
                thread_id,
                &created.member_uids,
                uid,
            )
            .await;
        }
        Ok(created.response)
    }

    /// Forward one source in its original format, resolving retries against the destination.
    pub async fn forward_one(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        body: ForwardMessageBody,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<MessageResponse, AppError> {
        let read_policy = SenderReadPolicy::IfCaughtUp;
        let (send_result, read, subscription_changes) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_sender_message(
                    conn,
                    chat_id,
                    body.thread_id,
                    uid,
                    &self.restricted_user_group_ids,
                    read_policy,
                )?;
                let prepared = match prepare_single_forward(
                    conn,
                    SingleForwardDeps {
                        media: &self.media,
                        avatars: &self.avatars,
                    },
                    uid,
                    chat_id,
                    target.kind,
                    message_id,
                    &body,
                )
                .await
                {
                    Err(AppError::Conflict(MESSAGE_ID_CONFLICT)) => {
                        return Err(forward_conflict(
                            conn,
                            (&self.media, &self.avatars),
                            &body.client_generated_id,
                            uid,
                            chat_id,
                            body.thread_id,
                        )
                        .await);
                    }
                    other => other?,
                };
                let send_result = match prepared {
                    PreparedSingleForward::Existing(existing) => {
                        let response =
                            attach_metadata(conn, vec![*existing], &self.media, &self.avatars, uid)
                                .await?
                                .into_iter()
                                .next()
                                .ok_or(AppError::Internal("Failed to build message response"))?;
                        return Ok((
                            SendMessageOutcome::Duplicate(Box::new(response)),
                            None,
                            Vec::new(),
                        ));
                    }
                    PreparedSingleForward::New(prepared) => {
                        send_client_message(
                            conn,
                            SendPreparedMessageDeps {
                                id_gen: &self.id_gen,
                                media: &self.media,
                                avatars: &self.avatars,
                                metrics,
                            },
                            &target,
                            *prepared,
                        )
                        .await?
                    }
                };
                let SendMessageOutcome::Created(created) = &send_result else {
                    return Ok((send_result, None, Vec::new()));
                };
                let (read, subscription_changes) =
                    record_forward_send(conn, created, target.thread_root.as_ref())?;
                Ok((send_result, read, subscription_changes))
            }
            .await;
            transaction.finish(result)?
        };
        let created = match send_result {
            SendMessageOutcome::Created(created) => *created,
            SendMessageOutcome::Duplicate(response) => return Ok(*response),
        };
        created
            .side_effects
            .fire(&self.ws_registry, &self.push_service);
        if let Some(search) = &self.message_search {
            search.index_messages(vec![created.inserted_message.id]);
        }
        if let Some(read) = read {
            read.publish(conn, &self.ws_registry, uid)?;
        }
        if let Some(thread_id) = body.thread_id {
            for changed_uid in subscription_changes {
                super::threads::broadcast_thread_membership_changed_to_user(
                    conn,
                    &self.ws_registry,
                    changed_uid,
                    chat_id,
                    thread_id,
                )?;
            }
            self.broadcast_thread_send_updates(conn, chat_id, thread_id, &created.member_uids, uid)
                .await;
        }
        Ok(created.response)
    }

    /// Commit a reply with its subscriptions and read state, then publish thread changes.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_in_thread(
        &self,
        uid: i32,
        chat_id: i64,
        thread_id: i64,
        body: CreateMessageBody,
        mark_read: bool,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<MessageResponse, AppError> {
        validate_client_message_type(&body.message_type)?;
        let attachment_ids = parse_attachment_ids(&body.attachment_ids)?;
        let publish_immediately = !matches!(body.message_type, MessageType::Audio);
        let mut previews = crate::features::media::link_previews::prepare(
            matches!(
                body.message_type,
                MessageType::Text | MessageType::Audio | MessageType::File
            )
            .then_some(body.message.as_deref())
            .flatten(),
            body.metadata.as_ref(),
            Utc::now(),
        )?;
        self.link_previews.drafts.apply(uid, &mut previews);
        let read_policy = SenderReadPolicy::from_mark_read(mark_read);
        let (send_result, read, subscription_changes) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_sender_message(
                    conn,
                    chat_id,
                    Some(thread_id),
                    uid,
                    &self.restricted_user_group_ids,
                    read_policy,
                )?;
                let root_msg = target.thread_root.as_ref().ok_or(AppError::Internal(
                    "Thread authorization did not return a thread root",
                ))?;
                let send_result = send_client_message(
                    conn,
                    SendPreparedMessageDeps {
                        id_gen: &self.id_gen,
                        media: &self.media,
                        avatars: &self.avatars,
                        metrics,
                    },
                    &target,
                    PreparedMessageSend {
                        metadata: previews.metadata,
                        system_kind: None,
                        forwarded_from_message_id: None,
                        chat_id,
                        chat_kind: target.kind,
                        sender_uid: uid,
                        message: body.message,
                        message_type: body.message_type,
                        sticker_id: body.sticker_id,
                        reply_to_id: body.reply_to_id,
                        reply_root_id: Some(thread_id),
                        client_generated_id: body.client_generated_id,
                        attachments: PreparedAttachments::Uploads(attachment_ids),
                        publish_immediately,
                        forwarded_bundle_id: None,
                        forwarded_preview: None,
                        forward_origin: None,
                    },
                )
                .await?;
                let SendMessageOutcome::Created(created) = &send_result else {
                    return Ok((send_result, None, Vec::new()));
                };
                let thread_state = super::threads::record_thread_send(
                    conn,
                    &created.response,
                    &created.member_uids,
                    root_msg,
                    super::threads::ThreadSendOptions {
                        publish_immediately,
                        subscribe_mentioned_users: true,
                        read_policy,
                    },
                )?;
                let read = thread_state
                    .read
                    .map(|read| read.finalize(conn, uid))
                    .transpose()?;
                Ok((send_result, read, thread_state.subscription_changes))
            }
            .await;
            transaction.finish(result)?
        };

        let send_result = match send_result {
            SendMessageOutcome::Created(send_result) => *send_result,
            SendMessageOutcome::Duplicate(response) => return Ok(*response),
        };
        let response = send_result.response;
        let member_uids = send_result.member_uids;
        let msg_side_effects = send_result.side_effects;
        if read.is_none() {
            self.ws_registry.invalidate_unread(&[uid]);
        }
        msg_side_effects.fire(&self.ws_registry, &self.push_service);
        if !previews.work.is_empty() {
            self.link_previews.enqueue(LinkPreviewJob::new(
                &send_result.inserted_message,
                previews.expires_at,
                previews.work,
            ));
        }
        if let Some(search_service) = &self.message_search {
            search_service.index_messages(vec![response.id]);
        }
        if matches!(response.message_type, MessageType::Audio) {
            self.audio_transcode.enqueue_message(response.id);
        }
        if let Some(read) = read {
            read.publish(conn, &self.ws_registry, uid)?;
        }
        for changed_uid in subscription_changes {
            super::threads::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                changed_uid,
                chat_id,
                thread_id,
            )?;
        }
        if publish_immediately {
            self.broadcast_thread_send_updates(conn, chat_id, thread_id, &member_uids, uid)
                .await;
        }
        Ok(response)
    }

    /// Soft-delete one message and reconcile any affected thread and pin state.
    pub async fn delete(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        check_membership(conn, chat_id, uid)?;
        social::require_chat_writable(conn, chat_id, uid, &self.restricted_user_group_ids)?;
        let deleted_message: Message = conn.transaction::<_, AppError, _>(|conn| {
            let message: Message = messages::table
                .filter(dsl::id.eq(message_id).and(dsl::chat_id.eq(chat_id)))
                .for_update()
                .select(Message::as_select())
                .first(conn)
                .optional()?
                .ok_or(AppError::NotFound("Message not found"))?;
            if message.system_kind.is_some_and(|kind| kind.is_membership())
                && !load_chat_settings_for_chat(conn, uid, chat_id)?.2.can_view
            {
                return Err(AppError::NotFound("Message not found"));
            }
            if message.sender_uid != uid {
                let role = load_requester_group_role(conn, chat_id, uid)?;
                if role != Some(GroupRole::Admin) {
                    return Err(AppError::Forbidden("You can only delete your own messages"));
                }
            }
            super::message_deletion::validate_deletable_message_type(&message.message_type)?;
            if message.deleted_at.is_some() {
                return Err(AppError::Gone("Message already deleted"));
            }
            if !message.is_published {
                return Err(AppError::BadRequest("Cannot delete unpublished message"));
            }
            let now = Utc::now();
            let deleted_message: Message =
                diesel::update(messages::table.filter(dsl::id.eq(message_id)))
                    .set(dsl::deleted_at.eq(Some(now)))
                    .returning(Message::as_returning())
                    .get_result(conn)?;
            {
                use crate::schema::message_mentions::dsl as mm_dsl;
                diesel::delete(mm_dsl::message_mentions.filter(mm_dsl::message_id.eq(message_id)))
                    .execute(conn)?;
            }
            if let Some(reply_root_id) = deleted_message.reply_root_id {
                super::threads::recalculate_thread_meta(conn, chat_id, reply_root_id)?;
            }
            {
                use crate::schema::groups::dsl as g_dsl;
                let group_last_msg: Option<i64> = groups::table
                    .filter(g_dsl::id.eq(chat_id))
                    .select(g_dsl::last_message_id)
                    .first::<Option<i64>>(conn)?;
                if group_last_msg == Some(message_id) {
                    crate::features::chats::chat::recalculate_group_last_message(conn, chat_id)
                        .map_err(|_| diesel::result::Error::RollbackTransaction)?;
                }
            }
            if let Some(thread_root_id) = deleted_message.reply_root_id {
                super::threads::shift_thread_read_pointers_on_delete(
                    conn,
                    thread_root_id,
                    &[message_id],
                )?;
            } else if !deleted_message.has_thread {
                crate::features::chats::chat::shift_chat_read_pointers_on_delete(
                    conn,
                    chat_id,
                    &[message_id],
                )?;
            }
            Ok(deleted_message)
        })?;
        if let Some(search_service) = &self.message_search {
            search_service.index_messages(vec![message_id]);
        }
        let is_membership = deleted_message
            .system_kind
            .is_some_and(|kind| kind.is_membership());
        let response =
            attach_metadata(conn, vec![deleted_message], &self.media, &self.avatars, uid)
                .await?
                .into_iter()
                .next()
                .unwrap();
        let member_uids: Vec<i32> = if is_membership {
            group_membership::table
                .inner_join(groups::table)
                .filter(groups::id.eq(chat_id))
                .filter(super::system_messages::membership_allowed())
                .select(group_membership::uid)
                .load(conn)?
        } else {
            group_membership::table
                .filter(group_membership::chat_id.eq(chat_id))
                .select(group_membership::uid)
                .load(conn)?
        };
        self.ws_registry.broadcast_to_uids(
            &member_uids,
            Arc::new(ServerWsMessage::MessageDeleted(response.clone())),
        );
        if let Some(reply_root_id) = response.reply_root_id {
            if let Err(err) = super::threads::broadcast_thread_update_to_subscribers(
                conn,
                &self.ws_registry,
                chat_id,
                reply_root_id,
            ) {
                tracing::warn!(
                    chat_id,
                    reply_root_id,
                    ?err,
                    "failed to broadcast thread update after reply deletion"
                );
            }
        }
        if let Some(reply_root_id) = response.reply_root_id {
            let root_msg_updated: Option<Message> = messages::table
                .filter(dsl::id.eq(reply_root_id).and(dsl::chat_id.eq(chat_id)))
                .select(Message::as_select())
                .first(conn)
                .ok();
            if let Some(root_msg) = root_msg_updated {
                let root_response =
                    attach_metadata(conn, vec![root_msg], &self.media, &self.avatars, uid)
                        .await?
                        .into_iter()
                        .next();
                if let Some(root_response) = root_response {
                    self.ws_registry.broadcast_to_uids(
                        &member_uids,
                        Arc::new(ServerWsMessage::MessageUpdated(root_response)),
                    );
                }
            }
        }
        Ok(())
    }

    /// Delete the entire selection atomically, then publish the reconciled metadata.
    pub async fn delete_many(
        &self,
        uid: i32,
        chat_id: i64,
        body: BulkDeleteMessagesBody,
        conn: &mut PgConnection,
    ) -> Result<BulkDeletedPayload, AppError> {
        use super::message_deletion::{delete_selection, validate_message_ids};
        let ids = validate_message_ids(body.message_ids)?;
        check_membership(conn, chat_id, uid)?;
        social::require_chat_writable(conn, chat_id, uid, &self.restricted_user_group_ids)?;
        let is_admin = load_requester_group_role(conn, chat_id, uid)? == Some(GroupRole::Admin);
        let deletion = delete_selection(conn, chat_id, uid, is_admin, &ids)?;
        let payload = BulkDeletedPayload {
            chat_id: chat_id.to_string(),
            message_ids: deletion
                .impact
                .message_ids
                .iter()
                .map(i64::to_string)
                .collect(),
            complete: Some(true),
            thread_root_ids: Some(
                deletion
                    .impact
                    .thread_root_ids
                    .iter()
                    .map(i64::to_string)
                    .collect(),
            ),
        };
        if let Some(search) = &self.message_search {
            search.index_messages(ids);
        }
        self.ws_registry.broadcast_to_uids(
            &deletion.member_uids,
            Arc::new(ServerWsMessage::MessagesBulkDeleted(payload.clone())),
        );
        for root in &deletion.roots {
            if let Err(error) = super::threads::broadcast_thread_update_to_uids(
                conn,
                &self.ws_registry,
                &deletion.member_uids,
                chat_id,
                root.id,
            ) {
                tracing::warn!(
                    chat_id,
                    root_id = root.id,
                    ?error,
                    "failed to broadcast thread update after bulk deletion"
                );
            }
        }
        for root in attach_metadata(conn, deletion.roots, &self.media, &self.avatars, uid).await? {
            self.ws_registry.broadcast_to_uids(
                &deletion.member_uids,
                Arc::new(ServerWsMessage::MessageUpdated(root)),
            );
        }
        Ok(payload)
    }

    /// Refresh the root and subscriber views after the reply transaction commits.
    pub(super) async fn broadcast_thread_send_updates(
        &self,
        conn: &mut PgConnection,
        chat_id: i64,
        thread_id: i64,
        member_uids: &[i32],
        uid: i32,
    ) {
        let root = messages::table
            .filter(dsl::id.eq(thread_id).and(dsl::chat_id.eq(chat_id)))
            .select(Message::as_select())
            .first::<Message>(conn)
            .ok();
        if let Some(root) = root {
            match attach_metadata(conn, vec![root], &self.media, &self.avatars, uid).await {
                Ok(responses) => {
                    if let Some(root_response) = responses.into_iter().next() {
                        self.ws_registry.broadcast_to_uids(
                            member_uids,
                            Arc::new(ServerWsMessage::MessageUpdated(root_response)),
                        );
                    }
                }
                Err(error) => tracing::warn!(
                    chat_id,
                    thread_id,
                    ?error,
                    "failed to hydrate thread root for broadcast"
                ),
            }
        }
        if let Err(error) = super::threads::broadcast_thread_update_to_subscribers(
            conn,
            &self.ws_registry,
            chat_id,
            thread_id,
        ) {
            tracing::warn!(
                chat_id,
                thread_id,
                ?error,
                "failed to broadcast thread update after message send"
            );
        }
    }
}

#[cfg(test)]
mod tests;
