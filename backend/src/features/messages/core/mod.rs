//! Shared message domain operations for client, system and background writes and reads.
//! The caller owns the transaction and publishes pending effects only after commit.

mod authorization;
mod bundles;
mod composition;
mod effects;
mod hydration;
mod mentions;
mod projection;
mod send;
mod sender_read;
mod snapshots;

#[cfg(test)]
mod fixtures;

pub use authorization::{
    authorize_message_send, AuthorizedMessageTarget, MessageSendAuthorizationError,
};
pub(super) use authorization::{authorize_sender_message, MessageSendMembership};
pub use bundles::{
    deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
    load_chat_forwarded_bundle_id, load_forwarded_bundle, load_target_forwarded_bundle_from_root,
    FORWARDED_PREVIEW_LIMIT,
};
pub use composition::{parse_attachment_ids, validate_message, MAX_ATTACHMENTS_PER_MESSAGE};
pub(super) use composition::{parse_spoilered_ids, reply_in_scope, validate_text_size};
pub use effects::{build_message_side_effects, PendingSideEffects};
pub use hydration::{attach_metadata, hydrate_messages, HydrationMode};
pub use mentions::{extract_mention_uids, sync_edited_message_mentions};
pub(super) use projection::attachment_previews;
pub use projection::{
    build_mention_info, build_message_preview, build_sender, load_username_by_uid,
    load_usernames_by_uids, redact_deleted_message_response, MessagePreviewInput,
};
pub(super) use send::{
    insert_attachment_links, project_message_id_conflict, send_client_message,
    write_prepared_message, MESSAGE_ID_CONFLICT,
};
pub use send::{
    send_prepared_message, GroupAnnouncement, PreparedAttachments, PreparedForwardOrigin,
    PreparedMessageSend, SendMessageOutcome, SendMessageResult, SendPreparedMessageDeps,
};
pub(super) use sender_read::{
    record_sender_read, PendingSenderRead, SenderReadPolicy, SenderReadPublication,
};
pub use snapshots::snapshot_link_metadata;
pub(super) use snapshots::{
    build_forwarded_preview_payload, capture_forwarded_bundle_items,
    capture_forwarded_thread_reply_counts, redact_forwarded_invite_preview,
};
