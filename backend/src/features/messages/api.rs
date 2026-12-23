use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use super::core::{
    attach_metadata, authorize_sender_message, parse_attachment_ids, record_sender_read,
    send_client_message, PreparedAttachments, PreparedMessageSend, SendMessageOutcome,
    SendPreparedMessageDeps, SenderReadPolicy, MESSAGE_ID_CONFLICT,
};
use super::forwarding::prepare_forward_message;
use super::operations::{
    forward_conflict, load_history_for_member, record_forward_send, validate_client_message_type,
    MessageEditor,
};
use super::single_forwarding::{prepare_single_forward, PreparedSingleForward, SingleForwardDeps};
use super::MessagesApi;
use crate::errors::AppError;
use crate::features::authorization::{Action as AuthzAction, Actor, ChatMember};
use crate::features::chats::groups::load_requester_group_role;
use crate::features::identity::authentication::Principal;
use crate::features::identity::user::load_chat_settings_for_chat;
use crate::features::media::link_previews::LinkPreviewJob;
use crate::features::messages::dto::{
    BulkDeleteMessagesBody, BulkDeletedPayload, CreateMessageBody, ForwardMessageBody,
    ForwardMessagesBody, ListMessagesQuery, ListMessagesResponse, MessageResponse,
    UpdateMessageBody,
};
use crate::features::social::relationships as social;
use crate::metrics::Metrics;
use crate::models::{GroupRole, Message, MessageType};
use crate::schema::{group_membership, groups, messages, messages::dsl};
use crate::services::events::ServerWsMessage;
use crate::utils::transaction::AsyncTransaction;

#[path = "api/forward.rs"]
mod forward;

impl MessagesApi {
    pub async fn list(
        &self,
        actor: &Actor,
        chat_id: i64,
        query: ListMessagesQuery,
        conn: &mut PgConnection,
    ) -> Result<ListMessagesResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        load_history_for_member(&member, query, conn, &self.media, &self.avatars).await
    }

    pub async fn edit(
        &self,
        actor: &Actor,
        chat_id: i64,
        message_id: i64,
        body: UpdateMessageBody,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        MessageEditor {
            restricted_user_group_ids: &self.restricted_user_group_ids,
            media: &self.media,
            avatars: &self.avatars,
            ws_registry: &self.ws_registry,
            message_search: &self.message_search,
            link_previews: &self.link_previews,
        }
        .edit(&member, message_id, body, conn)
        .await
    }

    /// Release the membership check connection before awaiting remote previews.
    pub async fn preview_links(
        &self,
        db: &crate::state::DbPool,
        actor: &Actor,
        chat_id: i64,
        urls: Vec<String>,
    ) -> Result<Vec<crate::features::media::link_previews::dto::LinkPreviewResponse>, AppError>
    {
        let member = {
            let mut conn = db.get()?;
            ChatMember::authorize(&mut conn, actor, chat_id)?
        };
        self.link_previews.drafts.fetch(member.uid(), urls).await
    }

    /// Load one published message, including membership events only when visible.
    pub async fn get(
        &self,
        actor: &Actor,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let chat_id = member.chat_id();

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
        actor: &Actor,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<crate::features::messages::dto::ForwardedMessagesResponse, AppError> {
        use super::core::{
            deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
            load_chat_forwarded_bundle_id, load_forwarded_bundle,
        };
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let bundle_id = load_chat_forwarded_bundle_id(conn, &member, message_id)?;
        let bundle = load_forwarded_bundle(conn, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(
            conn,
            &self.media,
            &self.avatars,
            member.uid(),
            total,
            items,
        )
    }

    /// Load a nested bundle only if it is reachable from the visible root.
    pub fn list_forwarded_bundle_messages(
        &self,
        actor: &Actor,
        chat_id: i64,
        message_id: i64,
        bundle_id: i64,
        conn: &mut PgConnection,
    ) -> Result<crate::features::messages::dto::ForwardedMessagesResponse, AppError> {
        use super::core::{
            deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
            load_chat_forwarded_bundle_id, load_target_forwarded_bundle_from_root,
        };
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let root_bundle_id = load_chat_forwarded_bundle_id(conn, &member, message_id)?;
        let bundle = load_target_forwarded_bundle_from_root(conn, root_bundle_id, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(
            conn,
            &self.media,
            &self.avatars,
            member.uid(),
            total,
            items,
        )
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
        super::core::validate_text_size(body.message.as_deref())?;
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
        actor: &Actor,
        dest_chat_id: i64,
        body: ForwardMessagesBody,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<MessageResponse, AppError> {
        let uid = actor.uid();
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
        actor: &Actor,
        chat_id: i64,
        message_id: i64,
        body: ForwardMessageBody,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<MessageResponse, AppError> {
        let uid = actor.uid();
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
        actor: &Actor,
        chat_id: i64,
        thread_id: i64,
        body: CreateMessageBody,
        mark_read: bool,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<MessageResponse, AppError> {
        let uid = actor.uid();
        validate_client_message_type(&body.message_type)?;
        super::core::validate_text_size(body.message.as_deref())?;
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
        actor: &Actor,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let chat_id = member.chat_id();
        social::require_chat_writable(conn, chat_id, uid, &self.restricted_user_group_ids)?;
        let deleted_message: Message = conn.transaction::<_, AppError, _>(|conn| {
            super::message_deletion::lock_recall_roots(conn, chat_id, &[message_id])?;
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
        actor: &Actor,
        chat_id: i64,
        body: BulkDeleteMessagesBody,
        conn: &mut PgConnection,
    ) -> Result<BulkDeletedPayload, AppError> {
        use super::message_deletion::{delete_selection, validate_message_ids};
        let ids = validate_message_ids(body.message_ids)?;
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let chat_id = member.chat_id();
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
