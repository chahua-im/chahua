use super::metadata::*;
// ---------------------------------------------------------------------------
// Send request/result types
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub enum PreparedAttachments {
    Uploads(Vec<i64>),
    ForwardReferences(Vec<Attachment>),
}

impl Default for PreparedAttachments {
    fn default() -> Self {
        Self::Uploads(Vec::new())
    }
}

impl PreparedAttachments {
    pub(super) fn is_empty(&self) -> bool {
        match self {
            Self::Uploads(ids) => ids.is_empty(),
            Self::ForwardReferences(rows) => rows.is_empty(),
        }
    }

    #[cfg(test)]
    pub(in crate::features::messages) fn forward_references(&self) -> &[Attachment] {
        match self {
            Self::ForwardReferences(rows) => rows,
            Self::Uploads(_) => &[],
        }
    }
}

#[derive(Clone)]
pub(crate) enum PreparedForwardOrigin {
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
    pub(crate) forward_origin: Option<PreparedForwardOrigin>,
}

/// Authorization failures for a user-originated message send.
#[derive(Debug)]
pub enum MessageSendAuthorizationError {
    NotChatMember,
    ThreadRootNotFound,
    ThreadRootNotText,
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
            MessageSendAuthorizationError::ThreadRootNotText => {
                AppError::BadRequest("Threads can only be created on text messages")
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
}

pub struct SendMessageResult {
    pub inserted_message: Message,
    pub response: MessageResponse,
    pub member_uids: Vec<i32>,
    pub side_effects: PendingSideEffects,
}

pub enum SendMessageOutcome {
    Created(Box<SendMessageResult>),
    Duplicate(Box<MessageResponse>),
}

#[must_use = "side effects must be fired via .fire()"]
pub struct PendingSideEffects {
    pub ws_msg: std::sync::Arc<ServerWsMessage>,
    pub broadcast_uids: Vec<i32>,
    pub push_job: Option<PushJob>,
    pub notifications: Vec<(i32, std::sync::Arc<ServerWsMessage>)>,
}

impl PendingSideEffects {
    /// Fire WS broadcast and push notification. Call after transaction commit.
    pub fn fire(self, ws_registry: &Arc<ConnectionRegistry>, push_service: &Arc<PushService>) {
        ws_registry.broadcast_to_uids(&self.broadcast_uids, self.ws_msg);
        if let Some(job) = self.push_job {
            push_service.enqueue(job);
        }
        // The send path clones one payload Arc for every mentioned member; group
        // adjacent equal payloads so each broadcast goes out in a single registry
        // pass instead of one call per user.
        let mut batched: Vec<(std::sync::Arc<ServerWsMessage>, Vec<i32>)> = Vec::new();
        for (uid, msg) in self.notifications {
            match batched.last_mut() {
                Some((last_msg, last_uids)) if std::sync::Arc::ptr_eq(last_msg, &msg) => {
                    last_uids.push(uid);
                }
                _ => batched.push((msg, vec![uid])),
            }
        }
        for (msg, uids) in batched {
            ws_registry.broadcast_to_uids(&uids, msg);
        }
    }
}

pub struct MessageWriter {
    pub(crate) id_gen: Arc<IdGen>,
    pub(crate) media: MediaStore,
    pub(crate) avatars: Arc<AvatarService>,
    pub(crate) metrics: Arc<Metrics>,
}

impl MessageWriter {
    pub(crate) fn new(
        id_gen: Arc<IdGen>,
        media: MediaStore,
        avatars: Arc<AvatarService>,
        metrics: Arc<Metrics>,
    ) -> Self {
        Self {
            id_gen,
            media,
            avatars,
            metrics,
        }
    }
}
