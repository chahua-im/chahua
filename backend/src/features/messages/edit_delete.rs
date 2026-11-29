use super::service::*;

impl MessagesService {
    pub async fn patch_message(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        body: UpdateMessageBody,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        check_membership(conn, chat_id, uid)?;
        social::require_chat_writable(conn, chat_id, uid, &self.restricted_user_group_ids)?;
        let attachment_ids = parse_attachment_ids(&body.attachment_ids)?;
        let (updated_message, added_mention_uids, previews) =
            conn.transaction::<_, AppError, _>(|conn| {
                use crate::db::schema::attachments::dsl as a_dsl;
                use crate::features::chats::speaking;
                speaking::lock_chat(conn, chat_id, false)?;
                let message: Message = messages::table
                    .filter(dsl::id.eq(message_id).and(dsl::chat_id.eq(chat_id)))
                    .for_update()
                    .select(Message::as_select())
                    .first(conn)
                    .optional()?
                    .ok_or(AppError::NotFound("Message not found"))?;
                let now = crate::infra::link_previews::finalize::next_edit_timestamp(
                    Utc::now(),
                    message.updated_at,
                );
                if message.system_kind.is_some_and(|kind| kind.is_membership())
                    && !crate::features::users::settings::load_chat_settings_for_chat(
                        conn, uid, chat_id,
                    )?
                    .2
                    .can_view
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
                speaking::require_edit(conn, &message, uid)?;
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
                let mut previews = crate::infra::link_previews::prepare_edit(
                    &body.message,
                    body.metadata.as_ref(),
                    message.metadata.as_ref(),
                    Utc::now(),
                )?;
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
                    sync_edited_message_mentions(conn, &message, &body.message, uid, now)?;
                Ok((updated_message, added_mention_uids, previews))
            })?;
        if let Some(search_service) = &self.message_search {
            search_service.upsert_message_best_effort(updated_message.clone());
        }
        let edited_thread_root_id = updated_message.reply_root_id;
        let preview_job = (!previews.work.is_empty())
            .then(|| LinkPreviewJob::new(&updated_message, previews.expires_at, previews.work));
        let response = attach_metadata(
            conn,
            vec![updated_message],
            &self.message_writer.media,
            &self.message_writer.avatars,
            uid,
        )
        .await?
        .into_iter()
        .next()
        .unwrap();
        let member_uids: Vec<i32> = {
            use crate::db::schema::group_membership as gm_dsl;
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
                crate::features::threads::queries::broadcast_thread_membership_changed_to_user(
                    conn,
                    &self.ws_registry,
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
            };
            self.ws_registry.broadcast_to_uids(
                &added_mention_uids,
                Arc::new(ServerWsMessage::Notification(payload)),
            );
        }
        Ok(response)
    }

    pub async fn delete_message(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        check_membership(conn, chat_id, uid)?;
        social::require_chat_writable(conn, chat_id, uid, &self.restricted_user_group_ids)?;
        let message: Message = messages::table
            .filter(dsl::id.eq(message_id).and(dsl::chat_id.eq(chat_id)))
            .select(Message::as_select())
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Message not found"))?;
        if message.system_kind.is_some_and(|kind| kind.is_membership())
            && !crate::features::users::settings::load_chat_settings_for_chat(conn, uid, chat_id)?
                .2
                .can_view
        {
            return Err(AppError::NotFound("Message not found"));
        }
        if message.sender_uid != uid {
            let role = load_requester_group_role(conn, chat_id, uid)?;
            if role != Some(GroupRole::Admin) {
                return Err(AppError::Forbidden("You can only delete your own messages"));
            }
        }
        crate::features::messages::deletion::validate_deletable_message_type(
            &message.message_type,
        )?;
        if message.deleted_at.is_some() {
            return Err(AppError::Gone("Message already deleted"));
        }
        if !message.is_published {
            return Err(AppError::BadRequest("Cannot delete unpublished message"));
        }
        let now = Utc::now();
        let deleted_message: Message = conn.transaction::<_, diesel::result::Error, _>(|conn| {
            let deleted_message: Message =
                diesel::update(messages::table.filter(dsl::id.eq(message_id)))
                    .set(dsl::deleted_at.eq(Some(now)))
                    .returning(Message::as_returning())
                    .get_result(conn)?;
            {
                use crate::db::schema::message_mentions::dsl as mm_dsl;
                diesel::delete(mm_dsl::message_mentions.filter(mm_dsl::message_id.eq(message_id)))
                    .execute(conn)?;
            }
            if let Some(reply_root_id) = deleted_message.reply_root_id {
                crate::features::threads::queries::recalculate_thread_meta(
                    conn,
                    chat_id,
                    reply_root_id,
                )?;
            }
            {
                use crate::db::schema::groups::dsl as g_dsl;
                let group_last_msg: Option<i64> = groups::table
                    .filter(g_dsl::id.eq(chat_id))
                    .select(g_dsl::last_message_id)
                    .first::<Option<i64>>(conn)?;
                if group_last_msg == Some(message_id) {
                    crate::features::chats::queries::recalculate_group_last_message(conn, chat_id)
                        .map_err(|_| diesel::result::Error::RollbackTransaction)?;
                }
            }
            if let Some(thread_root_id) = deleted_message.reply_root_id {
                crate::features::threads::queries::shift_thread_read_pointers_on_delete(
                    conn,
                    thread_root_id,
                    &[message_id],
                )?;
            } else if !deleted_message.has_thread {
                crate::features::chats::queries::shift_chat_read_pointers_on_delete(
                    conn,
                    chat_id,
                    &[message_id],
                )?;
            }
            Ok(deleted_message)
        })?;
        if let Some(search_service) = &self.message_search {
            search_service.delete_message_best_effort(message_id);
        }
        let response = attach_metadata(
            conn,
            vec![deleted_message],
            &self.message_writer.media,
            &self.message_writer.avatars,
            uid,
        )
        .await?
        .into_iter()
        .next()
        .unwrap();
        let member_uids: Vec<i32> = if message.system_kind.is_some_and(|kind| kind.is_membership())
        {
            group_membership::table
                .inner_join(groups::table)
                .filter(groups::id.eq(chat_id))
                .filter(crate::features::messages::system::membership_allowed())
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
            if let Err(err) =
                crate::features::threads::queries::broadcast_thread_update_to_subscribers(
                    conn,
                    &self.ws_registry,
                    chat_id,
                    reply_root_id,
                )
            {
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
                let root_response = attach_metadata(
                    conn,
                    vec![root_msg],
                    &self.message_writer.media,
                    &self.message_writer.avatars,
                    uid,
                )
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

    pub async fn bulk_delete_messages(
        &self,
        uid: i32,
        chat_id: i64,
        body: BulkDeleteMessagesBody,
        conn: &mut PgConnection,
    ) -> Result<BulkDeletedPayload, AppError> {
        use crate::features::messages::deletion::{delete_selection, validate_message_ids};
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
            search.delete_message_ids_best_effort(ids);
        }
        self.ws_registry.broadcast_to_uids(
            &deletion.member_uids,
            Arc::new(ServerWsMessage::MessagesBulkDeleted(payload.clone())),
        );
        for root in &deletion.roots {
            if let Err(error) = crate::features::threads::queries::broadcast_thread_update_to_uids(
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
        for root in attach_metadata(
            conn,
            deletion.roots,
            &self.message_writer.media,
            &self.message_writer.avatars,
            uid,
        )
        .await?
        {
            self.ws_registry.broadcast_to_uids(
                &deletion.member_uids,
                Arc::new(ServerWsMessage::MessageUpdated(root)),
            );
        }
        Ok(payload)
    }
}
