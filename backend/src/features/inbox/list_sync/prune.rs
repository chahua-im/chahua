use std::time::Duration;

use chrono::{DateTime, TimeDelta, Utc};
use diesel::{prelude::*, sql_types::Timestamptz};

use crate::{errors::AppError, state::DbPool};

/// Periodically discard expired list removals without blocking the async runtime.
pub fn start_pruning(pool: DbPool, retention_days: u32) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(3600));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let pool = pool.clone();
            match tokio::task::spawn_blocking(move || prune(&pool, retention_days)).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => tracing::error!(?error, "list sync pruning failed"),
                Err(error) => tracing::error!(?error, "list sync pruning worker failed"),
            }
        }
    });
}

fn prune(pool: &DbPool, retention_days: u32) -> Result<(), AppError> {
    let mut conn = pool.get()?;
    let now: DateTime<Utc> = diesel::select(diesel::dsl::sql::<Timestamptz>("clock_timestamp()"))
        .get_result(&mut conn)?;
    prune_before(&mut conn, now - TimeDelta::days(i64::from(retention_days)))?;
    Ok(())
}

/// Advance each account's replay floor atomically with deleting its tombstones.
pub(super) fn prune_before(conn: &mut PgConnection, cutoff: DateTime<Utc>) -> QueryResult<()> {
    // Lock only affected accounts, in the same order as the writers, before
    // deleting tombstones. The partial removal index bounds both age lookups.
    diesel::sql_query(
        "WITH locked AS MATERIALIZED (
            SELECT uid FROM list_sync_account
            WHERE uid IN (SELECT uid FROM list_sync_personal WHERE removed AND recorded_at < $1)
            ORDER BY uid FOR UPDATE
         ), removed AS (
            DELETE FROM list_sync_personal p USING locked
            WHERE p.uid = locked.uid AND p.removed AND p.recorded_at < $1
              AND NOT EXISTS (
                SELECT 1 FROM group_membership gm
                WHERE gm.uid = p.uid AND gm.chat_id = p.chat_id
                  AND (p.thread_root_id = 0 OR EXISTS (
                    SELECT 1 FROM thread_user_states ts
                    WHERE ts.uid = p.uid AND ts.chat_id = p.chat_id
                      AND ts.thread_root_id = p.thread_root_id AND ts.subscribed
                  ))
              )
            RETURNING p.uid, p.seq
         )
         UPDATE list_sync_account a SET retained_after = expired.through
         FROM (SELECT uid, max(seq) AS through FROM removed GROUP BY uid) expired
         WHERE a.uid = expired.uid AND a.retained_after < expired.through",
    )
    .bind::<Timestamptz, _>(cutoff)
    .execute(conn)?;
    Ok(())
}

#[cfg(test)]
mod tests;
