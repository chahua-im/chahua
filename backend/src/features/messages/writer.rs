use super::metadata::*;
/// Authorize a user-originated message send and return its validated target
/// context. Call inside the write transaction, before any other write locks.
/// System messages intentionally bypass this boundary because some
/// lifecycle events are recorded after the actor's membership is removed.
pub fn authorize_message_send(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_id: Option<i64>,
    uid: i32,
    restricted_user_group_ids: &[i32],
) -> Result<AuthorizedMessageTarget, MessageSendAuthorizationError> {
    speaking::lock_chat(conn, chat_id, false)?;
    MessageSendMembership::load(conn, chat_id, uid)?
        .ok_or(MessageSendAuthorizationError::NotChatMember)?
        .authorize(conn, chat_id, thread_id, uid, restricted_user_group_ids)
}

#[derive(Queryable)]
pub(crate) struct MessageSendMembership {
    kind: GroupKind,
    dm_uid1: Option<i32>,
    dm_uid2: Option<i32>,
    group_mode: SpeakingMode,
    role: GroupRole,
    member_mode: SpeakingMode,
}

impl MessageSendMembership {
    /// Caller holds the destination's speaking lock until the send transaction ends.
    pub(crate) fn load(
        conn: &mut PgConnection,
        chat_id: i64,
        uid: i32,
    ) -> QueryResult<Option<Self>> {
        groups::table
            .inner_join(group_membership::table)
            .filter(groups::id.eq(chat_id).and(group_membership::uid.eq(uid)))
            .select((
                groups::kind,
                groups::dm_uid1,
                groups::dm_uid2,
                groups::speaking_mode,
                group_membership::role,
                group_membership::speaking_mode,
            ))
            .first(conn)
            .optional()
    }

    pub(crate) fn authorize(
        self,
        conn: &mut PgConnection,
        chat_id: i64,
        thread_id: Option<i64>,
        uid: i32,
        restricted_user_group_ids: &[i32],
    ) -> Result<AuthorizedMessageTarget, MessageSendAuthorizationError> {
        if self.kind == GroupKind::Dm {
            let peer = match (self.dm_uid1, self.dm_uid2) {
                (Some(uid1), Some(uid2)) if uid1 == uid => uid2,
                (Some(uid1), Some(uid2)) if uid2 == uid => uid1,
                _ => return Err(MessageSendAuthorizationError::InvalidDmParticipants),
            };
            social::check_can_dm(conn, uid, peer)?;
        } else if social::group_chat_write_is_restricted(conn, uid, restricted_user_group_ids)? {
            return Err(MessageSendAuthorizationError::GroupChatWriteRestricted);
        }

        let thread_root = thread_id
            .map(|thread_id| {
                let root = messages_schema::table
                    .filter(
                        messages_schema::id
                            .eq(thread_id)
                            .and(messages_schema::chat_id.eq(chat_id))
                            .and(messages_schema::reply_root_id.is_null())
                            .and(messages_schema::is_published.eq(true))
                            .and(
                                messages_schema::deleted_at
                                    .is_null()
                                    .or(messages_schema::has_thread.eq(true)),
                            ),
                    )
                    .select(Message::as_select())
                    .first::<Message>(conn)
                    .optional()?
                    .ok_or(MessageSendAuthorizationError::ThreadRootNotFound)?;

                if root.message_type != MessageType::Text {
                    return Err(MessageSendAuthorizationError::ThreadRootNotText);
                }
                Ok(root)
            })
            .transpose()?;

        let action = match &thread_root {
            None => SpeakingAction::ChatMessage,
            Some(root) if root.has_thread => SpeakingAction::ThreadReply,
            Some(_) => SpeakingAction::CreateThread,
        };
        let mode = speaking::effective_mode(&self.role, self.group_mode, self.member_mode);
        if self.kind == GroupKind::Group && !speaking::allows(mode, action) {
            return Err(MessageSendAuthorizationError::SpeakingRestricted(mode));
        }
        Ok(AuthorizedMessageTarget {
            kind: self.kind,
            thread_root,
        })
    }
}

// ---------------------------------------------------------------------------
// send_prepared_message (shared by messages, invites, pins)
// ---------------------------------------------------------------------------

impl MessageWriter {
    pub async fn send_prepared_message(
        &self,
        conn: &mut PgConnection,
        prepared: PreparedMessageSend,
    ) -> Result<SendMessageOutcome, AppError> {
        self.send_prepared_message_inner(conn, prepared, false)
            .await
    }

    /// Only call after the user has been authorized to send to this destination.
    pub async fn send_client_message(
        &self,
        conn: &mut PgConnection,
        prepared: PreparedMessageSend,
    ) -> Result<SendMessageOutcome, AppError> {
        self.send_prepared_message_inner(conn, prepared, true).await
    }
    /// Write without recording metrics; callers record only after transaction commit.
    pub(in crate::features::messages) async fn write_prepared_message(
        &self,
        conn: &mut PgConnection,
        prepared: PreparedMessageSend,
    ) -> Result<SendMessageOutcome, AppError> {
        self.write_prepared_message_inner(conn, prepared, false)
            .await
    }

    async fn send_prepared_message_inner(
        &self,
        conn: &mut PgConnection,
        prepared: PreparedMessageSend,
        return_conflict_copy: bool,
    ) -> Result<SendMessageOutcome, AppError> {
        let chat_id = prepared.chat_id;
        let chat_kind = prepared.chat_kind;
        let outcome = self
            .write_prepared_message_inner(conn, prepared, return_conflict_copy)
            .await?;
        if matches!(outcome, SendMessageOutcome::Created(_)) {
            self.metrics.chat.record_message(chat_id, chat_kind);
        }
        Ok(outcome)
    }

    async fn write_prepared_message_inner(
        &self,
        conn: &mut PgConnection,
        prepared: PreparedMessageSend,
        return_conflict_copy: bool,
    ) -> Result<SendMessageOutcome, AppError> {
        if prepared.message_type == MessageType::Placeholder
            && (!prepared.attachments.is_empty() || prepared.forwarded_bundle_id.is_some())
        {
            return Err(AppError::BadRequest(
                "Placeholder messages cannot reference media or bundles",
            ));
        }
        if let Some(reply_to_id) = prepared.reply_to_id {
            validate_reply_target(conn, prepared.chat_id, prepared.reply_root_id, reply_to_id)?;
        }
        validate_message_shape(
            &prepared.message_type,
            prepared.message.as_deref(),
            prepared.sticker_id,
        )?;

        let id = ids::next_message_id(self.id_gen.as_ref())
            .await
            .map_err(|e| {
                tracing::error!("ferroid next_message_id: {:?}", e);
                AppError::Internal("ID generation failed")
            })?;

        let now = Utc::now();
        let message_type = prepared.message_type.clone();
        let is_system_message = matches!(message_type, MessageType::System);
        let transcode_status = if matches!(message_type, MessageType::Audio) {
            if prepared.publish_immediately {
                TranscodeStatus::Done
            } else {
                TranscodeStatus::Pending
            }
        } else {
            TranscodeStatus::None
        };

        // Sticker messages never persist text; validation below still inspects the
        // raw request text so a sticker sent with a caption is rejected, not
        // silently trimmed.
        let stored_message = if matches!(prepared.message_type, MessageType::Sticker) {
            None
        } else {
            prepared.message.clone()
        };

        let new_msg = NewMessage {
            system_kind: prepared.system_kind,
            forwarded_from_message_id: prepared.forwarded_from_message_id,
            id,
            message: stored_message.clone(),
            metadata: prepared.metadata.clone(),
            message_type,
            sticker_id: prepared.sticker_id,
            reply_to_id: prepared.reply_to_id,
            reply_root_id: prepared.reply_root_id,
            created_at: now,
            client_generated_id: prepared.client_generated_id.clone(),
            sender_uid: prepared.sender_uid,
            chat_id: prepared.chat_id,
            updated_at: None,
            deleted_at: None,
            has_attachments: !prepared.attachments.is_empty(),
            has_thread: false,
            has_reactions: false,
            is_published: prepared.publish_immediately,
            transcode_status,
            forwarded_bundle_id: prepared.forwarded_bundle_id,
        };

        let inserted_msg: Option<Message> = diesel::insert_into(messages_schema::table)
            .values(&new_msg)
            .on_conflict(messages_schema::client_generated_id)
            .do_nothing()
            .returning(Message::as_returning())
            .get_result(conn)
            .optional()?;
        let Some(inserted_msg) = inserted_msg else {
            let existing = messages_schema::table
                .filter(messages_schema::client_generated_id.eq(&prepared.client_generated_id))
                .for_update()
                .select(Message::as_select())
                .first::<Message>(conn)
                .optional()?
                .ok_or(AppError::Conflict("Duplicate client generated id"))?;
            let existing_attachment_ids = load_message_attachment_ids(conn, existing.id)?;
            if let Err(conflict) = validate_idempotent_message_payload(
                &existing,
                &prepared,
                stored_message.as_deref(),
                &existing_attachment_ids,
            ) {
                return Err(if return_conflict_copy {
                    project_message_id_conflict(
                        conn,
                        (&self.media, &self.avatars),
                        existing,
                        prepared.sender_uid,
                        prepared.chat_id,
                        prepared.reply_root_id,
                    )
                    .await
                } else {
                    conflict
                });
            }
            let response = hydrate_messages(
                conn,
                vec![existing],
                &self.media,
                &self.avatars,
                prepared.sender_uid,
                prepared.forwarded_bundle_id.zip(prepared.forwarded_preview),
                HydrationMode::Conversation,
            )
            .await?
            .into_iter()
            .next()
            .ok_or(AppError::Internal("Failed to build message response"))?;
            return Ok(SendMessageOutcome::Duplicate(Box::new(response)));
        };

        let bundle_preview = prepared.forwarded_bundle_id.zip(prepared.forwarded_preview);
        let associated = match prepared.attachments {
            PreparedAttachments::Uploads(ids) => {
                associate_uploads(conn, id, prepared.sender_uid, &ids)?
            }
            PreparedAttachments::ForwardReferences(rows) => {
                insert_attachment_links(
                    conn,
                    id,
                    &rows.iter().map(|row| row.id).collect::<Vec<_>>(),
                )?;
                rows
            }
        };
        validate_message(
            &prepared.message_type,
            prepared.message.as_deref(),
            prepared.sticker_id,
            &associated,
        )?;

        if prepared.publish_immediately && prepared.reply_root_id.is_none() {
            use crate::db::schema::groups::dsl as g_dsl;
            diesel::update(groups::table.filter(g_dsl::id.eq(prepared.chat_id)))
                .set((
                    g_dsl::last_message_id.eq(Some(id)),
                    g_dsl::last_message_at.eq(Some(now)),
                ))
                .execute(conn)?;
        }

        let response = hydrate_messages(
            conn,
            vec![inserted_msg.clone()],
            &self.media,
            &self.avatars,
            prepared.sender_uid,
            bundle_preview,
            HydrationMode::Sent {
                message_id: id,
                attachments: associated,
                origin: prepared.forward_origin,
            },
        )
        .await?
        .into_iter()
        .next()
        .ok_or(AppError::Internal("Failed to build message response"))?;

        let (member_uids, side_effects) = if prepared.publish_immediately {
            let side_effects = build_message_side_effects(
                conn,
                &response,
                prepared.sender_uid,
                prepared.chat_id,
                !is_system_message,
                prepared.forwarded_from_message_id.is_none(),
            )?;
            let member_uids = side_effects.broadcast_uids.clone();
            (member_uids, side_effects)
        } else {
            (
                Vec::new(),
                PendingSideEffects {
                    ws_msg: std::sync::Arc::new(ServerWsMessage::Message(response.clone())),
                    broadcast_uids: Vec::new(),
                    push_job: None,
                    notifications: Vec::new(),
                },
            )
        };

        Ok(SendMessageOutcome::Created(Box::new(SendMessageResult {
            inserted_message: inserted_msg,
            response,
            member_uids,
            side_effects,
        })))
    }
}

/// Lock in a stable order before binding client-selected uploads to the new message.
pub(super) fn associate_uploads(
    conn: &mut PgConnection,
    message_id: i64,
    sender_uid: i32,
    ids: &[i64],
) -> Result<Vec<Attachment>, AppError> {
    use crate::db::schema::attachments::dsl as a;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut rows = attachments::table
        .filter(a::id.eq_any(ids))
        .filter(a::deleted_at.is_null())
        .filter(a::uploader_uid.eq(sender_uid))
        .order(a::id.asc())
        .for_update()
        .select(Attachment::as_select())
        .load::<Attachment>(conn)?;
    let linked_count = message_attachments::table
        .filter(message_attachments::attachment_id.eq_any(ids))
        .count()
        .get_result::<i64>(conn)?;
    if rows.len() != ids.len() || linked_count != 0 {
        return Err(AppError::BadRequest("Invalid attachment selection"));
    }
    insert_attachment_links(conn, message_id, ids)?;
    rows.sort_unstable_by_key(|row| ids.iter().position(|id| *id == row.id));
    Ok(rows)
}

pub(crate) fn insert_attachment_links(
    conn: &mut PgConnection,
    message_id: i64,
    ids: &[i64],
) -> Result<(), AppError> {
    let links = ids
        .iter()
        .enumerate()
        .map(|(position, &attachment_id)| {
            Ok(MessageAttachment {
                message_id,
                attachment_id,
                position: i16::try_from(position)
                    .map_err(|_| AppError::BadRequest("Too many attachments"))?,
            })
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    if !links.is_empty() {
        diesel::insert_into(message_attachments::table)
            .values(&links)
            .execute(conn)?;
    }
    Ok(())
}

pub(crate) const MESSAGE_ID_CONFLICT: &str =
    "clientGeneratedId already exists with different payload";

/// The caller selected `existing` by the requested client ID and authorized
/// the destination. Never extend that authorization to another conversation
/// or to an unpublished message. Forwarded bundles are immutable destination
/// snapshots; single-forward attribution also hydrates a live source reply.
pub(crate) async fn project_message_id_conflict(
    conn: &mut PgConnection,
    (media, avatars): (&MediaStore, &AvatarService),
    existing: Message,
    uid: i32,
    chat_id: i64,
    thread_id: Option<i64>,
) -> AppError {
    let conflict = AppError::Conflict(MESSAGE_ID_CONFLICT);
    if !has_conflict_scope(&existing, uid, chat_id, thread_id) {
        return conflict;
    }
    if let Some(origin_id) = existing
        .forwarded_from_message_id
        .filter(|_| existing.deleted_at.is_none())
    {
        let origin_chat = messages_schema::table
            .find(origin_id)
            .filter(messages_schema::is_published.eq(true))
            .select(messages_schema::chat_id)
            .first::<i64>(conn);
        if !origin_chat.is_ok_and(|origin_chat| {
            crate::features::messages::forwarding::bundles::check_source_membership(
                conn,
                origin_chat,
                uid,
            )
            .is_ok()
        }) {
            return conflict;
        }
    }
    attach_metadata(conn, vec![existing], media, avatars, uid)
        .await
        .ok()
        .and_then(|mut responses| responses.pop())
        .filter(|response| {
            response.is_deleted
                || response.message_type != MessageType::Forwarded
                || response.forwarded_preview.is_some()
        })
        .map_or(conflict, |response| {
            AppError::MessageIdConflict(Box::new(response))
        })
}

pub(super) fn has_conflict_scope(
    existing: &Message,
    uid: i32,
    chat_id: i64,
    thread_id: Option<i64>,
) -> bool {
    existing.is_published
        && existing.system_kind.is_none()
        && !matches!(existing.message_type, MessageType::System)
        && existing.sender_uid == uid
        && existing.chat_id == chat_id
        && existing.reply_root_id == thread_id
}

pub(super) fn load_message_attachment_ids(
    conn: &mut PgConnection,
    message_id: i64,
) -> QueryResult<Vec<i64>> {
    message_attachments::table
        .filter(message_attachments::message_id.eq(message_id))
        .select(message_attachments::attachment_id)
        .order(message_attachments::position.asc())
        .load::<i64>(conn)
}

pub(super) fn validate_idempotent_message_payload(
    existing: &Message,
    prepared: &PreparedMessageSend,
    stored_message: Option<&str>,
    existing_attachment_ids: &[i64],
) -> Result<(), AppError> {
    // Enrichment is mutable; the first accepted metadata wins and is not compared on replay.
    let attachment_ids_match = match &prepared.attachments {
        PreparedAttachments::Uploads(ids) => existing_attachment_ids == ids,
        PreparedAttachments::ForwardReferences(rows) => rows
            .iter()
            .map(|row| row.id)
            .eq(existing_attachment_ids.iter().copied()),
    };

    if existing.chat_id == prepared.chat_id
        && existing.sender_uid == prepared.sender_uid
        && existing.message.as_deref() == stored_message
        && existing.message_type == prepared.message_type
        && existing.system_kind == prepared.system_kind
        && existing.sticker_id == prepared.sticker_id
        && existing.reply_to_id == prepared.reply_to_id
        && existing.reply_root_id == prepared.reply_root_id
        && existing.forwarded_from_message_id == prepared.forwarded_from_message_id
        && existing.forwarded_bundle_id == prepared.forwarded_bundle_id
        && attachment_ids_match
    {
        return Ok(());
    }

    Err(AppError::Conflict(MESSAGE_ID_CONFLICT))
}
