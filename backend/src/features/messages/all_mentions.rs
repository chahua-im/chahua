//! Locate the group mention token in prose while preserving code in previews.
use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::models::{GroupKind, GroupRole, Message};

const TOKEN: &str = "@[all]";
const EDITED_AT_KEY: &str = "mentionsEveryoneEditedAt";

fn visit_tokens(text: &str, mut visit: impl FnMut(usize)) {
    if !text.contains(TOKEN) {
        return;
    }
    super::mention_tokens::visit(text, |range, target| {
        if matches!(target, super::mention_tokens::Target::Everyone) {
            visit(range.start);
        }
    });
}

pub(super) fn contains(text: &str) -> bool {
    let mut found = false;
    visit_tokens(text, |_| found = true);
    found
}

pub(super) fn allowed(kind: GroupKind, role: &GroupRole, in_thread: bool) -> bool {
    kind == GroupKind::Group && *role == GroupRole::Admin && !in_thread
}

pub(super) fn active(metadata: Option<&Value>) -> bool {
    metadata
        .and_then(|m| m.get("mentionsEveryone"))
        .and_then(|v| v.as_bool())
        == Some(true)
}

pub(super) fn mark_active(metadata: &mut Option<Value>, edited_at: Option<DateTime<Utc>>) {
    let metadata = metadata.get_or_insert_with(|| serde_json::json!({}));
    metadata["mentionsEveryone"] = true.into();
    if let Some(edited_at) = edited_at {
        metadata[EDITED_AT_KEY] = edited_at.timestamp_micros().into();
    }
}

pub(super) fn snapshot_at(message: &Message) -> Option<DateTime<Utc>> {
    let metadata = message.metadata.as_ref()?;
    active(Some(metadata)).then(|| {
        metadata
            .get(EDITED_AT_KEY)
            .and_then(Value::as_i64)
            .and_then(DateTime::from_timestamp_micros)
            .unwrap_or(message.created_at)
    })
}

/// Preserve an active broadcast’s original recipient timestamp until the token is removed.
pub(super) fn update_after_edit(
    metadata: &mut Option<Value>,
    text: &str,
    allow_new: bool,
    edited_at: DateTime<Utc>,
) -> bool {
    let was_active = active(metadata.as_ref());
    if (was_active || allow_new) && contains(text) {
        if !was_active {
            mark_active(metadata, Some(edited_at));
        }
        return true;
    }
    if let Some(object) = metadata.as_mut().and_then(Value::as_object_mut) {
        object.remove("mentionsEveryone");
        object.remove(EDITED_AT_KEY);
        if object.is_empty() {
            *metadata = None;
        }
    }
    false
}

pub(super) fn replace<'a>(text: &'a str, replacement: &str) -> std::borrow::Cow<'a, str> {
    let mut result = String::new();
    let mut start = 0;
    visit_tokens(text, |index| {
        result.push_str(&text[start..index]);
        result.push_str(replacement);
        start = index + TOKEN.len();
    });
    if start == 0 {
        return text.into();
    }
    result.push_str(&text[start..]);
    result.into()
}

#[cfg(test)]
mod tests;
