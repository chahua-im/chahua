use diesel::prelude::*;

use super::super::{
    aggregation::summarize,
    dto::conversations::{ConversationRef, UnreadCollection, UnreadState},
    selection::{candidates, with_activity},
};

/// Keep the revision, eligibility and activity reads in the caller's snapshot.
/// Page one needs whole-account totals. Continuations only scan until the
/// next positive contribution proves that another page exists.
pub(super) fn load_page(
    conn: &mut PgConnection,
    uid: i32,
    after: Option<ConversationRef>,
    limit: usize,
) -> QueryResult<(Vec<UnreadState>, Option<Vec<UnreadCollection>>)> {
    const SCAN_BATCH: i64 = 256;
    let mut cursor = after;
    let batch = after.map(|_| SCAN_BATCH);
    let mut contributions = Vec::new();
    loop {
        let rows = candidates(conn, uid, cursor, batch)?;
        let more = batch == Some(rows.len() as i64);
        cursor = rows.last().map(|row| row.state.conversation);
        for state in with_activity(conn, rows)? {
            if state.unread_message_count == 0
                && !state.has_unread_mention
                && !state.has_unread_reaction
            {
                continue;
            }
            contributions.push(state);
            if after.is_some() && contributions.len() > limit {
                return Ok((contributions, None));
            }
        }
        if !more {
            break;
        }
    }
    let collections = after.is_none().then(|| summarize(&contributions));
    contributions.truncate(limit + 1);
    Ok((contributions, collections))
}

#[cfg(test)]
mod tests;
