mod all_mentions;
mod api;
pub(in crate::features) mod audio;
pub(crate) mod bulk_delete;
pub(in crate::features) mod core;
pub mod dto;
pub(in crate::features) mod forward_send;
pub(in crate::features) mod forwarding;
mod mention_tokens;
pub(in crate::features) mod message_deletion;
pub(in crate::features) mod message_previews;
pub(crate) mod message_search;
pub(crate) mod message_sync;
pub(in crate::features) mod message_visibility;
pub(in crate::features) mod operations;
pub(in crate::features) mod pins;
pub(in crate::features) mod previews;
pub(in crate::features) mod reactions;
pub(in crate::features) mod search;
pub(in crate::features) mod single_forwarding;
pub(in crate::features) mod system_messages;
pub(in crate::features) mod threads;

pub(crate) use audio::AudioMessages;
pub(crate) use previews::PreviewPublisher;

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

pub struct MessagesApi {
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

impl MessagesApi {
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
