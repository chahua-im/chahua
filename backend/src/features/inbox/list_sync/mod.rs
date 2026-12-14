use std::collections::HashSet;

use diesel::prelude::*;

use crate::{
    errors::AppError,
    features::{
        identity::{avatars::AvatarService, user::load_chat_settings},
        inbox::dto::{conversations::UnreadStatesRequest, list_sync::EntriesResponse},
        media::storage::MediaStore,
    },
    services::sync_projection::check_projection,
};

mod cursor;
mod difference;
mod projection;
mod prune;

use super::unread::retrieval;
pub(super) use difference::Reader;
pub use prune::start_pruning;

/// Select current list entries without creating or advancing a list checkpoint.
pub(super) fn entries(
    conn: &mut PgConnection,
    uid: i32,
    request: UnreadStatesRequest,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<EntriesResponse, AppError> {
    let scopes = &request.conversations;
    retrieval::validate_selection(scopes)?;
    conn.build_transaction()
        .read_only()
        .repeatable_read()
        .run(|conn| {
            let (shared_revision, personal_revision) = retrieval::revisions(conn, uid)?;
            let mut response = EntriesResponse {
                shared_revision,
                personal_revision,
                chats: Vec::new(),
                threads: Vec::new(),
                removed: Vec::new(),
            };
            if !scopes.is_empty() {
                let settings = load_chat_settings(conn, uid)?;
                let projected = projection::project(
                    conn,
                    uid,
                    scopes,
                    &HashSet::new(),
                    settings,
                    media,
                    avatars,
                )?;
                check_projection(conn)?;
                response.chats = projected.chats;
                response.threads = projected.threads;
                response.removed = projected.removed;
            }
            Ok(response)
        })
}

#[cfg(test)]
mod tests;
