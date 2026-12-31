//! Cursor writes within the caller's transaction. Reading messages never
//! acknowledges reactions. Only explicit rewinds can lower a message cursor.
use diesel::prelude::*;

use crate::{
    features::{inbox::read_receipts, messages::threads::ensure_thread_user_state},
    schema::{group_membership, thread_user_states},
};

pub(crate) fn mark_chat_as_read(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
    message_id: i64,
) -> Result<bool, diesel::result::Error> {
    Ok(advance_chat_cursor(conn, chat_id, uid, message_id)?.is_some())
}

/// Timeline-only events never count as unread, so the cursor can stay on the actual read target.
fn advance_chat_cursor(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
    message_id: i64,
) -> QueryResult<Option<i64>> {
    use crate::schema::group_membership::dsl as gm_dsl;

    let updated = diesel::update(
        group_membership::table.filter(
            gm_dsl::chat_id.eq(chat_id).and(gm_dsl::uid.eq(uid)).and(
                gm_dsl::last_read_message_id
                    .is_null()
                    .or(gm_dsl::last_read_message_id.lt(message_id)),
            ),
        ),
    )
    .set(gm_dsl::last_read_message_id.eq(Some(message_id)))
    .execute(conn)?;

    Ok((updated > 0).then_some(message_id))
}

/// Apply an authorized explicit read with the membership row already locked.
pub(crate) fn apply_chat_read(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
    message_id: i64,
    current: Option<i64>,
) -> QueryResult<(Option<i64>, bool)> {
    let receipt_advanced =
        read_receipts::advance_chat_read_receipt(conn, chat_id, uid, message_id)?;
    let last_read_message_id = if current.is_none_or(|id| message_id > id) {
        advance_chat_cursor(conn, chat_id, uid, message_id)?.or(current)
    } else {
        current
    };
    Ok((last_read_message_id, receipt_advanced))
}

/// Apply an authorized reply read in the caller's transaction.
pub(crate) fn apply_thread_read(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
    message_id: i64,
) -> QueryResult<(Option<i64>, bool)> {
    ensure_thread_user_state(conn, chat_id, thread_root_id, uid, false)?;
    mark_thread_as_read(conn, chat_id, thread_root_id, uid, message_id)?;
    let receipt_advanced =
        read_receipts::advance_thread_read_receipt(conn, chat_id, thread_root_id, uid, message_id)?;
    // The UPDATEs did not lock the row on a duplicate or stale request.
    // Keep the observed cursor stable until the matching revision is read.
    let last_read_message_id = thread_user_states::table
        .find((chat_id, thread_root_id, uid))
        .select(thread_user_states::last_read_message_id)
        .for_no_key_update()
        .first(conn)?;
    Ok((last_read_message_id, receipt_advanced))
}

/// Update `last_read_message_id` on `thread_user_states` (only advances forward).
pub(crate) fn mark_thread_as_read(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
    message_id: i64,
) -> Result<bool, diesel::result::Error> {
    let updated = diesel::update(
        thread_user_states::table.filter(
            thread_user_states::chat_id
                .eq(chat_id)
                .and(thread_user_states::thread_root_id.eq(thread_root_id))
                .and(thread_user_states::uid.eq(uid))
                .and(
                    thread_user_states::last_read_message_id
                        .is_null()
                        .or(thread_user_states::last_read_message_id.lt(message_id)),
                ),
        ),
    )
    .set(thread_user_states::last_read_message_id.eq(Some(message_id)))
    .execute(conn)?;
    Ok(updated > 0)
}
