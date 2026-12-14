//! Personal mention parsing and transactional recipient changes on edit.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use diesel::prelude::*;

use crate::{
    errors::AppError,
    features::messages::{all_mentions, threads},
    models::{MentionKind, Message, MessageMention},
    schema::{group_membership, message_mentions, messages as messages_schema},
};

pub(super) fn parse_mention_token(text: &str, start: usize) -> Option<(i32, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'@') || bytes.get(start + 1) != Some(&b'[') {
        return None;
    }

    let rest = text.get(start + 2..)?;
    let close = rest.find(']')?;
    let inner = &rest[..close];
    let uid = inner.strip_prefix("uid:")?.parse::<i32>().ok()?;

    Some((uid, start + 2 + close + 1))
}

/// Extract `@[uid:<N>]` tokens from a message string.
pub fn extract_mention_uids(text: &str) -> Vec<i32> {
    let mut uids = Vec::new();

    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if let Some((uid, next)) = parse_mention_token(text, i) {
            if !uids.contains(&uid) {
                uids.push(uid);
            }
            i = next;
            continue;
        }
        i += 1;
    }

    uids
}

/// Sync `message_mentions` rows with an edited message body and its authorized
/// `has_all` state. Removes rows for mention targets dropped by the edit and inserts rows for
/// newly mentioned members (member-filtered, excluding the editor), mirroring
/// `build_message_side_effects`. Newly mentioned members of a thread reply are
/// auto-subscribed. Returns the uids of newly mentioned members so the caller
/// can notify them post-commit. `message` must be the pre-edit row (the old
/// body is diffed against `new_text`).
///
/// Reply rows (kind='reply') are never deleted by this diff: dropping an
/// @mention on the message's reply target downgrades their row back to
/// 'reply', and adding an @mention over an existing reply row upgrades it to
/// 'mention'.
pub fn sync_edited_message_mentions(
    conn: &mut PgConnection,
    message: &Message,
    new_text: &str,
    editor_uid: i32,
    edited_at: DateTime<Utc>,
    has_all: bool,
) -> Result<Vec<i32>, AppError> {
    let mut old_uids: HashSet<i32> = message
        .message
        .as_deref()
        .map(extract_mention_uids)
        .unwrap_or_default()
        .into_iter()
        .collect();
    let mut new_uids: HashSet<i32> = extract_mention_uids(new_text).into_iter().collect();

    let snapshot_at = all_mentions::snapshot_at(message);
    if snapshot_at.is_some() == has_all && old_uids == new_uids {
        return Ok(Vec::new());
    }
    let broadcast = if has_all && snapshot_at.is_none() {
        let recipients = group_membership::table
            .filter(group_membership::chat_id.eq(message.chat_id))
            .filter(group_membership::uid.ne(editor_uid))
            .select(group_membership::uid)
            .load::<i32>(conn)?;
        new_uids.extend(&recipients);
        // A name in the old body may have belonged to a non-member at the time.
        // Only actual @mention recipients should be excluded from the new alert.
        old_uids = message_mentions::table
            .filter(message_mentions::message_id.eq(message.id))
            .filter(message_mentions::kind.eq(MentionKind::Mention))
            .select(message_mentions::mentioned_uid)
            .load::<i32>(conn)?
            .into_iter()
            .collect();
        Some(recipients)
    } else {
        None
    };
    if let Some(snapshot_at) = snapshot_at {
        // Later personal mentions can have their own recipients beyond the broadcast.
        let original_recipients = message_mentions::table
            .filter(message_mentions::message_id.eq(message.id))
            .filter(message_mentions::created_at.eq(snapshot_at))
            .filter(message_mentions::kind.eq(MentionKind::Mention))
            .select(message_mentions::mentioned_uid);
        if has_all {
            // Unchanged personal mentions cannot affect the diff while the broadcast remains active.
            let changed = old_uids.symmetric_difference(&new_uids);
            let covered = original_recipients
                .filter(message_mentions::mentioned_uid.eq_any(changed))
                .load::<i32>(conn)?;
            old_uids.extend(&covered);
            new_uids.extend(covered);
        } else {
            old_uids.extend(original_recipients.load::<i32>(conn)?);
        }
    }

    let removed: Vec<i32> = old_uids.difference(&new_uids).copied().collect();
    if !removed.is_empty() {
        use crate::schema::message_mentions::dsl as mm_dsl;
        let reply_target_uid: Option<i32> = match message.reply_to_id {
            Some(reply_to_id) => messages_schema::table
                .filter(messages_schema::id.eq(reply_to_id))
                .select(messages_schema::sender_uid)
                .first::<i32>(conn)
                .optional()?,
            None => None,
        };
        let (keep_reply, drop_mentions): (Vec<i32>, Vec<i32>) = removed
            .into_iter()
            .partition(|uid| Some(*uid) == reply_target_uid);
        if !keep_reply.is_empty() {
            diesel::update(
                mm_dsl::message_mentions
                    .filter(mm_dsl::message_id.eq(message.id))
                    .filter(mm_dsl::mentioned_uid.eq_any(&keep_reply)),
            )
            .set(mm_dsl::kind.eq(MentionKind::Reply))
            .execute(conn)?;
        }
        if !drop_mentions.is_empty() {
            diesel::delete(
                mm_dsl::message_mentions
                    .filter(mm_dsl::message_id.eq(message.id))
                    .filter(mm_dsl::mentioned_uid.eq_any(&drop_mentions)),
            )
            .execute(conn)?;
        }
    }

    let added_members = if let Some(recipients) = &broadcast {
        recipients
            .iter()
            .copied()
            .filter(|uid| !old_uids.contains(uid))
            .collect()
    } else {
        let added: Vec<_> = new_uids
            .difference(&old_uids)
            .copied()
            .filter(|uid| *uid != editor_uid)
            .collect();
        if added.is_empty() {
            return Ok(Vec::new());
        }
        group_membership::table
            .filter(group_membership::chat_id.eq(message.chat_id))
            .filter(group_membership::uid.eq_any(added))
            .select(group_membership::uid)
            .load::<i32>(conn)?
    };

    let mention_rows: Vec<MessageMention> = broadcast
        .as_ref()
        .unwrap_or(&added_members)
        .iter()
        .map(|uid| MessageMention {
            message_id: message.id,
            mentioned_uid: *uid,
            chat_id: message.chat_id,
            thread_root_id: message.reply_root_id,
            created_at: edited_at,
            kind: MentionKind::Mention,
        })
        .collect();
    for batch in mention_rows.chunks(5000) {
        let upsert = diesel::insert_into(message_mentions::table)
            .values(batch)
            .on_conflict((
                message_mentions::message_id,
                message_mentions::mentioned_uid,
            ))
            .do_update();
        let kind = message_mentions::kind.eq(MentionKind::Mention);
        if broadcast.is_some() {
            // Recipients already covered by a personal mention share the snapshot too.
            upsert
                .set((kind, message_mentions::created_at.eq(edited_at)))
                .execute(conn)?;
        } else {
            // An explicit @mention upgrades an existing reply row.
            upsert.set(kind).execute(conn)?;
        }
    }

    if let Some(thread_root_id) = message.reply_root_id {
        for uid in &added_members {
            threads::ensure_thread_subscription(conn, message.chat_id, thread_root_id, *uid)?;
        }
    }

    Ok(added_members)
}

#[cfg(test)]
mod tests;
