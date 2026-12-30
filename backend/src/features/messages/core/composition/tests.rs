use chrono::Utc;

use super::super::fixtures::{attachment, message};
use super::{parse_attachment_ids, validate_message, validate_message_shape};
use crate::{
    errors::AppError,
    models::{Message, MessageType},
};

#[test]
fn reply_validation_accepts_recalled_targets_in_the_same_conversation() {
    use diesel::{connection::SimpleConnection, Connection};

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = diesel::PgConnection::establish(&url).expect("connect to test database");
    conn.batch_execute(
        "CREATE TEMP TABLE messages (
             id bigint PRIMARY KEY, chat_id bigint NOT NULL, reply_root_id bigint,
             system_kind system_message_kind, is_published boolean NOT NULL, deleted_at timestamptz
         );
         INSERT INTO messages VALUES
             (10, 1, NULL, NULL, TRUE, now()),
             (11, 1, 10, NULL, TRUE, now()),
             (12, 1, NULL, NULL, FALSE, NULL),
             (13, 1, NULL, 'member_joined', TRUE, NULL);",
    )
    .unwrap();

    for (thread_id, target) in [(None, 10), (Some(10), 10), (Some(10), 11)] {
        super::validate_reply_target(&mut conn, 1, thread_id, target).unwrap();
    }
    for (chat_id, thread_id, target) in [
        (1, None, 11),
        (1, Some(20), 11),
        (2, None, 10),
        (1, None, 12),
    ] {
        assert!(matches!(
            super::validate_reply_target(&mut conn, chat_id, thread_id, target),
            Err(AppError::NotFound(_))
        ));
    }
    assert!(matches!(
        super::validate_reply_target(&mut conn, 1, None, 13),
        Err(AppError::BadRequest(_))
    ));
}

#[test]
fn validate_message_enforces_type_composition_rules() {
    // Text: needs content, and only visual attachments.
    assert!(validate_message(&MessageType::Text, Some("hi"), None, &[]).is_ok());
    assert!(validate_message(&MessageType::Text, Some("  "), None, &[]).is_err());
    assert!(validate_message(&MessageType::Text, None, None, &[attachment("image/png")]).is_ok());
    assert!(validate_message(
        &MessageType::Text,
        Some("hi"),
        None,
        &[attachment("application/pdf")]
    )
    .is_err());

    // File: needs at least one attachment and cannot carry a caption.
    assert!(validate_message(&MessageType::File, None, None, &[attachment("image/png")]).is_ok());
    assert!(validate_message(
        &MessageType::File,
        Some("caption"),
        None,
        &[attachment("application/pdf")]
    )
    .is_err());
    assert!(validate_message(&MessageType::File, None, None, &[]).is_err());

    // Audio: exactly one audio attachment and no text.
    assert!(validate_message(&MessageType::Audio, None, None, &[attachment("audio/ogg")]).is_ok());
    assert!(validate_message(
        &MessageType::Audio,
        Some("caption"),
        None,
        &[attachment("audio/ogg")]
    )
    .is_err());

    // Sticker: requires an ID, rejects text and attachments.
    assert!(validate_message(&MessageType::Sticker, None, Some(5), &[]).is_ok());
    assert!(validate_message(&MessageType::Sticker, None, None, &[]).is_err());
    assert!(validate_message(&MessageType::Sticker, Some("hi"), Some(5), &[]).is_err());
    assert!(validate_message(
        &MessageType::Sticker,
        None,
        Some(5),
        &[attachment("image/png")]
    )
    .is_err());

    // A sticker ID never belongs on another message type.
    assert!(validate_message(&MessageType::Text, Some("hi"), Some(5), &[]).is_err());
}

/// The pre-insert gate keeps a malformed sticker payload out of the database,
/// so it cannot surface as a foreign-key 500 or be accepted by an idempotent
/// retry that never reaches the row-aware rules.
#[test]
fn validate_message_shape_rejects_sticker_payloads_without_loading_rows() {
    assert!(validate_message_shape(&MessageType::Sticker, None, Some(5)).is_ok());
    assert!(validate_message_shape(&MessageType::Sticker, Some("caption"), Some(5)).is_err());
    assert!(validate_message_shape(&MessageType::Sticker, None, None).is_err());
    assert!(validate_message_shape(&MessageType::Text, Some("hi"), Some(5)).is_err());

    // Row-dependent rules stay out of the pre-insert gate.
    assert!(validate_message_shape(&MessageType::Text, None, None).is_ok());
    assert!(validate_message_shape(&MessageType::File, None, None).is_ok());
}

#[test]
fn parse_attachment_ids_preserves_request_order() {
    let raw = vec!["30".to_string(), "10".to_string(), "20".to_string()];

    assert_eq!(parse_attachment_ids(&raw).unwrap(), vec![30, 10, 20]);
}

pub fn message_is_visible_in_thread_scope(message: &Message, thread_root_id: i64) -> bool {
    if !message.is_published {
        return false;
    }

    if message.id == thread_root_id {
        return message.reply_root_id.is_none() && message.has_thread;
    }

    message.reply_root_id == Some(thread_root_id) && message.deleted_at.is_none()
}

#[test]
fn thread_scope_visibility_allows_only_deleted_root_shell_exception() {
    let root_id = 10;
    let deleted_root = message(root_id, |message| {
        message.deleted_at = Some(Utc::now());
        message.has_thread = true;
    });
    let deleted_reply = message(11, |message| {
        message.reply_root_id = Some(root_id);
        message.deleted_at = Some(Utc::now());
    });
    let deleted_non_root = message(12, |message| {
        message.deleted_at = Some(Utc::now());
    });
    let visible_reply = message(13, |message| {
        message.reply_root_id = Some(root_id);
    });

    assert!(message_is_visible_in_thread_scope(&deleted_root, root_id));
    assert!(!message_is_visible_in_thread_scope(&deleted_reply, root_id));
    assert!(!message_is_visible_in_thread_scope(
        &deleted_non_root,
        root_id
    ));
    assert!(message_is_visible_in_thread_scope(&visible_reply, root_id));
}

#[test]
fn message_text_limit_counts_stored_utf8_bytes() {
    let prefix = "文".repeat(21845);
    for suffix in ["", "a", "ab", "😀", "@[uid:5]"] {
        let text = format!("{prefix}{suffix}");
        for result in [
            validate_message_shape(&MessageType::System, Some(&text), None),
            validate_message_shape(&MessageType::Text, Some(&text), None),
            validate_message(&MessageType::Text, Some(&text), None, &[]),
        ] {
            if suffix.len() <= 1 {
                result.unwrap();
            } else {
                assert!(matches!(result, Err(AppError::MessageTooLarge)));
            }
        }
    }
}

#[test]
fn masks_are_a_unique_subset_of_visual_media() {
    use super::parse_spoilered_ids;
    let ids = &[10, 20];
    assert_eq!(
        parse_spoilered_ids(&["20".into()], ids, &MessageType::Text).unwrap(),
        vec![20]
    );
    assert!(parse_spoilered_ids(&["20".into()], ids, &MessageType::File).is_err());
    assert!(parse_spoilered_ids(&["30".into()], ids, &MessageType::Text).is_err());
    assert!(parse_spoilered_ids(&["20".into(), "20".into()], ids, &MessageType::Text).is_err());
}
