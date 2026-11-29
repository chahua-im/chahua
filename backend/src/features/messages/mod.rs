mod edit_delete;
mod history;
mod hydration;
mod mentions;
mod metadata;
mod search;
mod send;
mod service;
mod side_effects;
mod types;
mod validation;
mod writer;

pub mod attachments;
pub mod background;
pub mod deletion;
pub mod forwarding;
pub mod previews;
pub mod reactions;
pub mod sync;
pub mod system;
pub mod visibility;

pub(crate) use history::get_messages_with_deps;
pub use service::MessagesService;

pub(in crate::features::messages) use metadata::capture_forwarded_bundle_items;
pub use metadata::{
    attach_metadata, authorize_message_send, build_mention_info, build_message_preview,
    build_message_side_effects, build_sender, deserialize_forwarded_bundle_payload,
    extract_mention_uids, forwarded_messages_response_from_items, load_forwarded_bundle,
    load_target_forwarded_bundle_from_root, load_username_by_uid, load_usernames_by_uids,
    parse_attachment_ids, sync_edited_message_mentions, validate_message, MessagePreviewInput,
    MessageSendAuthorizationError, MessageWriter, PreparedAttachments, PreparedMessageSend,
    SendMessageOutcome, SendMessageResult,
};
pub(crate) use metadata::{
    attachment_previews, build_forwarded_preview_payload, capture_forwarded_thread_reply_counts,
    hydrate_messages, insert_attachment_links, load_chat_forwarded_bundle_id,
    project_message_id_conflict, redact_forwarded_invite_preview, reply_in_scope,
    snapshot_link_metadata, HydrationMode, MessageSendMembership, PreparedForwardOrigin,
    MESSAGE_ID_CONFLICT,
};
#[cfg(test)]
pub use types::AuthorizedMessageTarget;
