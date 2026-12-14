//! Worker entry point for member removal. Keep the underlying mutation helpers private to features.

use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel::PgConnection;
use tracing::{info, warn};

use super::dto::BulkDeletedPayload;
use super::message_deletion::{
    reconcile_deletions, soft_delete_batch, DeletionImpact, DeletionTarget,
};
use super::message_search::MessageSearchService;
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
    use crate::schema::messages::dsl;

    let conn = &mut db.get().map_err(|e| format!("pool error: {e}"))?;
    let map_db = |e: diesel::result::Error| format!("db error: {e}");

    let member_uids: Vec<i32> = group_membership::table
        .filter(gm_dsl::chat_id.eq(chat_id))
        .select(group_membership::uid)
        .load(conn)
        .map_err(map_db)?;

    let mut impact = DeletionImpact::default();
    loop {
        // Match recall's ascending lock order when the two paths overlap.
        // Selection and mutation share a transaction so reconciliation uses
        // metadata from the locked messages we actually delete.
        let batch = conn
            .transaction::<_, crate::errors::AppError, _>(|conn| {
                let query = messages::table
                    .filter(dsl::chat_id.eq(chat_id))
                    .filter(dsl::sender_uid.eq(target_uid))
                    .filter(dsl::message_type.ne(crate::models::MessageType::System))
                    .filter(dsl::deleted_at.is_null())
                    .select(DeletionTarget::as_select())
                    .order(dsl::id.asc())
                    .limit(BATCH_SIZE)
                    .for_update();

                let targets: Vec<DeletionTarget> = match scope {
                    DeleteScope::All => query.load(conn)?,
                    DeleteScope::Last24Hours => {
                        let cutoff = Utc::now() - chrono::Duration::hours(24);
                        query.filter(dsl::created_at.ge(cutoff)).load(conn)?
                    }
                };
                if targets.is_empty() {
                    return Ok(DeletionImpact::default());
                }
                soft_delete_batch(conn, &targets)
            })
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
        conn.transaction(|conn| reconcile_deletions(conn, chat_id, &impact))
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
