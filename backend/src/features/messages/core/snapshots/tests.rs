use std::collections::{HashMap, HashSet};

use chrono::{TimeZone, Utc};
use serde_json::json;

use super::super::{
    bundles::{
        collect_forwarded_bundle_item_uids, forwarded_bundle_item_original_message_id,
        forwarded_bundle_item_response, forwarded_reply_response,
    },
    fixtures::{attachment, attachment_response, message, sticker_response},
};
use super::{
    build_forwarded_bundle_ref_snapshot, build_forwarded_message_snapshot,
    build_forwarded_preview_items, build_forwarded_preview_payload,
};
use crate::{
    errors::AppError,
    features::{
        media::{
            attachments::dto::{AttachmentSnapshot, AttachmentState},
            storage::test_media_store as media_store,
        },
        messages::dto::{
            ForwardedBundlePayloadItem, ForwardedMessageSnapshot, ForwardedReplyResponse,
            ForwardedReplySnapshot, ForwardedStickerSnapshot, ForwardedStickerSnapshotDetails,
            MessagePreviewAttachment,
        },
    },
    models::MessageType,
};

fn forwarded_sticker_snapshot() -> ForwardedStickerSnapshot {
    ForwardedStickerSnapshot {
        id: 1,
        details: Some(ForwardedStickerSnapshotDetails {
            media_id: 2,
            media_storage_key: "stickers/smile.webp".to_owned(),
            emoji: Some("🙂".to_owned()),
            name: Some("smile".into()),

            created_at: Utc.with_ymd_and_hms(2026, 11, 23, 0, 0, 0).unwrap(),
            content_type: "image/webp".to_owned(),
            size: 456,
            width: Some(128),
            height: Some(128),
        }),
    }
}

#[test]
fn unavailable_forwarded_snapshots_project_tombstones_without_source_lookup() {
    let mut attachment = attachment("image/png");
    attachment.id = 3;
    attachment.deleted_at = Some(Utc::now());
    let source = message(10, |_| {});
    assert!(matches!(
        build_forwarded_message_snapshot(
            &source,
            vec![(attachment.clone(), false)],
            &HashMap::new(),
            None,
            None,
        ),
        Err(AppError::BadRequest(
            "Messages with unavailable attachments cannot be forwarded"
        ))
    ));
    let mut snapshot =
        build_forwarded_message_snapshot(&source, Vec::new(), &HashMap::new(), None, None).unwrap();
    snapshot.attachments = vec![
        AttachmentSnapshot {
            spoilered: true,
            id: 3,
        },
        AttachmentSnapshot {
            spoilered: false,
            id: 999,
        },
        AttachmentSnapshot {
            spoilered: false,
            id: 3,
        },
    ];
    let item = ForwardedBundlePayloadItem::MessageSnapshot { snapshot };
    let preview = super::preview_snapshot_from_item(&item, &HashMap::new(), &|id| {
        (id == 3).then(|| MessagePreviewAttachment {
            kind: "image/png".to_owned(),
            file_name: None,
        })
    });
    assert_eq!(
        serde_json::to_value(&preview.attachments).unwrap(),
        json!([{"kind": "image/png"}, {"kind": "image/png"}])
    );
    let mut projected = attachment_response();
    projected.id = 3;
    projected.state = AttachmentState::Unavailable;
    projected.url = "https://media.example/attachments/old.png".into();
    projected.width = Some(320);
    projected.height = Some(240);
    let response = forwarded_bundle_item_response(
        &media_store("https://media.example"),
        &item,
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::from([(3, projected)]),
    );
    assert_eq!(response.attachments.len(), 2);
    assert!(response.attachments[0].spoilered);
    assert!(!response.attachments[1].spoilered);
    assert_eq!(response.attachments[0].state, AttachmentState::Unavailable);
    assert_eq!(
        response.attachments[0].url,
        "https://media.example/attachments/old.png"
    );
    assert_eq!(
        (
            response.attachments[0].width,
            response.attachments[0].height
        ),
        (Some(320), Some(240))
    );
}

#[test]
fn forwarded_sticker_writes_name_and_reads_id_only_records() {
    let source = message(10, |message| {
        message.message_type = MessageType::Sticker;
        message.message = None;
        message.sticker_id = Some(1);
    });
    let snapshot = build_forwarded_message_snapshot(
        &source,
        vec![(attachment("image/png"), false)],
        &HashMap::from([(1, forwarded_sticker_snapshot())]),
        None,
        None,
    )
    .expect("sticker snapshot");

    let value = serde_json::to_value(&snapshot).expect("serialize durable sticker snapshot");
    assert_eq!(
        value["sticker"],
        json!({
            "id": "1",
            "mediaId": "2",
            "mediaStorageKey": "stickers/smile.webp",
            "emoji": "🙂",
            "name": "smile",
            "createdAt": "2026-11-23T00:00:00Z",
            "contentType": "image/webp",
            "size": 456,
            "width": 128,
            "height": 128,
        })
    );
    let restored: ForwardedMessageSnapshot = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(restored).unwrap(), value);
    let mut reference = value.clone();
    reference["sticker"] = json!({ "id": "1" });
    let restored: ForwardedMessageSnapshot = serde_json::from_value(reference).unwrap();
    let sticker = restored.sticker.as_ref().unwrap();
    assert_eq!(sticker.id, 1);
    assert!(sticker.details.is_none());
    let mut current = sticker_response();
    current.emoji = Some("🎉".to_owned());
    let preview = super::preview_snapshot_from_item(
        &ForwardedBundlePayloadItem::MessageSnapshot { snapshot: restored },
        &HashMap::from([(1, current)]),
        &|_| None,
    );
    let sticker = preview.sticker.unwrap();
    assert_eq!(sticker.emoji.as_deref(), Some("🎉"));
    assert_eq!(sticker.name, Some("smile".into()));
    assert!(value["reply"].is_null());
    assert_eq!(value["attachments"], json!([{"id": "1"}]));
}

#[test]
fn link_preview_forward_snapshot_is_immutable_and_projects_current_media() {
    let mut source = message(10, |message| {
        message.metadata = Some(json!({"linkPreviews": [
            {"url":"https://ready.example/", "status":"ready", "title":"Original",
             "image":{"storageKey":"link-previews/image.webp","width":32,"height":24}},
            {"url":"https://pending.example/", "status":"pending", "expiresAt":"2030-01-01T00:00:00Z"}
        ]}));
    });
    let snapshot =
        build_forwarded_message_snapshot(&source, Vec::new(), &HashMap::new(), None, None).unwrap();
    source.metadata = None;
    source.message = None;
    let mut old = serde_json::to_value(&snapshot).unwrap();
    old.as_object_mut().unwrap().remove("metadata");
    let legacy: ForwardedMessageSnapshot = serde_json::from_value(old).unwrap();
    assert!(legacy.metadata.is_none());
    let item = ForwardedBundlePayloadItem::MessageSnapshot { snapshot };
    let response = forwarded_bundle_item_response(
        &media_store("https://new.example"),
        &item,
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
    );
    let metadata = response.metadata.unwrap();
    assert_eq!(metadata.link_previews.len(), 1);
    assert_eq!(metadata.link_previews[0].title.as_deref(), Some("Original"));
    assert_eq!(
        metadata.link_previews[0].image.as_ref().unwrap().url,
        "https://new.example/link-previews/image.webp"
    );
    assert!(metadata.link_previews[0].expires_at.is_none());
}

#[test]
fn old_redacted_reply_contains_no_recoverable_preview() {
    let reply: ForwardedReplySnapshot =
        serde_json::from_value(json!({"kind": "redacted"})).unwrap();
    assert!(matches!(
        reply,
        ForwardedReplySnapshot::External { preview: None }
    ));
}

#[test]
fn forwarded_bundle_ref_rejects_missing_source_bundle_preview() {
    let source = message(1, |message| {
        message.message_type = MessageType::Forwarded;
        message.forwarded_bundle_id = Some(100);
    });

    assert!(matches!(
        build_forwarded_bundle_ref_snapshot(&source, &HashMap::new(), None, None),
        Err(AppError::BadRequest("Forwarded source bundle not found"))
    ));
}

#[test]
fn forwarded_internal_reply_preview_comes_from_selected_snapshot() {
    let source = ForwardedBundlePayloadItem::MessageSnapshot {
        snapshot: ForwardedMessageSnapshot {
            forwarded_thread_reply_count: None,
            original_message_id: 1,
            original_chat_id: 20,
            message: Some("source".to_string()),
            message_type: MessageType::Text,
            sender_uid: 7,
            original_created_at: Utc::now(),
            sticker: None,
            reply: Some(ForwardedReplySnapshot::Internal {
                original_message_id: 2,
            }),
            attachments: Vec::new(),
            metadata: None,
            mention_uids: Vec::new(),
        },
    };
    let target = ForwardedBundlePayloadItem::MessageSnapshot {
        snapshot: ForwardedMessageSnapshot {
            forwarded_thread_reply_count: None,
            original_message_id: 2,
            original_chat_id: 20,
            message: Some("captured target".to_string()),
            message_type: MessageType::Text,
            sender_uid: 8,
            original_created_at: Utc::now(),
            sticker: None,
            reply: None,
            attachments: vec![
                AttachmentSnapshot {
                    spoilered: false,
                    id: 3,
                },
                AttachmentSnapshot {
                    spoilered: false,
                    id: 999,
                },
            ],
            metadata: None,
            mention_uids: Vec::new(),
        },
    };
    let items = [source, target];
    let items_by_original_message_id = items
        .iter()
        .map(|item| (forwarded_bundle_item_original_message_id(item), item))
        .collect();
    let mut attachment = attachment_response();
    attachment.id = 3;
    let reply = match &items[0] {
        ForwardedBundlePayloadItem::MessageSnapshot { snapshot } => forwarded_reply_response(
            snapshot.reply.as_ref(),
            &items_by_original_message_id,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::from([(3, attachment)]),
        ),
        ForwardedBundlePayloadItem::ForwardedBundleRef { .. } => unreachable!(),
    };

    assert!(matches!(
        reply,
        Some(ForwardedReplyResponse::Internal {
            original_message_id: 2,
            preview,
        }) if preview.message.as_deref() == Some("captured target")
            && preview.attachments.len() == 1
            && preview.attachments[0].kind == "image/png"
    ));
}

#[test]
fn forwarded_preview_items_are_compact_and_limited() {
    let item = |id, sender_uid, mention_uids, reply| ForwardedBundlePayloadItem::MessageSnapshot {
        snapshot: ForwardedMessageSnapshot {
            forwarded_thread_reply_count: (id == 1).then_some(12),
            original_message_id: id,
            original_chat_id: 20,
            message: Some(format!("message {id}")),
            message_type: MessageType::Text,
            sender_uid,
            original_created_at: Utc::now(),
            sticker: Some(forwarded_sticker_snapshot()),
            reply,
            attachments: vec![AttachmentSnapshot {
                spoilered: false,
                id: id * 10,
            }],
            metadata: None,
            mention_uids,
        },
    };
    let items = vec![
        item(
            1,
            6,
            vec![7],
            Some(ForwardedReplySnapshot::Internal {
                original_message_id: 4,
            }),
        ),
        item(2, 10, Vec::new(), None),
        item(3, 11, Vec::new(), None),
        item(4, 12, Vec::new(), None),
    ];

    let preview_items =
        build_forwarded_preview_items(&items, &HashMap::from([(10, "image/png".to_owned())]));
    let preview = build_forwarded_preview_payload(&preview_items).expect("preview serialization");
    assert_eq!(
        preview.as_array().map(Vec::len),
        Some(super::FORWARDED_PREVIEW_LIMIT)
    );
    assert_eq!(preview[0]["mentionUids"], json!([7]));
    assert_eq!(preview[0]["forwardedThreadReplyCount"], json!(12));
    assert!(preview[1].get("forwardedThreadReplyCount").is_none());
    assert_eq!(preview[0]["attachments"], json!([{ "kind": "image/png" }]));
    let restored: Vec<super::ForwardedMessagePreviewSnapshot> =
        serde_json::from_value(preview.clone()).unwrap();
    assert_eq!(serde_json::to_value(restored).unwrap(), preview);
    assert_eq!(
        preview[0]["sticker"],
        json!({ "emoji": "🙂", "name": "smile" })
    );
    assert!(preview[0].get("reply").is_none());
    assert!(!preview.to_string().contains("private/storage-key"));
    assert!(!preview.to_string().contains("private.png"));

    let mut uids = HashSet::new();
    collect_forwarded_bundle_item_uids(&items, &mut uids);
    assert!(uids.is_superset(&HashSet::from([6, 7, 10, 11, 12])));
}
