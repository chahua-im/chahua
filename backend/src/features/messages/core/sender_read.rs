//! Sender read advancement, final revision capture and post-commit publication.

use std::sync::Arc;

use diesel::prelude::*;

use crate::{
    errors::AppError,
    features::{
        chats::{chat, speaking},
        inbox::{
            dto::conversations::{AdvanceReadResponse, ConversationRef},
            read_receipts,
            unread::{advance, progress, publication},
        },
        messages::{dto::MessageResponse, threads},
    },
    schema::{group_membership, thread_user_states},
    services::ws_registry::ConnectionRegistry,
};

#[derive(Clone, Copy)]
pub(in crate::features::messages) enum SenderReadPolicy {
    Always,
    IfCaughtUp,
}

impl SenderReadPolicy {
    /// Old clients send forwarding comments as ordinary messages with markRead:false.
    pub(in crate::features::messages) fn from_mark_read(mark_read: bool) -> Self {
        if mark_read {
            Self::Always
        } else {
            Self::IfCaughtUp
        }
    }

    pub(in crate::features::messages) fn lock_chat(
        self,
        conn: &mut PgConnection,
        chat_id: i64,
    ) -> QueryResult<()> {
        // A conditional send must not overtake a concurrent send that has
        // allocated a message ID but has not committed it yet.
        speaking::lock_chat(conn, chat_id, matches!(self, Self::IfCaughtUp))
    }
}

/// A send may update subscriptions as well as its sender's read state. Only
/// cursor or receipt changes generate an advance event.
pub(in crate::features::messages) struct PendingSenderRead {
    conversation: ConversationRef,
    receipt_message_id: Option<i64>,
}

pub(in crate::features::messages) struct SenderReadPublication {
    conversation: ConversationRef,
    progress: AdvanceReadResponse,
    receipt_message_id: Option<i64>,
    revisions: publication::ReadRevisions,
}

/// Advance the cursor and receipt together, locking the cursor before any conditional caught-up check.
pub(in crate::features::messages) fn record_sender_read(
    conn: &mut PgConnection,
    response: &MessageResponse,
    policy: SenderReadPolicy,
) -> QueryResult<Option<PendingSenderRead>> {
    let uid = response.sender.uid;
    let chat_id = response.chat_id;
    let thread_id = response.reply_root_id;
    let conversation = ConversationRef { chat_id, thread_id };
    if matches!(policy, SenderReadPolicy::IfCaughtUp) {
        // Lock the cursor so a concurrent mark-unread cannot slip between
        // the caught-up check and the write. A reply already has a sender row
        // from record_thread_send's subscription step.
        let cursor = match thread_id {
            Some(thread_id) => thread_user_states::table
                .filter(thread_user_states::chat_id.eq(chat_id))
                .filter(thread_user_states::thread_root_id.eq(thread_id))
                .filter(thread_user_states::uid.eq(uid))
                .select(thread_user_states::last_read_message_id)
                .for_no_key_update()
                .first(conn)?,
            None => group_membership::table
                .filter(group_membership::chat_id.eq(chat_id))
                .filter(group_membership::uid.eq(uid))
                .select(group_membership::last_read_message_id)
                .for_no_key_update()
                .first(conn)?,
        };
        if !advance::caught_up_except(conn, uid, conversation, cursor, response.id)? {
            return Ok(None);
        }
    }
    let (advanced, receipt_advanced) = match thread_id {
        Some(thread_id) => (
            progress::mark_thread_as_read(conn, chat_id, thread_id, uid, response.id)?,
            read_receipts::advance_thread_read_receipt(conn, chat_id, thread_id, uid, response.id)?,
        ),
        None => (
            progress::mark_chat_as_read(conn, chat_id, uid, response.id)?,
            read_receipts::advance_chat_read_receipt(conn, chat_id, uid, response.id)?,
        ),
    };
    Ok((advanced || receipt_advanced).then_some(PendingSenderRead {
        conversation,
        receipt_message_id: receipt_advanced.then_some(response.id),
    }))
}

impl PendingSenderRead {
    /// Call as the final operation of the send transaction, after all writes.
    pub(in crate::features::messages) fn finalize(
        self,
        conn: &mut PgConnection,
        uid: i32,
    ) -> QueryResult<SenderReadPublication> {
        let conversation = self.conversation;
        let last_read_message_id = match conversation.thread_id {
            Some(thread_id) => threads::get_thread_last_read_message_id(
                conn,
                conversation.chat_id,
                thread_id,
                uid,
            )?,
            None => chat::get_chat_last_read_message_id(conn, conversation.chat_id, uid)?,
        };
        let caught_up = advance::caught_up(conn, uid, conversation, last_read_message_id)?;
        let revisions = publication::finalize(conn, uid)?;
        Ok(SenderReadPublication {
            conversation,
            progress: AdvanceReadResponse {
                last_read_message_id,
                caught_up,
                personal_revision: revisions.personal_revision,
            },
            receipt_message_id: self.receipt_message_id,
            revisions,
        })
    }
}

impl SenderReadPublication {
    pub(in crate::features::messages) fn publish(
        self,
        conn: &mut PgConnection,
        registry: &Arc<ConnectionRegistry>,
        uid: i32,
    ) -> Result<(), AppError> {
        publication::publish_advance(
            conn,
            registry,
            uid,
            self.conversation,
            self.progress,
            self.receipt_message_id,
            self.revisions,
        )
    }
}
