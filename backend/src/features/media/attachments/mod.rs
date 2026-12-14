mod api;
mod db;
pub mod dto;
mod policy;
mod service;
pub(in crate::features) mod snapshots;

#[cfg(test)]
mod dto_tests;
#[cfg(test)]
mod list_tests;
#[cfg(test)]
mod tests;

use chrono::{DateTime, Utc};

pub use api::AttachmentsApi;

#[derive(diesel::Queryable)]
struct AttachmentMessageRow {
    message_id: i64,
    sender_uid: i32,
    message_created_at: DateTime<Utc>,
}
