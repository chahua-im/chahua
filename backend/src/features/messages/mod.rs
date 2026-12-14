mod all_mentions;
pub mod audio;
pub mod core;
pub mod dto;
pub mod forward_send;
pub mod forwarding;
pub mod message_deletion;
pub mod message_previews;
pub mod message_search;
pub mod message_sync;
pub mod message_visibility;
pub mod operations;
pub mod pins;
pub mod previews;
pub mod reactions;
pub mod search;
pub mod single_forwarding;
pub mod system_messages;
pub mod threads;

use std::sync::Arc;

use self::message_search::MessageSearchService;
use crate::features::{
    authorization::AuthorizationService,
    identity::avatars::AvatarService,
    inbox::unread::UnreadService,
    media::{
        audio_transcode::AudioTranscodeService, link_previews::LinkPreviewService,
        storage::MediaStore,
    },
    notifications::push::PushService,
};
use crate::services::ws_registry::ConnectionRegistry;
use crate::utils::ids::IdGen;

const MAX_MESSAGES_LIMIT: i64 = 100;

pub struct Messages {
    restricted_user_group_ids: Arc<[i32]>,
    id_gen: Arc<IdGen>,
    media: MediaStore,
    avatars: Arc<AvatarService>,
    link_previews: Arc<LinkPreviewService>,
    audio_transcode: Arc<AudioTranscodeService>,
    authz_service: Arc<AuthorizationService>,
    ws_registry: Arc<ConnectionRegistry>,
    push_service: Arc<PushService>,
    unread_service: Arc<UnreadService>,
    message_search: Option<Arc<MessageSearchService>>,
}

impl Messages {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        restricted_user_group_ids: Arc<[i32]>,
        id_gen: Arc<IdGen>,
        media: MediaStore,
        avatars: Arc<AvatarService>,
        link_previews: Arc<LinkPreviewService>,
        audio_transcode: Arc<AudioTranscodeService>,
        authz_service: Arc<AuthorizationService>,
        ws_registry: Arc<ConnectionRegistry>,
        push_service: Arc<PushService>,
        unread_service: Arc<UnreadService>,
        message_search: Option<Arc<MessageSearchService>>,
    ) -> Self {
        Self {
            restricted_user_group_ids,
            id_gen,
            media,
            avatars,
            link_previews,
            audio_transcode,
            authz_service,
            ws_registry,
            push_service,
            unread_service,
            message_search,
        }
    }
}
