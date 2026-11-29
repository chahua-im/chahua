pub(super) use std::sync::Arc;
pub(super) use std::time::Instant;

pub(super) use chrono::Utc;
pub(super) use diesel::prelude::*;
pub(super) use diesel::PgConnection;

pub(super) use crate::db::schema::messages::dsl;
pub(super) use crate::db::schema::{
    attachments, group_membership, groups, message_attachments, messages,
};
pub(super) use crate::db::transaction::AsyncTransaction;
pub(super) use crate::dto::messages::{
    BulkDeleteMessagesBody, CreateMessageBody, ForwardMessageBody, ForwardMessagesBody,
    ListMessagesQuery, ListMessagesResponse, MessageResponse, SearchMessagesQuery,
    SearchMessagesResponse, UpdateMessageBody,
};
pub(super) use crate::dto::ws::{
    BulkDeletedPayload, NotificationPayload, NotificationType, ServerWsMessage,
};
pub(super) use crate::errors::AppError;
pub(super) use crate::features::groups::members::check_membership;
pub(super) use crate::features::groups::service::load_requester_group_role;
pub(super) use crate::features::messages::forwarding::bundles::prepare_forward_message;
pub(super) use crate::features::messages::forwarding::single::PreparedSingleForward;
pub(super) use crate::features::messages::visibility::{history_query, MessageVisibility};
pub(super) use crate::features::messages::{
    attach_metadata, authorize_message_send, insert_attachment_links, load_username_by_uid,
    parse_attachment_ids, project_message_id_conflict, sync_edited_message_mentions,
    validate_message, MessageWriter, PreparedAttachments, PreparedMessageSend, SendMessageOutcome,
    MESSAGE_ID_CONFLICT,
};
pub(super) use crate::features::social::graph as social;
pub(super) use crate::infra::auth::authentication::Principal;
pub(super) use crate::infra::auth::authorization::{Action as AuthzAction, AuthorizationService};
pub(super) use crate::infra::avatars::AvatarService;
pub(super) use crate::infra::link_previews::{LinkPreviewJob, LinkPreviewService};
pub(super) use crate::infra::media::MediaStore;
pub(super) use crate::infra::push::PushService;
pub(super) use crate::infra::realtime::registry::ConnectionRegistry;
pub(super) use crate::infra::search::{
    filter_authoritative_hits_with_counts, validate_search_query, MessageSearchMetrics,
    MessageSearchService, MessageSearchSort, SearchCandidateDropCounts,
};
pub(super) use crate::models::{GroupRole, Message, MessageType};
pub(super) use crate::utils::pagination::validate_limit;
pub(super) const MAX_MESSAGES_LIMIT: i64 = 100;

pub struct MessagesService {
    pub(crate) restricted_user_group_ids: Arc<[i32]>,
    pub(crate) message_writer: Arc<MessageWriter>,
    pub(super) authz_service: Arc<AuthorizationService>,
    pub(crate) ws_registry: Arc<ConnectionRegistry>,
    pub(crate) push_service: Arc<PushService>,
    pub(crate) message_search: Option<Arc<MessageSearchService>>,
    pub(super) link_previews: Arc<LinkPreviewService>,
}

impl MessagesService {
    pub(crate) fn new(
        restricted_user_group_ids: Arc<[i32]>,
        message_writer: Arc<MessageWriter>,
        authz_service: Arc<AuthorizationService>,
        ws_registry: Arc<ConnectionRegistry>,
        push_service: Arc<PushService>,
        message_search: Option<Arc<MessageSearchService>>,
        link_previews: Arc<LinkPreviewService>,
    ) -> Self {
        Self {
            restricted_user_group_ids,
            message_writer,
            authz_service,
            ws_registry,
            push_service,
            message_search,
            link_previews,
        }
    }
}
