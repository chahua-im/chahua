//! Validate the destination under the speaking lock held by the send transaction.

use diesel::prelude::*;

use super::SenderReadPolicy;
use crate::{
    errors::AppError,
    features::{
        chats::speaking::{self, SpeakingAction},
        social::relationships::{self, DmSendAuthorizationError},
    },
    models::{GroupKind, GroupRole, Message, SpeakingMode},
    schema::{group_membership, groups, messages as messages_schema},
};

/// Authorization failures for a user-originated message send.
#[derive(Debug)]
pub enum MessageSendAuthorizationError {
    NotChatMember,
    ThreadRootNotFound,
    UnsupportedThreadRootType,
    InvalidDmParticipants,
    GroupChatWriteRestricted,
    SpeakingRestricted(SpeakingMode),
    DirectMessage(DmSendAuthorizationError),
    Database(diesel::result::Error),
}

impl From<diesel::result::Error> for MessageSendAuthorizationError {
    fn from(error: diesel::result::Error) -> Self {
        Self::Database(error)
    }
}

impl From<DmSendAuthorizationError> for MessageSendAuthorizationError {
    fn from(error: DmSendAuthorizationError) -> Self {
        Self::DirectMessage(error)
    }
}

impl From<MessageSendAuthorizationError> for AppError {
    fn from(error: MessageSendAuthorizationError) -> Self {
        match error {
            MessageSendAuthorizationError::NotChatMember => {
                AppError::Forbidden("Not a member of this chat")
            }
            MessageSendAuthorizationError::ThreadRootNotFound => {
                AppError::NotFound("Thread root message not found")
            }
            MessageSendAuthorizationError::UnsupportedThreadRootType => {
                AppError::BadRequest("This message type cannot start a thread")
            }
            MessageSendAuthorizationError::InvalidDmParticipants => {
                // The caller is a member of a DM row but matches neither
                // dm_uid (e.g. a zombie membership); that is a forbidden
                // participant, not a server fault.
                AppError::Forbidden("Not a participant of this chat")
            }
            MessageSendAuthorizationError::GroupChatWriteRestricted => {
                AppError::GroupChatWriteRestricted
            }
            MessageSendAuthorizationError::SpeakingRestricted(mode) => {
                AppError::SpeakingRestricted(mode)
            }
            MessageSendAuthorizationError::DirectMessage(error) => AppError::from(error),
            MessageSendAuthorizationError::Database(error) => AppError::from(error),
        }
    }
}

/// Target context established by [`authorize_message_send`].
pub struct AuthorizedMessageTarget {
    pub kind: GroupKind,
    pub thread_root: Option<Message>,
    pub(super) sender_role: GroupRole,
}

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
    authorize_sender_message(
        conn,
        chat_id,
        thread_id,
        uid,
        restricted_user_group_ids,
        SenderReadPolicy::Always,
    )
}

pub(in crate::features::messages) fn authorize_sender_message(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_id: Option<i64>,
    uid: i32,
    restricted_user_group_ids: &[i32],
    read_policy: SenderReadPolicy,
) -> Result<AuthorizedMessageTarget, MessageSendAuthorizationError> {
    read_policy.lock_chat(conn, chat_id)?;
    MessageSendMembership::load(conn, chat_id, uid)?
        .ok_or(MessageSendAuthorizationError::NotChatMember)?
        .authorize(conn, chat_id, thread_id, uid, restricted_user_group_ids)
}

#[derive(Queryable)]
pub(in crate::features::messages) struct MessageSendMembership {
    kind: GroupKind,
    dm_uid1: Option<i32>,
    dm_uid2: Option<i32>,
    group_mode: SpeakingMode,
    role: GroupRole,
    member_mode: SpeakingMode,
}

impl MessageSendMembership {
    /// Caller holds the destination's speaking lock until the send transaction ends.
    pub(in crate::features::messages) fn load(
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

    pub(in crate::features::messages) fn authorize(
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
            relationships::check_can_dm(conn, uid, peer)?;
        } else if relationships::group_chat_write_is_restricted(
            conn,
            uid,
            restricted_user_group_ids,
        )? {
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
                    .for_no_key_update()
                    .first::<Message>(conn)
                    .optional()?
                    .ok_or(MessageSendAuthorizationError::ThreadRootNotFound)?;

                if !root.message_type.can_start_thread() {
                    return Err(MessageSendAuthorizationError::UnsupportedThreadRootType);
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
            sender_role: self.role,
        })
    }
}

#[cfg(test)]
mod tests;
