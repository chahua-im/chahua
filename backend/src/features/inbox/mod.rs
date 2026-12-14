pub(in crate::features) mod aggregation;
mod api;
pub(in crate::features) mod chat_list;
pub mod dto;
pub mod list_sync;
pub(in crate::features) mod read_receipts;
pub mod search;
pub(in crate::features) mod selection;
pub mod unread;

#[cfg(test)]
mod list_sync_capture_tests;
#[cfg(test)]
mod test_support;

use std::sync::Arc;

use crate::features::{
    authorization::AuthorizationService, identity::avatars::AvatarService,
    media::storage::MediaStore,
};
use crate::services::{sync_cursor::CursorKey, ws_registry::ConnectionRegistry};
use unread::UnreadService;

pub struct InboxApi {
    unread: Arc<UnreadService>,
    media: MediaStore,
    avatars: Arc<AvatarService>,
    authz: Arc<AuthorizationService>,
    ws_registry: Arc<ConnectionRegistry>,
    cursor_key: CursorKey,
}

impl InboxApi {
    pub fn new(
        unread: Arc<UnreadService>,
        media: MediaStore,
        avatars: Arc<AvatarService>,
        authz: Arc<AuthorizationService>,
        ws_registry: Arc<ConnectionRegistry>,
        jwt_signing_key: &[u8],
    ) -> Self {
        Self {
            unread,
            media,
            avatars,
            authz,
            ws_registry,
            cursor_key: CursorKey::new(jwt_signing_key, b"chahua.list-sync.cursor.v1"),
        }
    }
}
