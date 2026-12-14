//! Send a forward from its current sources in one database transaction.
use super::{operations::record_forward_send, Messages};
use crate::metrics::Metrics;
use diesel::prelude::*;
use std::sync::Arc;
use uuid::Uuid;

use crate::{
    errors::AppError,
    features::{
        chats::members::check_membership,
        messages::{
            core::{
                write_prepared_message, MessageSendAuthorizationError, MessageSendMembership,
                SendMessageOutcome, SendMessageResult, SenderReadPolicy, SenderReadPublication,
            },
            dto::forward::{ForwardTarget, MessagesSendForwardParams, SendForwardResponse},
            forwarding::{
                acquire_forward_retry_lock, canonical_forward_message_ids, capture_forward_message,
                check_source_membership, load_locked_forward_sources, MAX_FORWARD_MESSAGES,
            },
            single_forwarding::{capture_single_forward, SingleForwardDeps},
        },
    },
    models::{ForwardPlaceholder, GroupKind, Message, MessageType},
    schema::{forwarded_bundles, messages},
    utils::transaction::AsyncTransaction,
};

#[derive(Queryable)]
struct SentForward {
    message_id: i64,
    chat_id: i64,
    thread_id: Option<i64>,
    sender_uid: i32,
}

impl SentForward {
    fn matches_target(&self, uid: i32, target: &ForwardTarget) -> bool {
        self.sender_uid == uid
            && self.chat_id == target.chat_id
            && self.thread_id == target.thread_id
    }
}

/// A recalled message still confirms that the original send committed.
fn find_sent_forward(
    conn: &mut PgConnection,
    operation_id: &str,
) -> QueryResult<Option<SentForward>> {
    messages::table
        .filter(messages::client_generated_id.eq(operation_id))
        .select((
            messages::id,
            messages::chat_id,
            messages::reply_root_id,
            messages::sender_uid,
        ))
        .first(conn)
        .optional()
}

/// Include the root and published replies in source order, enforcing the bundle limit.
pub fn load_topic_sources(
    conn: &mut PgConnection,
    uid: i32,
    chat_id: i64,
    root: i64,
) -> Result<Vec<Message>, AppError> {
    check_membership(conn, chat_id, uid)?;
    let sources = messages::table
        .filter(messages::chat_id.eq(chat_id))
        .filter(
            messages::reply_root_id
                .eq(root)
                .or(messages::id.eq(root).and(messages::reply_root_id.is_null())),
        )
        .filter(messages::is_published.eq(true))
        .filter(messages::deleted_at.is_null())
        .filter(messages::message_type.ne(MessageType::System))
        .order(messages::id.asc())
        .limit(MAX_FORWARD_MESSAGES as i64 + 1)
        .select(Message::as_select())
        .load(conn)?;
    if sources.len() > MAX_FORWARD_MESSAGES {
        return Err(AppError::PayloadTooLarge("Too many messages to forward"));
    }
    if sources.is_empty() {
        return Err(AppError::Gone("Forward sources unavailable"));
    }
    Ok(sources)
}

struct CommittedForward {
    sent: Box<SendMessageResult>,
    chat_kind: GroupKind,
    read: Option<SenderReadPublication>,
    subscription_changes: Vec<i32>,
}

impl Messages {
    /// Check idempotency under the destination lock, then snapshot and publish the chosen sources.
    pub async fn send_forward(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        params: MessagesSendForwardParams,
        metrics: &Arc<Metrics>,
    ) -> Result<SendForwardResponse, AppError> {
        let target = &params.target;
        Uuid::parse_str(&target.client_generated_id)
            .map_err(|_| AppError::BadRequest("Invalid forward operation ID"))?;
        let ids = canonical_forward_message_ids(params.message_ids)?;
        let mut transaction = AsyncTransaction::begin(conn)?;
        let tx_conn = transaction.connection();
        let result = async {
            // Legacy forward paths acquire these same locks in this order. The
            // replay check still precedes all authorization and source reads.
            SenderReadPolicy::IfCaughtUp.lock_chat(tx_conn, target.chat_id)?;
            acquire_forward_retry_lock(tx_conn, &target.client_generated_id)?;
            if let Some(sent) = find_sent_forward(tx_conn, &target.client_generated_id)? {
                if !sent.matches_target(uid, target) {
                    return Err(AppError::Conflict("Forward operation already used"));
                }
                return Ok((
                    SendForwardResponse {
                        message: None,
                        message_id: sent.message_id,
                    },
                    None,
                ));
            }

            let target_membership = if params.source_chat_id == target.chat_id {
                Some(
                    MessageSendMembership::load(tx_conn, target.chat_id, uid)?
                        .ok_or(AppError::Gone("Forward source chat unavailable"))?,
                )
            } else {
                check_source_membership(tx_conn, params.source_chat_id, uid).map_err(
                    |e| match e {
                        AppError::Forbidden(_) => AppError::Gone("Forward source chat unavailable"),
                        other => other,
                    },
                )?;
                None
            };
            let sources = load_locked_forward_sources(tx_conn, uid, params.source_chat_id, &ids)?;
            if sources.selected.len() != ids.len() {
                return Err(AppError::Gone("Forward sources unavailable"));
            }
            let membership = match target_membership {
                Some(member) => member,
                None => MessageSendMembership::load(tx_conn, target.chat_id, uid)?
                    .ok_or(MessageSendAuthorizationError::NotChatMember)?,
            };
            let destination = membership.authorize(
                tx_conn,
                target.chat_id,
                target.thread_id,
                uid,
                &self.restricted_user_group_ids,
            )?;
            let permits = |id, reason| params.confirmed_placeholders.get(&id) == Some(&reason);
            let prepared = if let [source] = sources.selected.as_slice() {
                capture_single_forward(
                    tx_conn,
                    SingleForwardDeps {
                        media: &self.media,
                        avatars: &self.avatars,
                    },
                    uid,
                    target,
                    destination.kind,
                    source,
                    permits(source.id, ForwardPlaceholder::PendingAudio),
                )
                .await?
            } else {
                let (prepared, bundle) = capture_forward_message(
                    tx_conn,
                    &self.id_gen,
                    target,
                    destination.kind,
                    uid,
                    sources,
                    permits,
                )
                .await?;
                diesel::insert_into(forwarded_bundles::table)
                    .values(&bundle)
                    .execute(tx_conn)?;
                prepared
            };
            let SendMessageOutcome::Created(sent) =
                write_prepared_message(tx_conn, &self.id_gen, &self.media, &self.avatars, prepared)
                    .await?
            else {
                return Err(AppError::Conflict("Forward operation already sent"));
            };
            let response = SendForwardResponse {
                message: Some(sent.response.clone()),
                message_id: sent.response.id,
            };
            let (read, subscription_changes) =
                record_forward_send(tx_conn, &sent, destination.thread_root.as_ref())?;
            Ok((
                response,
                Some(CommittedForward {
                    sent,
                    chat_kind: destination.kind,
                    read,
                    subscription_changes,
                }),
            ))
        }
        .await;
        let (response, committed) = transaction.finish(result)?;
        if let Some(committed) = committed {
            self.notify_forward(conn, uid, target, metrics, committed)
                .await;
        }
        Ok(response)
    }

    /// A publication failure cannot undo the committed forward or turn a retry into a new send.
    async fn notify_forward(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        params: &ForwardTarget,
        metrics: &Arc<Metrics>,
        committed: CommittedForward,
    ) {
        let CommittedForward {
            sent,
            chat_kind,
            read,
            subscription_changes,
        } = committed;
        metrics.chat.record_message(params.chat_id, chat_kind);
        sent.side_effects
            .fire(&self.ws_registry, &self.push_service);
        if let Some(search) = &self.message_search {
            search.index_messages(vec![sent.response.id]);
        }
        if let Some(read) = read {
            if let Err(error) = read.publish(conn, &self.ws_registry, uid) {
                tracing::warn!(
                    ?error,
                    chat_id = params.chat_id,
                    thread_id = params.thread_id,
                    uid,
                    "Failed to publish sender read state after forward"
                );
            }
        }
        if let Some(thread_id) = params.thread_id {
            for changed_uid in subscription_changes {
                if let Err(error) = super::threads::broadcast_thread_membership_changed_to_user(
                    conn,
                    &self.ws_registry,
                    changed_uid,
                    params.chat_id,
                    thread_id,
                ) {
                    tracing::warn!(
                        ?error,
                        thread_id,
                        changed_uid,
                        "Failed to broadcast thread membership after forward"
                    );
                }
            }
            if !sent.member_uids.is_empty() {
                self.broadcast_thread_send_updates(
                    conn,
                    params.chat_id,
                    thread_id,
                    &sent.member_uids,
                    uid,
                )
                .await;
            }
        }
    }
}

#[cfg(test)]
mod tests;
