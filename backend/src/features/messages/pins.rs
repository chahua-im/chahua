use crate::features::authorization::{ChatAdmin, ChatMember};
use crate::features::messages::MessagesApi;
use std::sync::Arc;

use chrono::Utc;
use diesel::pg::Pg;
use diesel::prelude::*;
use diesel::sql_types::{Bool, Nullable};
use uuid::Uuid;

use crate::errors::AppError;
use crate::features::messages::core::{
    attach_metadata, PreparedMessageSend, SendMessageOutcome, SendPreparedMessageDeps,
};
use crate::metrics::Metrics;
use crate::models::{
    GroupKind, Message, MessageType, NewPinnedMessage, PinnedMessage, SystemMessageKind,
};
use crate::schema::{group_membership, messages, pinned_messages};
use crate::utils::ids;
use crate::{
    features::messages::dto::{
        pins::{ListPinsResponse, PinResponse, PinUpdatePayload, ReorderPinsBody},
        MessageResponse,
    },
    services::events::ServerWsMessage,
};

#[path = "pins/api.rs"]
mod api;

const MAX_PINS_PER_SCOPE: i64 = 50;

/// Which pin list a request addresses. Chat-level pins and the pins of each
/// thread are independent lists sharing the `pinned_messages` table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PinScope {
    Chat,
    Thread { thread_root_id: i64 },
}

impl PinScope {
    fn thread_root_id(self) -> Option<i64> {
        match self {
            PinScope::Chat => None,
            PinScope::Thread { thread_root_id } => Some(thread_root_id),
        }
    }
}

type ScopeFilter = Box<dyn BoxableExpression<pinned_messages::table, Pg, SqlType = Nullable<Bool>>>;

/// Restrict a `pinned_messages` query to a single pin list. Chat pins are the
/// rows with a NULL `thread_root_id`.
fn scope_filter(scope: PinScope) -> ScopeFilter {
    match scope.thread_root_id() {
        None => Box::new(pinned_messages::thread_root_id.is_null().nullable()),
        Some(thread_root_id) => Box::new(pinned_messages::thread_root_id.eq(thread_root_id)),
    }
}

/// Threads are root-based: replies carry `reply_root_id == thread_root_id`, and
/// the root message itself has no `reply_root_id`.
fn message_belongs_to_thread(
    message_id: i64,
    reply_root_id: Option<i64>,
    thread_root_id: i64,
) -> bool {
    message_id == thread_root_id || reply_root_id == Some(thread_root_id)
}

/// Who may pin/unpin: DM participants may manage shared pins themselves;
/// group chats stay admin-only. DM members are all `Member` (no admin exists),
/// so this replaces the previous unconditional admin requirement.
enum PinPermission<'a> {
    Member(ChatMember<'a>),
    Admin(ChatAdmin<'a>),
}

impl PinPermission<'_> {
    fn member(&self) -> &ChatMember<'_> {
        match self {
            Self::Member(member) => member,
            Self::Admin(admin) => admin.member(),
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum PinAction {
    Pinned,
    Unpinned,
}

struct PinSystemMessage {
    uid: i32,
    chat_id: i64,
    chat_kind: GroupKind,
    scope: PinScope,
    action: PinAction,
    message_id: i64,
}

fn visible_targets(ids: &[i64]) -> messages::BoxedQuery<'_, Pg> {
    messages::table
        .filter(messages::id.eq_any(ids))
        .filter(messages::message_type.ne(MessageType::System))
        .filter(
            messages::deleted_at
                .is_null()
                .or(messages::has_thread.eq(true)),
        )
        .filter(messages::is_published.eq(true))
        .into_boxed()
}

fn validate_pin_ids(current: impl Iterator<Item = i64>, requested: &[i64]) -> Result<(), AppError> {
    let mut remaining: std::collections::HashSet<_> = current.collect();
    if requested.len() != remaining.len() || !requested.iter().all(|id| remaining.remove(id)) {
        return Err(AppError::Conflict("Pin list changed"));
    }
    Ok(())
}

fn save_order(
    conn: &mut PgConnection,
    chat_id: i64,
    scope: PinScope,
    body: &ReorderPinsBody,
) -> Result<(), AppError> {
    use diesel::sql_types::{Array, BigInt};
    use pinned_messages as p;

    if !(2..=MAX_PINS_PER_SCOPE as usize).contains(&body.pin_ids.len()) {
        return Err(AppError::BadRequest("Invalid pin count"));
    }
    // Serialize edits and fence concurrent inserts (which take a foreign-key
    // lock on the chat). Lock existing pins against concurrent unpin.
    crate::schema::groups::table
        .find(chat_id)
        .select(crate::schema::groups::id)
        .for_update()
        .first::<i64>(conn)?;
    let pins = p::table
        .filter(p::chat_id.eq(chat_id))
        .filter(scope_filter(scope))
        .filter(p::expires_at.is_null().or(p::expires_at.gt(Utc::now())))
        .select((p::id, p::message_id))
        .for_update()
        .load::<(i64, i64)>(conn)?;
    let message_ids: Vec<_> = pins.iter().map(|p| p.1).collect();
    let visible = visible_targets(&message_ids)
        .select(messages::id)
        .load::<i64>(conn)?;
    let current = pins
        .into_iter()
        .filter_map(|(id, message_id)| visible.contains(&message_id).then_some(id));
    validate_pin_ids(current, &body.pin_ids)?;
    let position = diesel::dsl::array_position::<Array<BigInt>, BigInt, _, _>(&body.pin_ids, p::id);
    diesel::update(p::table.filter(p::id.eq_any(&body.pin_ids)))
        .set(p::sort_order.eq(position.assume_not_null()))
        .execute(conn)?;
    Ok(())
}

impl MessagesApi {
    async fn list_pins_in_scope(
        &self,
        member: &ChatMember<'_>,
        scope: PinScope,
        conn: &mut PgConnection,
    ) -> Result<ListPinsResponse, AppError> {
        let uid = member.uid();
        let chat_id = member.chat_id();

        let now = Utc::now();
        let pins: Vec<PinnedMessage> = pinned_messages::table
            .filter(pinned_messages::chat_id.eq(chat_id))
            .filter(scope_filter(scope))
            .filter(
                pinned_messages::expires_at
                    .is_null()
                    .or(pinned_messages::expires_at.gt(now)),
            )
            .order((
                pinned_messages::sort_order.asc(),
                pinned_messages::pinned_at.desc(),
                pinned_messages::id.desc(),
            ))
            .load(conn)?;

        if pins.is_empty() {
            return Ok(ListPinsResponse { pins: vec![] });
        }

        let message_ids: Vec<i64> = pins.iter().map(|p| p.message_id).collect();
        let msgs: Vec<Message> = visible_targets(&message_ids).load(conn)?;

        let enriched = attach_metadata(conn, msgs, &self.media, &self.avatars, uid).await?;

        let mut msg_map: std::collections::HashMap<i64, MessageResponse> =
            enriched.into_iter().map(|m| (m.id, m)).collect();

        let pin_responses: Vec<PinResponse> = pins
            .into_iter()
            .filter_map(|p| {
                msg_map.remove(&p.message_id).map(|msg| PinResponse {
                    id: p.id,
                    chat_id: p.chat_id,
                    thread_root_id: p.thread_root_id,
                    message: msg,
                    pinned_by: p.pinned_by,
                    pinned_at: p.pinned_at,
                    sort_order: (p.sort_order != 0).then_some(p.sort_order),
                    expires_at: p.expires_at,
                })
            })
            .collect();

        Ok(ListPinsResponse {
            pins: pin_responses,
        })
    }

    async fn create_pin_in_scope(
        &self,
        permission: &PinPermission<'_>,
        chat_kind: GroupKind,
        scope: PinScope,
        message_id: i64,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<PinResponse, AppError> {
        let member = permission.member();
        let uid = member.uid();
        let chat_id = member.chat_id();

        // Verify message exists in this chat and is not deleted
        let msg: Message = messages::table
            .filter(
                messages::id
                    .eq(message_id)
                    .and(messages::chat_id.eq(chat_id))
                    .and(messages::deleted_at.is_null())
                    .and(messages::is_published.eq(true)),
            )
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Message not found"))?;

        if msg.message_type == MessageType::System {
            return Err(AppError::BadRequest("Cannot pin system messages"));
        }
        if let PinScope::Thread { thread_root_id } = scope {
            messages::table
                .filter(messages::id.eq(thread_root_id))
                .filter(messages::chat_id.eq(chat_id))
                .filter(messages::deleted_at.is_null())
                .select(messages::id)
                .first::<i64>(conn)
                .optional()?
                .ok_or(AppError::NotFound("Thread not found"))?;

            if !message_belongs_to_thread(msg.id, msg.reply_root_id, thread_root_id) {
                return Err(AppError::BadRequest("Message is not part of this thread"));
            }
        }

        // Check pin count for this scope
        let now = Utc::now();
        let pin_count: i64 = pinned_messages::table
            .filter(pinned_messages::chat_id.eq(chat_id))
            .filter(scope_filter(scope))
            .filter(
                pinned_messages::expires_at
                    .is_null()
                    .or(pinned_messages::expires_at.gt(now)),
            )
            .count()
            .get_result(conn)?;

        if pin_count >= MAX_PINS_PER_SCOPE {
            return Err(AppError::Conflict("Maximum number of pins reached"));
        }

        let pin_id = ids::next_message_id(self.id_gen.as_ref())
            .await
            .map_err(|e| {
                tracing::error!("ferroid pin id: {:?}", e);
                AppError::Internal("ID generation failed")
            })?;

        let new_pin = NewPinnedMessage {
            id: pin_id,
            chat_id,
            message_id,
            pinned_by: uid,
            pinned_at: now,
            expires_at: None,
            thread_root_id: scope.thread_root_id(),
        };

        let pin: PinnedMessage = diesel::insert_into(pinned_messages::table)
            .values(&new_pin)
            .returning(PinnedMessage::as_returning())
            .get_result(conn)
            .map_err(|e| {
                if e.to_string().contains("unique") || e.to_string().contains("duplicate") {
                    return AppError::Conflict("Message is already pinned");
                }
                tracing::error!("insert pin: {:?}", e);
                AppError::Internal("Database error")
            })?;

        let enriched = attach_metadata(conn, vec![msg], &self.media, &self.avatars, uid).await?;
        let msg_response = enriched
            .into_iter()
            .next()
            .ok_or(AppError::Internal("Failed to build message response"))?;

        let pin_response = PinResponse {
            id: pin.id,
            chat_id: pin.chat_id,
            thread_root_id: pin.thread_root_id,
            message: msg_response,
            pinned_by: pin.pinned_by,
            pinned_at: pin.pinned_at,
            sort_order: None,
            expires_at: pin.expires_at,
        };

        self.send_pin_system_message(
            PinSystemMessage {
                uid,
                chat_id,
                chat_kind,
                scope,
                action: PinAction::Pinned,
                message_id,
            },
            conn,
            metrics,
        )
        .await;

        // Broadcast pin event to all chat members
        let member_uids: Vec<i32> = group_membership::table
            .filter(group_membership::chat_id.eq(chat_id))
            .select(group_membership::uid)
            .load(conn)?;

        let event = match scope {
            PinScope::Chat => ServerWsMessage::PinAdded(PinUpdatePayload {
                chat_id,
                pin_id: pin_response.id,
                message_id: pin_response.message.id,
                thread_root_id: None,
                pin: Some(pin_response.clone()),
            }),
            PinScope::Thread { thread_root_id } => {
                ServerWsMessage::ThreadPinAdded(PinUpdatePayload {
                    chat_id,
                    pin_id: pin_response.id,
                    message_id: pin_response.message.id,
                    thread_root_id: Some(thread_root_id),
                    pin: Some(pin_response.clone()),
                })
            }
        };
        let ws_msg = Arc::new(event);
        self.ws_registry.broadcast_to_uids(&member_uids, ws_msg);

        Ok(pin_response)
    }

    async fn delete_pin_in_scope(
        &self,
        permission: &PinPermission<'_>,
        chat_kind: GroupKind,
        scope: PinScope,
        pin_id: i64,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<(), AppError> {
        let member = permission.member();
        let uid = member.uid();
        let chat_id = member.chat_id();

        let pin: PinnedMessage = pinned_messages::table
            .filter(
                pinned_messages::id
                    .eq(pin_id)
                    .and(pinned_messages::chat_id.eq(chat_id)),
            )
            .filter(scope_filter(scope))
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Pin not found"))?;

        diesel::delete(pinned_messages::table.filter(pinned_messages::id.eq(pin_id)))
            .execute(conn)?;

        self.send_pin_system_message(
            PinSystemMessage {
                uid,
                chat_id,
                chat_kind,
                scope,
                action: PinAction::Unpinned,
                message_id: pin.message_id,
            },
            conn,
            metrics,
        )
        .await;

        // Broadcast pin removal
        let member_uids: Vec<i32> = group_membership::table
            .filter(group_membership::chat_id.eq(chat_id))
            .select(group_membership::uid)
            .load(conn)?;

        let event = match scope {
            PinScope::Chat => ServerWsMessage::PinRemoved(PinUpdatePayload {
                chat_id,
                pin_id: pin.id,
                message_id: pin.message_id,
                thread_root_id: None,
                pin: None,
            }),
            PinScope::Thread { thread_root_id } => {
                ServerWsMessage::ThreadPinRemoved(PinUpdatePayload {
                    chat_id,
                    pin_id: pin.id,
                    message_id: pin.message_id,
                    thread_root_id: Some(thread_root_id),
                    pin: None,
                })
            }
        };
        let ws_msg = Arc::new(event);
        self.ws_registry.broadcast_to_uids(&member_uids, ws_msg);

        Ok(())
    }

    /// Best-effort system message announcing the pin change. Thread pins announce
    /// inside the thread so the change is visible in the thread transcript.
    async fn send_pin_system_message(
        &self,
        event: PinSystemMessage,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) {
        let PinSystemMessage {
            uid,
            chat_id,
            chat_kind,
            scope,
            action,
            message_id,
        } = event;
        let (system_kind, text) = match (scope, action) {
            (PinScope::Chat, PinAction::Pinned) => {
                (SystemMessageKind::MessagePinned, "pinned a message")
            }
            (PinScope::Chat, PinAction::Unpinned) => {
                (SystemMessageKind::MessageUnpinned, "unpinned a message")
            }
            (PinScope::Thread { .. }, PinAction::Pinned) => (
                SystemMessageKind::ThreadMessagePinned,
                "pinned a message in this thread",
            ),
            (PinScope::Thread { .. }, PinAction::Unpinned) => (
                SystemMessageKind::ThreadMessageUnpinned,
                "unpinned a message in this thread",
            ),
        };
        let thread_root_id = scope.thread_root_id();

        if let Ok(SendMessageOutcome::Created(send_result)) =
            crate::features::messages::core::send_prepared_message(
                conn,
                SendPreparedMessageDeps {
                    id_gen: &self.id_gen,
                    media: &self.media,
                    avatars: &self.avatars,
                    metrics,
                },
                PreparedMessageSend {
                    system_kind: Some(system_kind),
                    forwarded_from_message_id: None,
                    metadata: None,
                    chat_id,
                    chat_kind,
                    sender_uid: uid,
                    message: Some(crate::features::messages::system_messages::with_message(
                        text, message_id,
                    )),
                    message_type: MessageType::System,
                    sticker_id: None,
                    reply_to_id: thread_root_id,
                    reply_root_id: thread_root_id,
                    client_generated_id: Uuid::new_v4().to_string(),
                    attachments: Default::default(),
                    publish_immediately: true,
                    forwarded_bundle_id: None,
                    forwarded_preview: None,
                    forward_origin: None,
                },
            )
            .await
        {
            let send_result = *send_result;
            send_result
                .side_effects
                .fire(&self.ws_registry, &self.push_service);
        }
    }
}

#[cfg(test)]
mod tests;
