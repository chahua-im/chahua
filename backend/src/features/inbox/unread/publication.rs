use std::sync::Arc;

use diesel::{
    prelude::*,
    sql_query,
    sql_types::{BigInt, Integer},
};

use super::super::read_receipts;
use crate::{
    errors::AppError,
    features::inbox::dto::conversations::{AdvanceReadResponse, ConversationRef, ReadChange},
    schema::list_sync_account as account,
    services::ws_registry::ConnectionRegistry,
};

#[derive(Clone, Debug, QueryableByName)]
struct Revision {
    #[diesel(sql_type = Integer)]
    account_uid: i32,
    #[diesel(sql_type = BigInt)]
    personal_revision: i64,
}

#[derive(Clone, Debug)]
pub struct ReadRevisions {
    pub personal_revision: i64,
    pub changed: bool,
    allocated: Vec<Revision>,
}

impl ReadRevisions {
    pub(crate) fn for_peer(&self, uid: i32) -> Option<i64> {
        self.allocated
            .iter()
            .find(|row| row.account_uid == uid)
            .map(|row| row.personal_revision)
    }
}

/// Drain the same transaction-local work as the deferred trigger. No more
/// source writes after this call: the returned positions identify this commit.
pub fn finalize(conn: &mut PgConnection, uid: i32) -> QueryResult<ReadRevisions> {
    let allocated = sql_query("SELECT account_uid, personal_revision FROM finalize_sync_pending()")
        .load::<Revision>(conn)?;
    let own = allocated.iter().find(|row| row.account_uid == uid);
    let personal_revision = match own {
        Some(row) => row.personal_revision,
        None => account::table
            .find(uid)
            .select(account::head)
            .first::<i64>(conn)
            .optional()?
            .unwrap_or_default(),
    };
    Ok(ReadRevisions {
        personal_revision,
        changed: own.is_some(),
        allocated,
    })
}

/// Publish only after commit. The receipt target can be different from the
/// resulting read cursor, e.g. when advancing past hidden membership messages.
pub fn publish_advance(
    conn: &mut PgConnection,
    registry: &Arc<ConnectionRegistry>,
    uid: i32,
    conversation: ConversationRef,
    progress: AdvanceReadResponse,
    receipt_message_id: Option<i64>,
    revisions: ReadRevisions,
) -> Result<(), AppError> {
    if revisions.changed {
        registry.publish_read_change(
            uid,
            ReadChange::Advanced {
                conversation,
                progress,
            },
        );
        registry.invalidate_unread(&[uid]);
    }
    if let Some(target) = receipt_message_id {
        read_receipts::publish_advanced_receipt(
            conn,
            registry,
            uid,
            conversation,
            target,
            &revisions,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
