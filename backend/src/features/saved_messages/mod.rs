mod chat;
pub mod dto;
mod operations;
mod policy;
pub mod snapshots;

use crate::features::{identity::avatars::AvatarService, media::storage::MediaStore};
use crate::utils::ids::IdGen;
use std::sync::Arc;

pub struct SavedMessages {
    media: MediaStore,
    avatars: Arc<AvatarService>,
    id_gen: Arc<IdGen>,
}

impl SavedMessages {
    pub fn new(media: MediaStore, avatars: Arc<AvatarService>, id_gen: Arc<IdGen>) -> Self {
        Self {
            media,
            avatars,
            id_gen,
        }
    }
}
