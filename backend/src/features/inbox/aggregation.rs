use std::collections::HashMap;

use diesel::prelude::*;

use crate::{
    constants::MAX_UNREAD_COUNT,
    features::inbox::{
        dto::conversations::{UnreadCategory, UnreadCollection, UnreadState},
        selection::collection,
        unread::activity::{self, Probe},
    },
};

pub(crate) fn counts_for_badge(archived: bool, muted: bool, unread: i64, attention: bool) -> bool {
    !archived && ((!muted && unread > 0) || attention)
}

/// Aggregate all category, archive, and mute combinations, including empty ones.
pub(crate) fn summarize(contributions: &[UnreadState]) -> Vec<UnreadCollection> {
    let mut collections: Vec<_> = (0..12)
        .map(|index| UnreadCollection {
            category: [
                UnreadCategory::Group,
                UnreadCategory::Dm,
                UnreadCategory::Thread,
            ][index / 4],
            archived: index % 4 >= 2,
            muted: index % 2 == 1,
            unread_message_count: 0,
            unread_conversation_count: 0,
            badge_conversation_count: 0,
            has_unread_mention: false,
            has_unread_reaction: false,
        })
        .collect();
    for entry in contributions {
        let category_index = match entry.category {
            UnreadCategory::Group => 0,
            UnreadCategory::Dm => 1,
            UnreadCategory::Thread => 2,
        };
        let index = category_index * 4 + usize::from(entry.archived) * 2 + usize::from(entry.muted);
        let collection = &mut collections[index];
        collection.unread_message_count =
            (collection.unread_message_count + entry.unread_message_count).min(MAX_UNREAD_COUNT);
        collection.unread_conversation_count += i64::from(entry.unread_message_count > 0);
        collection.badge_conversation_count += i64::from(counts_for_badge(
            entry.archived,
            entry.muted,
            entry.unread_message_count,
            entry.has_unread_mention || entry.has_unread_reaction,
        ));
        collection.has_unread_mention |= entry.has_unread_mention;
        collection.has_unread_reaction |= entry.has_unread_reaction;
    }
    collections
}

const RECIPIENT_BATCH_SIZE: usize = 64;
const PROBE_BATCH_SIZE: usize = 512;

struct Scope {
    probe: Probe,
    message_mode: bool,
}

/// Share windows across the entire push batch, not just one membership query.
/// Callers supply a repeatable-read transaction for a consistent snapshot.
pub(crate) fn app_badges(conn: &mut PgConnection, uids: &[i32]) -> QueryResult<HashMap<i32, i64>> {
    let mut totals: HashMap<_, _> = uids.iter().copied().map(|uid| (uid, 0)).collect();
    let mut recipients: Vec<_> = totals.keys().copied().collect();
    recipients.sort_unstable();
    let mut scopes = Vec::new();
    let mut attention = Vec::new();
    for uids in recipients.chunks(RECIPIENT_BATCH_SIZE) {
        collection::visit(
            conn,
            collection::Target::Badges(uids),
            |row, message_mode| {
                if row.state.archived || row.state.muted && message_mode {
                    return;
                }
                let probe = row.probe.expect("account selection excludes empty threads");
                if row.state.muted {
                    attention.push(probe);
                } else {
                    scopes.push(Scope {
                        probe,
                        message_mode,
                    });
                }
            },
        )?;
    }

    scopes.sort_unstable_by_key(|s| s.probe.window_key());
    let mut groups = scopes
        .chunk_by(|a, b| a.probe.window_key() == b.probe.window_key())
        .peekable();
    while let Some(first) = groups.peek() {
        let (kind, _) = first[0].probe.window_key();
        let mut batch = Vec::new();
        while batch.len() < PROBE_BATCH_SIZE {
            let Some(group) = groups.next_if(|g| g[0].probe.window_key().0 == kind) else {
                break;
            };
            batch.push(group);
        }
        let bounds = batch.iter().map(|group| {
            let (_, id) = group[0].probe.window_key();
            let oldest = group
                .iter()
                .map(|s| s.probe.last_read_message_id.unwrap_or(i64::MIN))
                .min()
                .unwrap();
            let limit = if group.iter().any(|s| s.message_mode) {
                MAX_UNREAD_COUNT
            } else {
                1
            };
            (id, oldest, limit)
        });
        activity::visit_windows(conn, kind, bounds, |index, ids| {
            for scope in batch[index] {
                let probe = scope.probe;
                let cursor = probe.last_read_message_id.unwrap_or(i64::MIN);
                let total = totals.get_mut(&probe.uid).expect("recipient has a total");
                if scope.message_mode {
                    let count = ids.partition_point(|&id| id > cursor) as i64;
                    *total = (*total + count).min(MAX_UNREAD_COUNT);
                } else if ids.first().is_some_and(|&id| id > cursor) {
                    *total += 1;
                } else {
                    attention.push(probe);
                }
            }
        })?;
    }

    for probes in attention.chunks(PROBE_BATCH_SIZE) {
        for (probe, activity) in probes.iter().zip(activity::attention(conn, probes)?) {
            if activity.mentioned || activity.reacted {
                *totals.get_mut(&probe.uid).expect("recipient has a total") += 1;
            }
        }
    }
    Ok(totals)
}

#[cfg(test)]
mod tests;
