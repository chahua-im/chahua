//! Cursor writes within the caller's transaction. Reading messages never
//! acknowledges reactions. Only explicit rewinds can lower a message cursor.
use diesel::prelude::*;

use crate::{
    features::{
        inbox::read_receipts,
        messages::{system_messages, threads::ensure_thread_user_state},
    },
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

/// Advances monotonically, including any immediately following hidden announcements.
fn advance_chat_cursor(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
    message_id: i64,
) -> QueryResult<Option<i64>> {
    use crate::schema::group_membership::dsl as gm_dsl;

    let message_id = if system_messages::load_membership_message_filter(conn, uid, chat_id)? {
        skip_hidden_membership_tail(conn, chat_id, message_id)?
    } else {
        message_id
    };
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

/// Use a single statement snapshot: a visible arrival between two separate
/// queries must never be skipped. Both probes use the chat/id range indexes;
/// the first also matches the visible-message partial index. Every eligible row
/// before that first visible message is hidden, so the second probe needs no kind filter.
fn skip_hidden_membership_tail(
    conn: &mut PgConnection,
    chat_id: i64,
    message_id: i64,
) -> QueryResult<i64> {
    #[derive(QueryableByName)]
    struct Boundary {
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        id: i64,
    }
    let query = format!(
        "WITH next_visible AS (
        SELECT id FROM messages WHERE chat_id = $1 AND id > $2
          AND is_published = true AND reply_root_id IS NULL
          AND (deleted_at IS NULL OR has_thread = true) AND {} AND {1}
        ORDER BY id ASC LIMIT 1
    ) SELECT COALESCE((
        SELECT id FROM messages WHERE chat_id = $1 AND id > $2
          AND id < COALESCE((SELECT id FROM next_visible), 9223372036854775807)
          AND is_published = true AND reply_root_id IS NULL
          AND (deleted_at IS NULL OR has_thread = true) AND {1}
        ORDER BY id DESC LIMIT 1
    ), $2) AS id",
        system_messages::NON_MEMBERSHIP_PREDICATE,
        system_messages::NOT_THREAD_NOTICE
    );
    Ok(diesel::sql_query(query)
        .bind::<diesel::sql_types::BigInt, _>(chat_id)
        .bind::<diesel::sql_types::BigInt, _>(message_id)
        .get_result::<Boundary>(conn)?
        .id)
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
    // Reading the current boundary for the first time can skip its hidden
    // membership tail. A replay must not consume subsequently arriving events.
    let should_advance = current.is_none_or(|id| message_id > id)
        || (current == Some(message_id) && receipt_advanced);
    let last_read_message_id = if should_advance {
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
