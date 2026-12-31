use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgConnection;

use super::dto::groups::{ChatMembershipChangeKind, ChatMembershipChangedPayload};
use crate::errors::AppError;
use crate::schema::{group_membership, groups};

/// Call after membership commits, even when its system announcement is hidden or fails.
pub fn publish_membership_changed(
    registry: &crate::services::ws_registry::ConnectionRegistry,
    uid: i32,
    chat_id: i64,
    kind: ChatMembershipChangeKind,
) {
    registry.broadcast_to_uids(
        &[uid],
        std::sync::Arc::new(
            crate::services::events::ServerWsMessage::ChatMembershipChanged(
                ChatMembershipChangedPayload { chat_id, kind },
            ),
        ),
    );
}

pub fn indefinite_mute_until() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339("9999-12-31T23:59:59Z")
        .expect("valid indefinite mute timestamp")
        .with_timezone(&Utc)
}

pub fn get_chat_last_read_message_id(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
) -> Result<Option<i64>, diesel::result::Error> {
    use crate::schema::group_membership::dsl as gm_dsl;

    group_membership::table
        .filter(gm_dsl::chat_id.eq(chat_id).and(gm_dsl::uid.eq(uid)))
        .select(gm_dsl::last_read_message_id)
        .first(conn)
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/// Serialize with appends before looking up the latest surviving ordinary message.
pub fn recalculate_group_last_message(
    conn: &mut PgConnection,
    chat_id: i64,
    latest_recall: Option<DateTime<Utc>>,
) -> Result<(), AppError> {
    use crate::schema::messages as m;

    let group = groups::table.find(chat_id);
    let (preview_id, activity_at) = group
        .select((groups::last_message_id, groups::last_message_at))
        .for_no_key_update()
        .first::<(Option<i64>, Option<DateTime<Utc>>)>(conn)?;
    if let Some(recalled_at) = latest_recall {
        if preview_id.is_none() || activity_at.is_some_and(|at| at > recalled_at) {
            return Ok(());
        }
    }
    let latest = m::table
        .filter(m::chat_id.eq(chat_id))
        .filter(m::deleted_at.is_null())
        .filter(m::is_published.eq(true))
        .filter(m::reply_root_id.is_null())
        .filter(m::system_kind.is_null())
        .order(m::id.desc())
        .select((m::id, m::created_at))
        .first::<(i64, DateTime<Utc>)>(conn)
        .optional()?;
    let (id, at) = latest.unzip();
    diesel::update(group)
        .set((
            groups::last_message_id.eq(id),
            groups::last_message_at.eq(at),
        ))
        .execute(conn)?;
    Ok(())
}

/// After a top-level message with no thread is soft-deleted, any
/// `group_membership.last_read_message_id` anchored on it dangles — the PWA
/// resume flow fetches `around=<last_read_message_id>` and strands scroll when
/// that id is absent from the window (the around filter is `is_published AND
/// reply_root_id IS NULL AND (deleted_at IS NULL OR has_thread)`). Shift every
/// anchored pointer to the newest surviving top-level message strictly older
/// than the deleted one (or NULL when none survives).
///
/// Only top-level messages with `has_thread = false` can dangle: a deleted
/// top-level message that still has a thread remains visible in the around
/// window, so its pointer stays addressable. Replies never anchor a chat-level
/// pointer (chat read position tracks top-level messages only), so passing
/// reply ids here is a harmless no-op.
///
/// `deleted_message_ids` must already be soft-deleted (deleted_at set) before
/// this runs, so the clamp subquery's `deleted_at IS NULL` filter excludes them
/// — letting one batched UPDATE handle multi-message deletes correctly.
///
/// Served by `idx_messages_visible_top_level_last` (chat_id, id DESC) WHERE
/// deleted_at IS NULL AND is_published AND reply_root_id IS NULL.
pub fn shift_chat_read_pointers_on_delete(
    conn: &mut PgConnection,
    chat_id: i64,
    deleted_message_ids: &[i64],
) -> Result<usize, diesel::result::Error> {
    if deleted_message_ids.is_empty() {
        return Ok(0);
    }
    diesel::sql_query(
        "UPDATE group_membership
         SET last_read_message_id = (
             SELECT id FROM messages
             WHERE chat_id = $1
               AND id < group_membership.last_read_message_id
               AND reply_root_id IS NULL AND system_kind IS NULL
               AND (deleted_at IS NULL OR has_thread)
               AND is_published
             ORDER BY id DESC
             LIMIT 1
         )
         WHERE chat_id = $1
           AND last_read_message_id = ANY($2)",
    )
    .bind::<diesel::sql_types::BigInt, _>(chat_id)
    .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(deleted_message_ids)
    .execute(conn)
}

#[cfg(test)]
mod tests;
