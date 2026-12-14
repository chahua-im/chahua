use diesel::prelude::*;

use super::{
    super::selection::{load_selected, Selection},
    snapshot::load_page,
    states::valid_scopes,
};
use crate::{
    errors::AppError,
    features::inbox::dto::conversations::{
        ConversationRef, UnreadSnapshotRequest, UnreadSnapshotResponse, UnreadStatesRequest,
        UnreadStatesResponse,
    },
    schema::{list_sync_account as account, list_sync_meta as meta},
};

const MAX_CONVERSATIONS: usize = 100;

pub(crate) fn revisions(conn: &mut PgConnection, uid: i32) -> QueryResult<(i64, i64)> {
    meta::table
        .left_join(account::table.on(account::uid.eq(uid)))
        .select((meta::head, account::head.nullable()))
        .first::<(i64, Option<i64>)>(conn)
        .map(|(shared, personal)| (shared, personal.unwrap_or_default()))
}

/// Read the page and its revision heads in a single repeatable-read snapshot.
pub(crate) fn snapshot(
    conn: &mut PgConnection,
    uid: i32,
    request: UnreadSnapshotRequest,
) -> Result<UnreadSnapshotResponse, AppError> {
    let limit = request.limit.unwrap_or(MAX_CONVERSATIONS);
    if !(1..=MAX_CONVERSATIONS).contains(&limit) {
        return Err(AppError::BadRequest("limit must be between 1 and 100"));
    }
    if request
        .after
        .is_some_and(|key| key.chat_id <= 0 || key.thread_id.is_some_and(|id| id <= 0))
    {
        return Err(AppError::BadRequest("after must contain positive IDs"));
    }
    conn.build_transaction()
        .read_only()
        .repeatable_read()
        .run(|conn| {
            let (shared_revision, personal_revision) = revisions(conn, uid)?;
            let (mut contributions, collections) = load_page(conn, uid, request.after, limit)?;
            let next_after = (contributions.len() > limit).then(|| {
                contributions.truncate(limit);
                contributions[limit - 1].conversation
            });
            Ok(UnreadSnapshotResponse {
                shared_revision,
                personal_revision,
                complete: next_after.is_none(),
                next_after,
                collections,
                contributions,
            })
        })
}

pub(crate) fn validate_selection(scopes: &[ConversationRef]) -> Result<(), AppError> {
    if scopes.len() > MAX_CONVERSATIONS || !valid_scopes(scopes) {
        return Err(AppError::BadRequest(
            "expected at most 100 distinct conversations with positive IDs",
        ));
    }
    Ok(())
}

/// Resolve a bounded selection at the revisions returned with the response.
pub(crate) fn states(
    conn: &mut PgConnection,
    uid: i32,
    request: UnreadStatesRequest,
) -> Result<UnreadStatesResponse, AppError> {
    let scopes = &request.conversations;
    validate_selection(scopes)?;
    conn.build_transaction()
        .read_only()
        .repeatable_read()
        .run(|conn| {
            let (shared_revision, personal_revision) = revisions(conn, uid)?;
            let states = if scopes.is_empty() {
                Vec::new()
            } else {
                load_selected(conn, uid, scopes, Selection::Unread)?
            };
            Ok(UnreadStatesResponse {
                shared_revision,
                personal_revision,
                states,
            })
        })
}

#[cfg(test)]
mod tests;
