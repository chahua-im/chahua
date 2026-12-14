use diesel::prelude::*;
use diesel::sql_types::{BigInt, Bool, Integer, Nullable, Text};
use prometheus::{
    register_histogram_vec_with_registry, register_int_counter_vec_with_registry, HistogramVec,
    IntCounterVec, Registry,
};

use super::dto::chats::ChatSearchItem;
use crate::features::identity::user::quoted_discuz_schema;
use crate::models::GroupKind;

pub(super) const RESULT_LIMIT: usize = 20;
pub(super) const MAX_KEYWORD_CHARS: usize = 100;

pub struct ChatSearchMetrics {
    outcomes: IntCounterVec,
    candidates: HistogramVec,
    results: HistogramVec,
}

impl ChatSearchMetrics {
    pub fn new(registry: &Registry) -> Self {
        let buckets = vec![0.0, 1.0, 5.0, 10.0, 20.0, 50.0, 100.0, 500.0, 1000.0];
        Self {
            outcomes: register_int_counter_vec_with_registry!(
                "chat_search_responses_total",
                "Successful chat picker responses by mode and outcome",
                &["mode", "outcome"],
                registry
            )
            .expect("chat search response metric should register"),
            candidates: register_histogram_vec_with_registry!(
                "chat_search_candidates_per_request",
                "Chat memberships loaded per successful chat picker request",
                &["mode"],
                buckets.clone(),
                registry
            )
            .expect("chat search candidate metric should register"),
            results: register_histogram_vec_with_registry!(
                "chat_search_results_per_request",
                "Chat picker results returned per successful request",
                &["mode"],
                buckets,
                registry
            )
            .expect("chat search result metric should register"),
        }
    }

    pub(super) fn record(&self, mode: &str, candidates: usize, matches: usize) {
        let outcome = match matches {
            0 => "empty",
            1..=RESULT_LIMIT => "complete",
            _ => "truncated",
        };
        self.outcomes.with_label_values(&[mode, outcome]).inc();
        self.candidates
            .with_label_values(&[mode])
            .observe(candidates as f64);
        self.results
            .with_label_values(&[mode])
            .observe(matches.min(RESULT_LIMIT) as f64);
    }
}

#[derive(QueryableByName)]
pub(super) struct SearchRow {
    #[diesel(sql_type = BigInt)]
    chat_id: i64,
    #[diesel(sql_type = crate::schema::sql_types::GroupKind)]
    kind: GroupKind,
    #[diesel(sql_type = Nullable<Text>)]
    name: Option<String>,
    #[diesel(sql_type = Bool)]
    archived: bool,
}

impl From<SearchRow> for ChatSearchItem {
    fn from(row: SearchRow) -> Self {
        Self {
            chat_id: row.chat_id,
            kind: row.kind,
            name: row.name,
            archived: row.archived,
        }
    }
}

pub(super) fn load_memberships(
    conn: &mut PgConnection,
    uid: i32,
    limit: Option<i64>,
) -> QueryResult<Vec<SearchRow>> {
    let discuz = quoted_discuz_schema(conn);
    // The identity table is in the configured Discuz schema, not the app's Diesel schema.
    diesel::sql_query(format!(
        "SELECT g.id AS chat_id, g.kind, gm.archived,
                CASE WHEN g.kind = 'dm' THEN NULLIF(rtrim(peer.username::text), '') ELSE g.name END AS name
         FROM group_membership gm
         JOIN groups g ON g.id = gm.chat_id
         LEFT JOIN {discuz}.common_member peer ON peer.uid = CASE
             WHEN g.kind <> 'dm' THEN NULL
             WHEN g.dm_uid1 = gm.uid THEN g.dm_uid2
             ELSE g.dm_uid1
         END
         WHERE gm.uid = $1
         ORDER BY gm.joined_at DESC, gm.chat_id DESC
         LIMIT $2"
    ))
    .bind::<Integer, _>(uid)
    .bind::<Nullable<BigInt>, _>(limit)
    .load(conn)
}

pub(super) fn rank_matches(rows: Vec<SearchRow>, keyword: &str) -> (usize, Vec<ChatSearchItem>) {
    // Keep SQL's newest-joined order within each rank, and retain only possible results.
    let mut ranks: [Vec<_>; 3] = Default::default();
    let mut matches = 0;
    for row in rows {
        let Some(name) = row.name.as_deref() else {
            continue;
        };
        let name = name.to_lowercase();
        let rank = if name == keyword {
            0
        } else if name.starts_with(keyword) {
            1
        } else if name.contains(keyword) {
            2
        } else {
            continue;
        };
        matches += 1;
        if ranks[rank].len() < RESULT_LIMIT {
            ranks[rank].push(row.into());
        }
    }
    (
        matches,
        ranks.into_iter().flatten().take(RESULT_LIMIT).collect(),
    )
}

#[cfg(test)]
mod tests;
