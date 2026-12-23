//! Worker entry point for member removal. Keep the underlying mutation helpers private to features.

use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel::PgConnection;
use tracing::{info, warn};

use super::dto::BulkDeletedPayload;
use super::message_deletion::{
    reconcile_member_cleanup, soft_delete_batch, DeletionImpact, DeletionTarget,
};
use super::message_search::MessageSearchService;
use crate::features::chats::speaking;
use crate::schema::{group_membership, messages};
use crate::services::{events::ServerWsMessage, ws_registry::ConnectionRegistry};

const BATCH_SIZE: i64 = 500;

pub(in crate::features) enum DeleteScope {
    All,
    Last24Hours,
}

/// Only feature operations can issue a deletion. The queue can only deliver it.
pub(crate) struct BulkDeleteJob {
    pub(in crate::features) chat_id: i64,
    pub(in crate::features) target_uid: i32,
    pub(in crate::features) scope: DeleteScope,
}

fn delete_member_batch(
    conn: &mut PgConnection,
    chat_id: i64,
    target_uid: i32,
    scope: &DeleteScope,
) -> Result<DeletionImpact, crate::errors::AppError> {
    use crate::schema::messages::dsl;

    conn.transaction(|conn| {
        // A forward takes the exclusive chat lock, then its destination root
        // before its sources. Wait here before locking any of those rows, even
        // when an older source sorts before the destination in this batch.
        speaking::lock_chat(conn, chat_id, false)?;
        // Bound the candidate scan by ID, then lock main rows before
        // replies so a batch cannot hold a reply while waiting for a root.
        let candidate = diesel::alias!(crate::schema::messages as candidate);
        let query = candidate
            .filter(candidate.field(dsl::chat_id).eq(chat_id))
            .filter(candidate.field(dsl::sender_uid).eq(target_uid))
            .filter(
                candidate
                    .field(dsl::message_type)
                    .ne(crate::models::MessageType::System),
            )
            .filter(candidate.field(dsl::deleted_at).is_null())
            .select(candidate.field(dsl::id))
            .order(candidate.field(dsl::id).asc())
            .limit(BATCH_SIZE)
            .into_boxed();

        let candidates = match scope {
            DeleteScope::All => query,
            DeleteScope::Last24Hours => {
                let cutoff = Utc::now() - chrono::Duration::hours(24);
                query.filter(candidate.field(dsl::created_at).ge(cutoff))
            }
        };
        let targets = messages::table
            .filter(dsl::id.eq_any(diesel::dsl::array(candidates)))
            .order((dsl::reply_root_id.is_not_null(), dsl::id.asc()))
            .for_update()
            .select(DeletionTarget::as_select())
            .load::<DeletionTarget>(conn)?;
        if targets.is_empty() {
            return Ok(DeletionImpact::default());
        }
        soft_delete_batch(conn, &targets)
    })
}

/// Soft-delete messages from a user in a chat, in batches of BATCH_SIZE.
pub(crate) fn process_bulk_delete(
    BulkDeleteJob {
        chat_id,
        target_uid,
        scope,
    }: BulkDeleteJob,
    db: &Pool<ConnectionManager<PgConnection>>,
    ws_registry: &Arc<ConnectionRegistry>,
    message_search: &Option<Arc<MessageSearchService>>,
) -> Result<(), String> {
    use crate::schema::group_membership::dsl as gm_dsl;

    let conn = &mut db.get().map_err(|e| format!("pool error: {e}"))?;
    let map_db = |e: diesel::result::Error| format!("db error: {e}");

    let member_uids: Vec<i32> = group_membership::table
        .filter(gm_dsl::chat_id.eq(chat_id))
        .select(group_membership::uid)
        .load(conn)
        .map_err(map_db)?;

    let mut impact = DeletionImpact::default();
    loop {
        let batch = delete_member_batch(conn, chat_id, target_uid, &scope)
            .map_err(|e| format!("message deletion error: {e:?}"))?;
        let batch_len = batch.message_ids.len();
        if batch_len == 0 {
            break;
        }

        if let Some(search_service) = message_search {
            search_service.index_messages(batch.message_ids.clone());
        }
        ws_registry.broadcast_to_uids(
            &member_uids,
            Arc::new(ServerWsMessage::MessagesBulkDeleted(BulkDeletedPayload {
                complete: Some(false),
                thread_root_ids: None,
                chat_id: chat_id.to_string(),
                message_ids: batch.message_ids.iter().map(i64::to_string).collect(),
            })),
        );
        impact.merge(batch);

        if (batch_len as i64) < BATCH_SIZE {
            break;
        }
    }

    if !impact.message_ids.is_empty() {
        conn.transaction(|conn| reconcile_member_cleanup(conn, chat_id, &impact))
            .map_err(|e| format!("reconcile bulk deletion: {e:?}"))?;

        for &thread_root_id in &impact.thread_root_ids {
            if let Err(e) = crate::features::messages::threads::broadcast_thread_update_to_uids(
                conn,
                ws_registry,
                &member_uids,
                chat_id,
                thread_root_id,
            ) {
                warn!(
                    chat_id,
                    thread_root_id,
                    ?e,
                    "broadcast thread update after bulk delete"
                );
            }
        }

        ws_registry.broadcast_to_uids(
            &member_uids,
            Arc::new(ServerWsMessage::MessagesBulkDeleted(BulkDeletedPayload {
                chat_id: chat_id.to_string(),
                message_ids: vec![],
                complete: Some(true),
                thread_root_ids: Some(impact.thread_root_ids.iter().map(i64::to_string).collect()),
            })),
        );
        info!(
            chat_id,
            target_uid,
            total_deleted = impact.message_ids.len(),
            "Bulk message deletion completed"
        );
    }

    Ok(())
}

#[cfg(test)]
mod tests;
