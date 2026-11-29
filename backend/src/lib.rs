//! Backend application and protocol implementation.

mod app;
mod bootstrap;
mod config;
mod constants;
mod db;
mod dto;
mod errors;
mod features;
mod infra;
mod models;
mod serde_i64_string;
mod transport;
mod utils;

pub(crate) use app::AppState;
pub use bootstrap::{export_api_schemas, run_message_search_reindex_from_env, serve};
