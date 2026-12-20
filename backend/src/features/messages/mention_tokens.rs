//! Recognize chat mention tokens outside Markdown code, retaining original byte offsets.
use std::ops::Range;

pub(super) enum Target {
    User(i32),
    Everyone,
}

pub(super) fn visit(text: &str, mut visit: impl FnMut(Range<usize>, Target)) {
    visit_starts(text, |start| {
        let body = &text[start + 2..];
        if body.starts_with("all]") {
            visit(start..start + "@[all]".len(), Target::Everyone);
        } else if let Some(value) = body.strip_prefix("uid:") {
            let digits = value
                .as_bytes()
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if value.as_bytes().get(digits) == Some(&b']') {
                if let Ok(uid) = value[..digits].parse() {
                    visit(start..start + "@[uid:]".len() + digits, Target::User(uid));
                }
            }
        }
    });
}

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
            b'@' if bytes.get(i + 1) == Some(&b'[') => {
                visit(offset + i);
                i += 2;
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

fn visit_starts(text: &str, mut visit: impl FnMut(usize)) {
    if !text.contains("@[") {
        return;
    }
    if !text.contains('`') {
        for (index, _) in text.match_indices("@[") {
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
