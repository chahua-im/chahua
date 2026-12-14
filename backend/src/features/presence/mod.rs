//! Live presence, client activity and per-session connection queries.

mod api;
pub mod client_tracking;
pub mod dto;
pub mod snapshot;

pub use api::PresenceApi;
