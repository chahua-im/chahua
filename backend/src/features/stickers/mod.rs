pub mod catalog;
pub mod discovery;
pub mod dto;
mod operations;
pub mod order;
mod summaries;

use crate::state::DbPool;
use crate::utils::ids::IdGen;
use crate::{features::media::storage::MediaStore, services::ws_registry::ConnectionRegistry};
use std::sync::Arc;

pub struct Stickers {
    pool: DbPool,
    media: MediaStore,
    id_gen: Arc<IdGen>,
    ws_registry: Arc<ConnectionRegistry>,
}

impl Stickers {
    pub fn new(
        pool: DbPool,
        media: MediaStore,
        id_gen: Arc<IdGen>,
        ws_registry: Arc<ConnectionRegistry>,
    ) -> Self {
        Self {
            pool,
            media,
            id_gen,
            ws_registry,
        }
    }
}

pub struct StickerUpload {
    pub emoji: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub file_bytes: Option<Vec<u8>>,
    pub file_name: Option<String>,
    pub content_type: Option<String>,
}
