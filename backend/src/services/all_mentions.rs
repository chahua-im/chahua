//! Locate the group mention token in prose while preserving code in previews.
use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::models::{GroupKind, GroupRole, Message};

pub(super) const TOKEN: &str = "@[all]";
const EDITED_AT_KEY: &str = "mentionsEveryoneEditedAt";

fn visit_inline(text: &str, offset: usize, mut visit: impl FnMut(usize)) {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if bytes.get(i + 1).is_some_and(|c| matches!(c, b'`' | b'\\')) => i += 2,
            b'`' => {
                let length = bytes[i..].iter().take_while(|c| **c == b'`').count();
                i += length;
                let mut scan = i;
                while let Some(next) = text[scan..].find('`') {
                    let start = scan + next;
                    let run = bytes[start..].iter().take_while(|c| **c == b'`').count();
                    scan = start + run;
                    if run == length {
                        i = scan;
                        break;
                    }
                }
            }
            b'@' if bytes[i..].starts_with(TOKEN.as_bytes()) => {
                visit(offset + i);
                i += TOKEN.len();
            }
            _ => i += 1,
        }
    }
}

// Fences and list items bound inline code spans. Ordinary chat paragraphs may
// span blank lines, unlike CommonMark paragraphs.
fn indentation(text: &str, mut column: usize) -> (&str, usize) {
    let body = text.trim_start_matches([' ', '\t']);
    for c in text[..text.len() - body.len()].bytes() {
        column += if c == b'\t' { 4 - column % 4 } else { 1 };
    }
    (body, column)
}

fn list_marker(line: &str) -> Option<usize> {
    let width = if line.starts_with(['-', '+']) {
        1
    } else {
        let digits = line.bytes().take_while(u8::is_ascii_digit).count();
        if !(1..=9).contains(&digits) || !line[digits..].starts_with(['.', ')']) {
            return None;
        }
        digits + 1
    };
    let rest = &line[width..];
    (rest.is_empty() || rest.starts_with([' ', '\t'])).then_some(width)
}

pub(super) fn visit_tokens(text: &str, mut visit: impl FnMut(usize)) {
    if !text.contains(TOKEN) {
        return;
    }
    if !text.contains('`') {
        for (index, _) in text.match_indices(TOKEN) {
            visit(index);
        }
        return;
    }
    let mut fence = None;
    let mut list_indents = Vec::new();
    let mut start = 0;
    let mut offset = 0;
    for line in text.split_inclusive(['\r', '\n']) {
        let end = offset + line.len();
        let (mut body, mut column) = indentation(line.trim_end_matches(['\r', '\n']), 0);
        let mut boundary = false;
        if !body.is_empty() {
            while list_indents.last().is_some_and(|indent| *indent > column) {
                list_indents.pop();
                fence = None;
                boundary = true;
            }
        }
        let mut indent = list_indents.last().copied().unwrap_or(0);
        if fence.is_none() {
            while column < indent + 4 {
                let Some(width) = list_marker(body) else {
                    break;
                };
                let marker_end = column + width;
                (body, column) = indentation(&body[width..], marker_end);
                let gap = column - marker_end;
                indent = marker_end + if (1..=4).contains(&gap) { gap } else { 1 };
                list_indents.push(indent);
                boundary = true;
            }
        }
        let ticks = body.bytes().take_while(|c| *c == b'`').count();
        let rest = &body[ticks..];
        if let Some(width) = fence {
            if column < indent + 4 && ticks >= width && rest.trim_matches([' ', '\t']).is_empty() {
                fence = None;
            }
            start = end;
        } else if column < indent + 4 && ticks >= 3 && !rest.contains('`') {
            visit_inline(&text[start..offset], start, &mut visit);
            fence = Some(ticks);
            start = end;
        } else if boundary {
            visit_inline(&text[start..offset], start, &mut visit);
            start = offset;
        }
        offset = end;
    }
    if fence.is_none() {
        visit_inline(&text[start..], start, visit);
    }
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
mod tests {
    use super::*;

    #[test]
    fn all_mentions_only_address_members_outside_code() {
        for text in [
            "@全体成员",
            "`@[all]`",
            "``a ` @[all]``",
            "```rust\n@[all]\n```",
            "- ```\n  @[all]",
            "```\n    ```\n@[all]",
            "- - ```\n    @[all]\n    ```",
        ] {
            assert!(!contains(text), "{text}");
            assert_eq!(replace(text, "@全体成员"), text);
        }
        assert!(contains("- ```\n  @[all]\n@[all]"));
        let text = "通知 @[all] 和 `@[all]`\n```\n@[all]\n```\n@[all]";
        assert_eq!(
            replace(text, "@全体成员"),
            "通知 @全体成员 和 `@[all]`\n```\n@[all]\n```\n@全体成员"
        );
    }
}
