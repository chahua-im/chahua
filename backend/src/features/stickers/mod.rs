mod api;
pub(in crate::features) mod catalog;
mod discovery;
pub mod dto;
pub(in crate::features) mod order;
mod summaries;

pub use api::StickersApi;
pub use catalog::creation::MAX_STICKER_UPLOAD_BYTES;

pub struct StickerUpload {
    pub emoji: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub file_bytes: Option<Vec<u8>>,
    pub file_name: Option<String>,
    pub content_type: Option<String>,
}
