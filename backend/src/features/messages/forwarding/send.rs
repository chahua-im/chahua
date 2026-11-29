//! Send a forward from its current sources in one database transaction.
use diesel::prelude::*;
use uuid::Uuid;

use crate::db::schema::{forwarded_bundles, messages};
use crate::db::transaction::AsyncTransaction;
use crate::dto::rpc::messages::{ForwardTarget, MessagesSendForwardParams, SendForwardResponse};
use crate::errors::AppError;
use crate::features::groups::members::check_membership;
use crate::features::messages::forwarding::bundles::{
    acquire_forward_retry_lock, canonical_forward_message_ids, capture_forward_message,
    check_source_membership, load_locked_forward_sources, MAX_FORWARD_MESSAGES,
};
use crate::features::messages::{
    MessageSendAuthorizationError, MessageSendMembership, MessagesService, SendMessageOutcome,
    SendMessageResult,
};
use crate::models::{ForwardPlaceholder, GroupKind, Message, MessageType};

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

pub(crate) fn load_topic_sources(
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
    subscription_changes: Vec<i32>,
}

impl MessagesService {
    pub async fn send_forward(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        params: MessagesSendForwardParams,
    ) -> Result<SendForwardResponse, AppError> {
        let target = &params.target;
        Uuid::parse_str(&target.client_generated_id)
            .map_err(|_| AppError::BadRequest("Invalid forward operation ID"))?;
        let ids = canonical_forward_message_ids(params.message_ids)?;
        let mut transaction = AsyncTransaction::begin(conn)?;
        let tx_conn = transaction.connection();
        let result = async {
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

            // Member removal locks the chat before the membership row.
            crate::features::chats::speaking::lock_chat(tx_conn, target.chat_id, false)?;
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
                self.message_writer
                    .capture_single_forward(
                        tx_conn,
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
                    &self.message_writer.id_gen,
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
            let SendMessageOutcome::Created(sent) = self
                .message_writer
                .write_prepared_message(tx_conn, prepared)
                .await?
            else {
                return Err(AppError::Conflict("Forward operation already sent"));
            };
            let subscription_changes = if let Some(root) = &destination.thread_root {
                crate::features::threads::queries::record_thread_send(
                    tx_conn,
                    &sent.response,
                    &sent.member_uids,
                    root,
                    crate::features::threads::queries::ThreadSendOptions {
                        publish_immediately: true,
                        subscribe_mentioned_users: false,
                        mark_read: false,
                    },
                )?
                .subscription_changes
            } else {
                Vec::new()
            };

            let response = SendForwardResponse {
                message: Some(sent.response.clone()),
                message_id: sent.response.id,
            };
            Ok((
                response,
                Some(CommittedForward {
                    sent,
                    chat_kind: destination.kind,
                    subscription_changes,
                }),
            ))
        }
        .await;
        let (response, committed) = transaction.finish(result)?;
        if let Some(committed) = committed {
            self.notify_forward(conn, uid, target, committed).await;
        }
        Ok(response)
    }

    async fn notify_forward(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        params: &ForwardTarget,
        committed: CommittedForward,
    ) {
        let CommittedForward {
            sent,
            chat_kind,
            subscription_changes,
        } = committed;
        self.message_writer
            .metrics
            .chat
            .record_message(params.chat_id, chat_kind);
        sent.side_effects
            .fire(&self.ws_registry, &self.push_service);
        if let Some(search) = &self.message_search {
            search.upsert_response_best_effort(&sent.response);
        }
        if let Some(thread_id) = params.thread_id {
            for changed_uid in subscription_changes {
                if let Err(error) =
                    crate::features::threads::queries::broadcast_thread_membership_changed_to_user(
                        conn,
                        &self.ws_registry,
                        changed_uid,
                        params.chat_id,
                        thread_id,
                    )
                {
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
