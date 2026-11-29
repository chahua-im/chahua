use super::service::*;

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

impl MessagesService {
    pub async fn post_message(
        &self,
        principal: Principal,
        chat_id: i64,
        body: CreateMessageBody,
        mark_read: bool,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        let uid = principal.require_user_action(
            conn,
            &self.authz_service,
            AuthzAction::OnBehalfOfMessageSend,
        )?;
        validate_client_message_type(&body.message_type)?;
        let attachment_ids = parse_attachment_ids(&body.attachment_ids)?;
        let publish_immediately = !matches!(body.message_type, MessageType::Audio);
        let mut previews = crate::infra::link_previews::prepare(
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
        let (send_result, receipt_advanced) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_message_send(
                    conn,
                    chat_id,
                    None,
                    uid,
                    &self.restricted_user_group_ids,
                )?;
                let send_result = self
                    .message_writer
                    .send_client_message(
                        conn,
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
                let receipt_advanced = if let (true, SendMessageOutcome::Created(send_result)) =
                    (mark_read, &send_result)
                {
                    crate::features::chats::queries::mark_chat_as_read(
                        conn,
                        chat_id,
                        uid,
                        send_result.response.id,
                    )?;
                    crate::features::chats::read_receipts::advance_chat_read_receipt(
                        conn,
                        chat_id,
                        uid,
                        send_result.response.id,
                    )?
                } else {
                    false
                };
                Ok((send_result, receipt_advanced))
            }
            .await;
            transaction.finish(result)?
        };

        self.ws_registry.invalidate_unread(&[uid]);
        let response = match send_result {
            SendMessageOutcome::Created(send_result) => {
                let send_result = *send_result;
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
                    search_service.upsert_message_best_effort(send_result.inserted_message);
                }
                if matches!(send_result.response.message_type, MessageType::Audio) {
                    crate::infra::media::audio_transcode::enqueue_message(send_result.response.id);
                }
                send_result.response
            }
            SendMessageOutcome::Duplicate(response) => *response,
        };

        if receipt_advanced {
            crate::features::chats::read_receipts::broadcast_read_receipt_changed_if_dm(
                conn,
                &self.ws_registry,
                chat_id,
                false,
                Some(uid),
                None,
            )?;
        }
        Ok(response)
    }

    pub async fn post_thread_message(
        &self,
        uid: i32,
        chat_id: i64,
        thread_id: i64,
        body: CreateMessageBody,
        mark_read: bool,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        validate_client_message_type(&body.message_type)?;
        let attachment_ids = parse_attachment_ids(&body.attachment_ids)?;
        let publish_immediately = !matches!(body.message_type, MessageType::Audio);
        let mut previews = crate::infra::link_previews::prepare(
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
        let (send_result, receipt_advanced, subscription_changes) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_message_send(
                    conn,
                    chat_id,
                    Some(thread_id),
                    uid,
                    &self.restricted_user_group_ids,
                )?;
                let root_msg = target.thread_root.ok_or(AppError::Internal(
                    "Thread authorization did not return a thread root",
                ))?;
                let send_result = self
                    .message_writer
                    .send_client_message(
                        conn,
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
                let send_result = match send_result {
                    SendMessageOutcome::Created(send_result) => *send_result,
                    SendMessageOutcome::Duplicate(response) => {
                        return Ok((SendMessageOutcome::Duplicate(response), false, Vec::new()));
                    }
                };
                let thread_state = crate::features::threads::queries::record_thread_send(
                    conn,
                    &send_result.response,
                    &send_result.member_uids,
                    &root_msg,
                    crate::features::threads::queries::ThreadSendOptions {
                        publish_immediately,
                        subscribe_mentioned_users: true,
                        mark_read,
                    },
                )?;
                Ok((
                    SendMessageOutcome::Created(Box::new(send_result)),
                    thread_state.receipt_advanced,
                    thread_state.subscription_changes,
                ))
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
        self.ws_registry.invalidate_unread(&[uid]);
        msg_side_effects.fire(&self.ws_registry, &self.push_service);
        if !previews.work.is_empty() {
            self.link_previews.enqueue(LinkPreviewJob::new(
                &send_result.inserted_message,
                previews.expires_at,
                previews.work,
            ));
        }
        if let Some(search_service) = &self.message_search {
            search_service.upsert_response_best_effort(&response);
        }
        if matches!(response.message_type, MessageType::Audio) {
            crate::infra::media::audio_transcode::enqueue_message(response.id);
        }
        if receipt_advanced {
            crate::features::chats::read_receipts::broadcast_read_receipt_changed_if_dm(
                conn,
                &self.ws_registry,
                chat_id,
                false,
                Some(uid),
                Some(thread_id),
            )?;
        }
        for changed_uid in subscription_changes {
            crate::features::threads::queries::broadcast_thread_membership_changed_to_user(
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

    pub(crate) async fn broadcast_thread_send_updates(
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
            match attach_metadata(
                conn,
                vec![root],
                &self.message_writer.media,
                &self.message_writer.avatars,
                uid,
            )
            .await
            {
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
        if let Err(error) =
            crate::features::threads::queries::broadcast_thread_update_to_subscribers(
                conn,
                &self.ws_registry,
                chat_id,
                thread_id,
            )
        {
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
mod message_write_tests;
