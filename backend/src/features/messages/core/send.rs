//! Transactional writes, attachment binding and idempotent retry handling.

use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;

use super::{
    attach_metadata, build_message_side_effects,
    composition::{validate_message_shape, validate_reply_target},
    hydrate_messages, validate_message, AuthorizedMessageTarget, HydrationMode, PendingSideEffects,
};
use crate::{
    errors::AppError,
    features::{
        chats::speaking,
        identity::avatars::AvatarService,
        media::{attachments::load_message_attachment_links, storage::MediaStore},
        messages::{
            all_mentions,
            dto::{ForwardedFromInfo, ForwardedMessagesPreviewSnapshot, MessageResponse},
            forwarding, threads,
        },
    },
    metrics::Metrics,
    models::{
        Attachment, GroupKind, Message, MessageAttachment, MessageType, NewMessage,
        SystemMessageKind, TranscodeStatus,
    },
    schema::{attachments, groups, message_attachments, messages as messages_schema},
    services::events::ServerWsMessage,
    utils::{
        ids::{self, IdGen},
        transaction::AsyncTransaction,
    },
};

#[derive(Clone)]
pub enum PreparedAttachments {
    Uploads {
        ids: Vec<i64>,
        spoilered_ids: Vec<i64>,
    },
    ForwardReferences {
        rows: Vec<Attachment>,
        spoilered_ids: Vec<i64>,
    },
}

impl Default for PreparedAttachments {
    fn default() -> Self {
        Self::Uploads {
            ids: vec![],
            spoilered_ids: vec![],
        }
    }
}

impl PreparedAttachments {
    fn is_empty(&self) -> bool {
        match self {
            Self::Uploads { ids, .. } => ids.is_empty(),
            Self::ForwardReferences { rows, .. } => rows.is_empty(),
        }
    }

    #[cfg(test)]
    pub(in crate::features::messages) fn forward_references(&self) -> &[Attachment] {
        match self {
            Self::ForwardReferences { rows, .. } => rows,
            Self::Uploads { .. } => &[],
        }
    }
}

#[derive(Clone)]
pub enum PreparedForwardOrigin {
    Source {
        chat_id: i64,
        message_id: i64,
        sender_uid: i32,
    },
    Resolved(ForwardedFromInfo),
}

#[derive(Clone)]
pub struct PreparedMessageSend {
    pub system_kind: Option<crate::models::SystemMessageKind>,
    pub forwarded_from_message_id: Option<i64>,
    pub chat_id: i64,
    pub chat_kind: GroupKind,
    pub sender_uid: i32,
    pub message: Option<String>,
    pub metadata: Option<serde_json::Value>,
    pub message_type: MessageType,
    pub sticker_id: Option<i64>,
    pub reply_to_id: Option<i64>,
    pub reply_root_id: Option<i64>,
    pub client_generated_id: String,
    pub attachments: PreparedAttachments,
    pub publish_immediately: bool,
    pub forwarded_bundle_id: Option<i64>,
    pub forwarded_preview: Option<ForwardedMessagesPreviewSnapshot>,
    pub forward_origin: Option<PreparedForwardOrigin>,
}

pub struct GroupAnnouncement {
    pub chat_id: i64,
    pub chat_kind: GroupKind,
    pub sender_uid: i32,
    pub system_kind: SystemMessageKind,
    pub message: String,
}

impl GroupAnnouncement {
    pub fn prepare(self) -> PreparedMessageSend {
        PreparedMessageSend {
            system_kind: Some(self.system_kind),
            forwarded_from_message_id: None,
            metadata: None,
            chat_id: self.chat_id,
            chat_kind: self.chat_kind,
            sender_uid: self.sender_uid,
            message: Some(self.message),
            message_type: MessageType::System,
            sticker_id: None,
            reply_to_id: None,
            reply_root_id: None,
            client_generated_id: uuid::Uuid::new_v4().to_string(),
            attachments: Default::default(),
            publish_immediately: true,
            forwarded_bundle_id: None,
            forwarded_preview: None,
            forward_origin: None,
        }
    }

    /// The caller already holds the chat lock and must publish only after commit.
    pub async fn write_locked(
        self,
        conn: &mut PgConnection,
        deps: SendPreparedMessageDeps<'_>,
    ) -> Result<PendingSideEffects, AppError> {
        match send_prepared_message_inner(conn, deps, self.prepare(), None).await? {
            SendMessageOutcome::Created(sent) => Ok(sent.side_effects),
            SendMessageOutcome::Duplicate(_) => {
                Err(AppError::Conflict("Duplicate announcement ID"))
            }
        }
    }
}

pub struct SendMessageResult {
    pub inserted_message: Message,
    pub response: MessageResponse,
    pub side_effects: PendingSideEffects,
}

pub enum SendMessageOutcome {
    Created(Box<SendMessageResult>),
    Duplicate(Box<MessageResponse>),
}

pub struct SendPreparedMessageDeps<'a> {
    pub id_gen: &'a Arc<IdGen>,
    pub media: &'a MediaStore,
    pub avatars: &'a Arc<AvatarService>,
    pub metrics: &'a Arc<Metrics>,
}

/// Send an already-prepared invite or system announcement. Announcements acquire their own append lock.
pub async fn send_prepared_message(
    conn: &mut PgConnection,
    deps: SendPreparedMessageDeps<'_>,
    prepared: PreparedMessageSend,
) -> Result<SendMessageOutcome, AppError> {
    if prepared.message_type != MessageType::System {
        // Invites already hold the shared lock from send authorization.
        return send_prepared_message_inner(conn, deps, prepared, None).await;
    }

    // Announcements run after the action they describe commits. They bypass
    // send authorization, but still participate in append ordering.
    let mut transaction = AsyncTransaction::begin(conn)?;
    let conn = transaction.connection();
    speaking::lock_chat(conn, prepared.chat_id, false)?;
    let result = send_prepared_message_inner(conn, deps, prepared, None).await;
    transaction.finish(result)
}

/// Use the authorization from this write transaction. Forwards keep their source's mention metadata.
pub(in crate::features::messages) async fn send_client_message(
    conn: &mut PgConnection,
    deps: SendPreparedMessageDeps<'_>,
    target: &AuthorizedMessageTarget,
    mut prepared: PreparedMessageSend,
) -> Result<SendMessageOutcome, AppError> {
    if all_mentions::allowed(
        target.kind,
        &target.sender_role,
        target.thread_root.is_some(),
    ) && prepared.forwarded_from_message_id.is_none()
        && prepared.forwarded_bundle_id.is_none()
        && prepared
            .message
            .as_deref()
            .is_some_and(all_mentions::contains)
    {
        all_mentions::mark_active(&mut prepared.metadata, None);
    }
    send_prepared_message_inner(conn, deps, prepared, Some(target)).await
}

async fn send_prepared_message_inner(
    conn: &mut PgConnection,
    deps: SendPreparedMessageDeps<'_>,
    prepared: PreparedMessageSend,
    authorized: Option<&AuthorizedMessageTarget>,
) -> Result<SendMessageOutcome, AppError> {
    let chat_id = prepared.chat_id;
    let chat_kind = prepared.chat_kind;
    let outcome = write_prepared_message_inner(
        conn,
        deps.id_gen,
        deps.media,
        deps.avatars,
        prepared,
        authorized.and_then(|target| target.thread_root.as_ref()),
        authorized.is_some(),
    )
    .await?;
    if matches!(outcome, SendMessageOutcome::Created(_)) {
        deps.metrics.chat.record_message(chat_id, chat_kind);
    }
    Ok(outcome)
}

/// The forwarding panel records metrics after its multi-message transaction commits.
pub(in crate::features::messages) async fn write_prepared_message(
    conn: &mut PgConnection,
    id_gen: &IdGen,
    media: &MediaStore,
    avatars: &AvatarService,
    prepared: PreparedMessageSend,
    locked_root: Option<&Message>,
) -> Result<SendMessageOutcome, AppError> {
    write_prepared_message_inner(conn, id_gen, media, avatars, prepared, locked_root, false).await
}

/// Insert once per client ID. Only a new send binds uploads and stages publication; retries hydrate the stored row.
async fn write_prepared_message_inner(
    conn: &mut PgConnection,
    id_gen: &IdGen,
    media: &MediaStore,
    avatars: &AvatarService,
    prepared: PreparedMessageSend,
    locked_root: Option<&Message>,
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

    let id = ids::next_message_id(id_gen).await.map_err(|e| {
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
        let existing_links = load_message_attachment_links(conn, existing.id)?;
        if let Err(conflict) = validate_idempotent_message_payload(
            &existing,
            &prepared,
            stored_message.as_deref(),
            &existing_links,
        ) {
            return Err(if return_conflict_copy {
                project_message_id_conflict(
                    conn,
                    (media, avatars),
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
            media,
            avatars,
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
    let (associated, spoilered_ids) = match prepared.attachments {
        PreparedAttachments::Uploads { ids, spoilered_ids } => (
            associate_uploads(conn, id, prepared.sender_uid, &ids, &spoilered_ids)?,
            spoilered_ids,
        ),
        PreparedAttachments::ForwardReferences {
            rows,
            spoilered_ids,
        } => {
            insert_attachment_links(
                conn,
                id,
                &rows.iter().map(|row| row.id).collect::<Vec<_>>(),
                &spoilered_ids,
            )?;
            (rows, spoilered_ids)
        }
    };
    validate_message(
        &prepared.message_type,
        prepared.message.as_deref(),
        prepared.sticker_id,
        &associated,
    )?;

    let mut published = vec![inserted_msg.clone()];
    if prepared.publish_immediately && !is_system_message {
        if let Some(root) = prepared.reply_root_id {
            // Authorization locked this row in the same transaction, before insertion.
            let locked = locked_root
                .filter(|row| row.id == root && row.chat_id == prepared.chat_id)
                .ok_or(AppError::Internal("Missing authorized thread root"))?;
            let root = threads::activity::LockedRoot::from_message(locked, prepared.chat_kind);
            published.extend(threads::publish_reply(conn, &inserted_msg, root, id_gen).await?);
        }
    }
    if prepared.publish_immediately && prepared.reply_root_id.is_none() && !is_system_message {
        use crate::schema::groups::dsl as g_dsl;
        diesel::update(groups::table.filter(g_dsl::id.eq(prepared.chat_id)))
            .set((
                g_dsl::last_message_id.eq(Some(id)),
                g_dsl::last_message_at.eq(Some(now)),
            ))
            .execute(conn)?;
    }

    let mut responses = hydrate_messages(
        conn,
        published,
        media,
        avatars,
        prepared.sender_uid,
        bundle_preview,
        HydrationMode::Sent {
            message_id: id,
            attachments: associated
                .into_iter()
                .map(|row| {
                    let spoilered = spoilered_ids.contains(&row.id);
                    (row, spoilered)
                })
                .collect(),
            origin: prepared.forward_origin,
        },
    )
    .await?
    .into_iter();
    let response = responses
        .next()
        .ok_or(AppError::Internal("Failed to build message response"))?;
    let side_effects = if prepared.publish_immediately {
        let mut side_effects = build_message_side_effects(
            conn,
            &response,
            prepared.sender_uid,
            prepared.chat_id,
            !is_system_message,
            prepared.forwarded_from_message_id.is_none(),
        )?;
        side_effects.thread_notice = responses
            .next()
            .map(|msg| Arc::new(ServerWsMessage::Message(msg)));
        side_effects
    } else {
        PendingSideEffects {
            thread_notice: None,
            ws_msg: std::sync::Arc::new(ServerWsMessage::Message(response.clone())),
            broadcast_uids: Vec::new(),
            push_job: None,
            notifications: Vec::new(),
        }
    };

    Ok(SendMessageOutcome::Created(Box::new(SendMessageResult {
        inserted_message: inserted_msg,
        response,
        side_effects,
    })))
}

/// Lock in a stable order before binding client-selected uploads to the new message.
fn associate_uploads(
    conn: &mut PgConnection,
    message_id: i64,
    sender_uid: i32,
    ids: &[i64],
    spoilered_ids: &[i64],
) -> Result<Vec<Attachment>, AppError> {
    use crate::schema::attachments::dsl as a;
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
    insert_attachment_links(conn, message_id, ids, spoilered_ids)?;
    rows.sort_unstable_by_key(|row| ids.iter().position(|id| *id == row.id));
    Ok(rows)
}

pub(in crate::features::messages) fn insert_attachment_links(
    conn: &mut PgConnection,
    message_id: i64,
    ids: &[i64],
    spoilered_ids: &[i64],
) -> Result<(), AppError> {
    let links = ids
        .iter()
        .enumerate()
        .map(|(position, &attachment_id)| {
            Ok(MessageAttachment {
                message_id,
                attachment_id,
                spoilered: spoilered_ids.contains(&attachment_id),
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

pub(in crate::features::messages) const MESSAGE_ID_CONFLICT: &str =
    "clientGeneratedId already exists with different payload";

/// The caller selected `existing` by the requested client ID and authorized
/// the destination. Never extend that authorization to another conversation
/// or to an unpublished message. Forwarded bundles are immutable destination
/// snapshots; single-forward attribution also hydrates a live source reply.
pub(in crate::features::messages) async fn project_message_id_conflict(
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
            forwarding::check_source_membership(conn, origin_chat, uid).is_ok()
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

fn has_conflict_scope(existing: &Message, uid: i32, chat_id: i64, thread_id: Option<i64>) -> bool {
    existing.is_published
        && existing.system_kind.is_none()
        && !matches!(existing.message_type, MessageType::System)
        && existing.sender_uid == uid
        && existing.chat_id == chat_id
        && existing.reply_root_id == thread_id
}

fn validate_idempotent_message_payload(
    existing: &Message,
    prepared: &PreparedMessageSend,
    stored_message: Option<&str>,
    existing_links: &[(i64, bool)],
) -> Result<(), AppError> {
    // Enrichment is mutable; the first accepted metadata wins and is not compared on replay.
    let attachments_match = match &prepared.attachments {
        PreparedAttachments::Uploads { ids, spoilered_ids } => ids
            .iter()
            .map(|&id| (id, spoilered_ids.contains(&id)))
            .eq(existing_links.iter().copied()),
        PreparedAttachments::ForwardReferences {
            rows,
            spoilered_ids,
        } => rows
            .iter()
            .map(|row| (row.id, spoilered_ids.contains(&row.id)))
            .eq(existing_links.iter().copied()),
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
        && attachments_match
    {
        return Ok(());
    }

    Err(AppError::Conflict(MESSAGE_ID_CONFLICT))
}

#[cfg(test)]
mod tests;
