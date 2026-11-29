use super::super::service::*;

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

impl MessagesService {
    pub async fn forward_messages(
        &self,
        uid: i32,
        dest_chat_id: i64,
        body: ForwardMessagesBody,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        let (send_result, receipt_advanced, subscription_changes) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_message_send(
                    conn,
                    dest_chat_id,
                    body.thread_id,
                    uid,
                    &self.restricted_user_group_ids,
                )?;
                let prepared = match prepare_forward_message(
                    conn,
                    self.message_writer.id_gen.as_ref(),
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
                            (&self.message_writer.media, &self.message_writer.avatars),
                            &body.client_generated_id,
                            uid,
                            dest_chat_id,
                            body.thread_id,
                        )
                        .await);
                    }
                    other => other?,
                };
                let send_result = self
                    .message_writer
                    .send_client_message(conn, prepared)
                    .await?;
                let SendMessageOutcome::Created(created) = &send_result else {
                    return Ok((send_result, false, Vec::new()));
                };
                let (receipt_advanced, subscription_changes) =
                    if let Some(root) = &target.thread_root {
                        let thread_state = crate::features::threads::queries::record_thread_send(
                            conn,
                            &created.response,
                            &created.member_uids,
                            root,
                            crate::features::threads::queries::ThreadSendOptions {
                                publish_immediately: true,
                                subscribe_mentioned_users: false,
                                mark_read: true,
                            },
                        )?;
                        (
                            thread_state.receipt_advanced,
                            thread_state.subscription_changes,
                        )
                    } else {
                        crate::features::chats::queries::mark_chat_as_read(
                            conn,
                            dest_chat_id,
                            uid,
                            created.response.id,
                        )?;
                        (
                            crate::features::chats::read_receipts::advance_chat_read_receipt(
                                conn,
                                dest_chat_id,
                                uid,
                                created.response.id,
                            )?,
                            Vec::new(),
                        )
                    };
                Ok((send_result, receipt_advanced, subscription_changes))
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
        if receipt_advanced {
            crate::features::chats::read_receipts::broadcast_read_receipt_changed_if_dm(
                conn,
                &self.ws_registry,
                dest_chat_id,
                false,
                Some(uid),
                body.thread_id,
            )?;
        }
        if let Some(thread_id) = body.thread_id {
            for changed_uid in subscription_changes {
                crate::features::threads::queries::broadcast_thread_membership_changed_to_user(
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

    pub async fn forward_message(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        body: ForwardMessageBody,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        let (send_result, receipt_advanced, subscription_changes) = {
            let mut transaction = AsyncTransaction::begin(conn)?;
            let conn = transaction.connection();
            let result = async {
                let target = authorize_message_send(
                    conn,
                    chat_id,
                    body.thread_id,
                    uid,
                    &self.restricted_user_group_ids,
                )?;
                let prepared = match self
                    .message_writer
                    .prepare_single_forward(conn, uid, chat_id, target.kind, message_id, &body)
                    .await
                {
                    Err(AppError::Conflict(MESSAGE_ID_CONFLICT)) => {
                        return Err(forward_conflict(
                            conn,
                            (&self.message_writer.media, &self.message_writer.avatars),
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
                        let response = attach_metadata(
                            conn,
                            vec![*existing],
                            &self.message_writer.media,
                            &self.message_writer.avatars,
                            uid,
                        )
                        .await?
                        .into_iter()
                        .next()
                        .ok_or(AppError::Internal("Failed to build message response"))?;
                        return Ok((
                            SendMessageOutcome::Duplicate(Box::new(response)),
                            false,
                            Vec::new(),
                        ));
                    }
                    PreparedSingleForward::New(prepared) => {
                        self.message_writer
                            .send_client_message(conn, *prepared)
                            .await?
                    }
                };
                let SendMessageOutcome::Created(created) = &send_result else {
                    return Ok((send_result, false, Vec::new()));
                };
                let (receipt_advanced, subscription_changes) =
                    if let Some(root) = &target.thread_root {
                        let thread_state = crate::features::threads::queries::record_thread_send(
                            conn,
                            &created.response,
                            &created.member_uids,
                            root,
                            crate::features::threads::queries::ThreadSendOptions {
                                publish_immediately: true,
                                subscribe_mentioned_users: false,
                                mark_read: true,
                            },
                        )?;
                        (
                            thread_state.receipt_advanced,
                            thread_state.subscription_changes,
                        )
                    } else {
                        crate::features::chats::queries::mark_chat_as_read(
                            conn,
                            chat_id,
                            uid,
                            created.response.id,
                        )?;
                        (
                            crate::features::chats::read_receipts::advance_chat_read_receipt(
                                conn,
                                chat_id,
                                uid,
                                created.response.id,
                            )?,
                            Vec::new(),
                        )
                    };
                Ok((send_result, receipt_advanced, subscription_changes))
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
            search.upsert_response_best_effort(&created.response);
        }
        if receipt_advanced {
            crate::features::chats::read_receipts::broadcast_read_receipt_changed_if_dm(
                conn,
                &self.ws_registry,
                chat_id,
                false,
                Some(uid),
                body.thread_id,
            )?;
        }
        if let Some(thread_id) = body.thread_id {
            for changed_uid in subscription_changes {
                crate::features::threads::queries::broadcast_thread_membership_changed_to_user(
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
}
