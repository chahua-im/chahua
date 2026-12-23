//! Protocol adapters for the shared application services.

use std::path::Path;

pub mod http;
pub mod rpc;
mod snowflake;
pub mod ws;

fn message_too_large_detail() -> serde_json::Value {
    serde_json::json!({"reason": "messageTooLarge", "maxBytes": crate::constants::MAX_MESSAGE_TEXT_BYTES})
}

/// Export the same contracts used by the server without initializing runtime services.
pub fn export_api_schemas(directory: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)?;
    let openapi = http::openapi::document();
    write_schema_file(&directory.join("openapi.json"), &openapi)?;
    write_schema_file(
        &directory.join("openrpc.json"),
        &rpc::schema::openrpc_document(&openapi),
    )?;
    Ok(())
}

fn write_schema_file<T: serde::Serialize>(path: &Path, document: &T) -> std::io::Result<()> {
    let content = serde_json::to_vec_pretty(document).map_err(std::io::Error::other)?;
    std::fs::write(path, content)
}

#[cfg(test)]
mod message_sync_tests;
