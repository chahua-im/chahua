use std::collections::HashSet;

use diesel::prelude::*;

use crate::{
    dto::{conversations::UnreadStatesRequest, list_sync::EntriesResponse},
    errors::AppError,
    services::{
        avatars::AvatarService, media::MediaStore, sync_projection::check_projection,
        unread::retrieval, user::load_chat_settings,
    },
};

mod cursor;
mod difference;
mod projection;
mod prune;

pub(crate) use prune::start_pruning;

pub(crate) use difference::Reader;

/// Select current list entries without creating or advancing a list checkpoint.
pub(crate) fn entries(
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
