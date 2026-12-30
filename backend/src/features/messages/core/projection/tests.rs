use std::collections::HashMap;

use chrono::Utc;
use serde_json::json;

use super::super::fixtures::{attachment_response, sender, sticker_response};
use super::{build_message_preview, redact_deleted_message_response, MessagePreviewInput};
use crate::{
    features::{
        identity::dto::users::User,
        messages::dto::{
            MentionInfo, MessagePreview, MessagePreviewAttachment, MessageResponse,
            ReactionSummary, ThreadInfo,
        },
    },
    models::MessageType,
};

fn audio_preview() -> MessagePreview {
    MessagePreview {
        pin_target_preview: None,
        metadata: None,
        system_kind: None,
        system_links: None,
        forwarded_from_name: None,
        id: 42,
        client_generated_id: "cgid".to_string(),
        created_at: Utc::now(),
        sender: User {
            uid: 7,
            avatar_url: None,
            name: Some("Alice".to_string()),
            gender: 0,
            user_group: None,
        },
        message: Some("voice".to_string()),
        message_type: MessageType::Audio,
        sticker: None,
        attachments: vec![MessagePreviewAttachment {
            kind: "audio/webm".to_string(),
            file_name: None,
        }],
        is_deleted: false,
        mentions: Vec::new(),
    }
}

#[test]
fn serializes_reply_to_message_type_and_camel_case_keys() {
    let value = serde_json::to_value(audio_preview()).expect("serialize reply_to_message");
    assert_eq!(value["clientGeneratedId"], json!("cgid"));
    assert_eq!(value["messageType"], json!("audio"));
    assert_eq!(value["isDeleted"], json!(false));
    assert_eq!(value["attachments"], json!([{"kind": "audio/webm"}]));
    assert!(value.get("message_type").is_none());
}

#[test]
fn deleted_message_response_redaction_preserves_metadata_only() {
    let mut response = MessageResponse {
        pin_target_preview: Some(Box::new(audio_preview())),
        audio_pending: false,
        system_kind: None,
        system_links: Some(crate::features::messages::dto::SystemMessageLinks {
            uid: Some(42),
            message_id: Some(99),
            thread_interval_days: Some(7),
            ..Default::default()
        }),
        forwarded_from: None,
        can_jump_to_original_reply: None,
        id: 10,
        message: Some("secret root".to_string()),
        metadata: Some(
            crate::features::media::link_previews::dto::MessageMetadataResponse {
                mentions_everyone: false,
                link_previews: vec![
                    crate::features::media::link_previews::dto::LinkPreviewResponse {
                        url: "https://example.com/".to_string(),
                        status:
                            crate::features::media::link_previews::dto::LinkPreviewStatus::Ready,
                        expires_at: None,
                        title: Some("secret".to_string()),
                        description: None,
                        image: None,
                    },
                ],
            },
        ),
        message_type: MessageType::Text,
        sticker: Some(sticker_response()),
        reply_root_id: None,
        client_generated_id: "client-10".to_string(),
        sender: sender(),
        chat_id: 1,
        created_at: Utc::now(),
        is_edited: true,
        is_deleted: true,
        has_attachments: true,
        thread_info: Some(ThreadInfo {
            last_reply_at: Some(Utc::now()),
            last_reply: None,
            reply_count: 2,
            activity: None,
        }),
        forwarded_thread_reply_count: Some(12),
        reply_to_message: None,
        thread_target_preview: None,
        attachments: vec![attachment_response()],
        reactions: vec![ReactionSummary {
            emoji: "👍".to_string(),
            count: 1,
            reacted_by_me: Some(true),
            reactors: None,
        }],
        mentions: vec![MentionInfo {
            uid: 9,
            username: Some("Mentioned".to_string()),
            avatar_url: None,
            gender: 0,
            user_group: None,
        }],
        forwarded_bundle_id: None,
        forwarded_preview: None,
    };

    redact_deleted_message_response(&mut response);
    assert!(response.forwarded_thread_reply_count.is_none());

    assert_eq!(response.id, 10);
    assert_eq!(response.client_generated_id, "client-10");
    assert_eq!(response.sender.uid, 7);
    assert!(response.is_edited);
    assert!(response.is_deleted);
    assert_eq!(
        response.thread_info.as_ref().map(|info| info.reply_count),
        Some(2)
    );
    assert_eq!(response.message, None);
    assert!(response.metadata.is_none());
    assert!(response.system_links.is_none());
    assert!(response.pin_target_preview.is_none());
    assert!(response.sticker.is_none());
    assert!(!response.has_attachments);
    assert!(response.attachments.is_empty());
    assert!(response.reactions.is_empty());
    assert!(response.mentions.is_empty());
}

#[test]
fn system_message_previews_decode_storage_and_redact_deleted_links() {
    for deleted_at in [None, Some(Utc::now())] {
        let preview = build_message_preview(
            MessagePreviewInput {
                metadata: None,
                system_kind: Some(crate::models::SystemMessageKind::MemberAdded),
                forwarded_from_name: None,
                id: 10,
                client_generated_id: "system-10".into(),
                created_at: Utc::now(),
                sender: sender(),
                message: Some(crate::features::messages::system_messages::with_user(
                    "added 小花".into(),
                    42,
                )),
                message_type: MessageType::System,
                sticker_id: None,
                attachments: vec![],
                deleted_at,
                mention_source: None,
                mention_uids: None,
            },
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
        );
        assert_eq!(
            preview.system_kind,
            Some(crate::models::SystemMessageKind::MemberAdded)
        );
        assert_eq!(
            serde_json::to_value(&preview).unwrap()["systemKind"],
            "member_added"
        );
        if deleted_at.is_some() {
            assert!(preview.message.is_none());
            assert!(preview.system_links.is_none());
        } else {
            assert_eq!(preview.message.as_deref(), Some("added 小花"));
            assert_eq!(preview.system_links.unwrap().uid, Some(42));
        }
    }
}

#[test]
fn only_single_file_previews_include_a_name() {
    for (message_type, count, include_name) in [
        (MessageType::File, 1, true),
        (MessageType::File, 2, false),
        (MessageType::Text, 1, false),
    ] {
        let preview = build_message_preview(
            MessagePreviewInput {
                metadata: None,
                system_kind: None,
                forwarded_from_name: None,
                id: 10,
                client_generated_id: "client-10".into(),
                created_at: Utc::now(),
                sender: sender(),
                message: None,
                message_type,
                sticker_id: None,
                attachments: vec![
                    MessagePreviewAttachment {
                        kind: "image/png".into(),
                        file_name: Some("plan.png".into()),
                    };
                    count
                ],
                deleted_at: None,
                mention_source: None,
                mention_uids: None,
            },
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
        );
        let attachments = serde_json::to_value(preview.attachments).unwrap();
        let expected = if include_name {
            json!({"kind": "image/png", "fileName": "plan.png"})
        } else {
            json!({"kind": "image/png"})
        };
        assert_eq!(attachments, json!(vec![expected; count]));
    }
}

#[test]
fn build_message_preview_deleted_message_clears_sensitive_data() {
    let sticker_map = HashMap::from([(
        42,
        crate::features::messages::dto::MessagePreviewSticker {
            emoji: Some("🙂".into()),
            name: Some("Smile".into()),
        },
    )]);
    let preview = build_message_preview(
        MessagePreviewInput {
            metadata: Some(
                crate::features::media::link_previews::dto::MessageMetadataResponse {
                    mentions_everyone: false,
                    link_previews: vec![],
                },
            ),
            system_kind: None,
            forwarded_from_name: None,
            id: 10,
            client_generated_id: "client-10".to_string(),
            created_at: Utc::now(),
            sender: sender(),
            message: Some("secret root".to_string()),
            message_type: MessageType::Text,
            sticker_id: Some(42),
            attachments: vec![MessagePreviewAttachment {
                kind: "image/png".to_string(),
                file_name: Some("private.png".into()),
            }],
            deleted_at: Some(Utc::now()),
            mention_source: Some("@mention".to_string()),
            mention_uids: None,
        },
        &sticker_map,
        &HashMap::new(),
        &HashMap::new(),
    );

    assert_eq!(preview.id, 10);
    assert_eq!(preview.client_generated_id, "client-10");
    assert_eq!(preview.sender.uid, 7);
    assert!(preview.is_deleted);
    assert!(preview.metadata.is_none());
    assert_eq!(preview.message, None);
    assert!(preview.sticker.is_none());
    assert!(preview.attachments.is_empty());
    assert!(preview.mentions.is_empty());
}
