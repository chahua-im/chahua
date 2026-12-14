pub mod dto;
pub mod preferences;
pub mod push;
mod settings;
mod subscriptions;

use std::sync::Arc;

use self::push::PushService;
use crate::features::identity::avatars::AvatarService;
use crate::features::media::storage::MediaStore;
use crate::services::ws_registry::ConnectionRegistry;
use crate::utils::ids::IdGen;

pub struct Notifications {
    id_gen: Arc<IdGen>,
    push: Arc<PushService>,
    ws_registry: Arc<ConnectionRegistry>,
    avatars: Arc<AvatarService>,
    media: MediaStore,
}

impl Notifications {
    pub fn new(
        id_gen: Arc<IdGen>,
        push: Arc<PushService>,
        ws_registry: Arc<ConnectionRegistry>,
        avatars: Arc<AvatarService>,
        media: MediaStore,
    ) -> Self {
        Self {
            id_gen,
            push,
            ws_registry,
            avatars,
            media,
        }
    }
}
