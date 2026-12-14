use chrono::Utc;

use super::{
    build_push_preview_bundle, extract_mention_uids, render_push_mentions, sticker_preview_text,
};
use crate::{
    features::{identity::dto::users::User, messages::dto::MentionInfo},
    models::MessageType,
};

#[test]
fn sticker_preview_text_includes_emoji_when_available() {
    assert_eq!(sticker_preview_text(Some("🙂")), "[Sticker] 🙂");
    assert_eq!(sticker_preview_text(None), "[Sticker]");
}

#[test]
fn render_mentions_as_text_preserves_cjk_text() {
    let text = "@[uid:7] 你好，世界";
    let mentions = vec![MentionInfo {
        uid: 7,
        username: Some("Alice".to_string()),
        avatar_url: None,
        gender: 0,
        user_group: None,
    }];

    assert_eq!(
        render_push_mentions(text, &mentions, false).0,
        "@Alice 你好，世界"
    );
}

#[test]
fn push_mentions_record_only_active_labels_after_expanding_names_in_utf16() {
    let mentions = [MentionInfo {
        uid: 7,
        username: Some("😀@Everyone".into()),
        avatar_url: None,
        gender: 0,
        user_group: None,
    }];
    let text = "@[uid:7] @[all] `@[all]` @Everyone @[all]";
    let (rendered, offsets) = render_push_mentions(text, &mentions, true);
    assert_eq!(
        rendered,
        "@😀@Everyone @Everyone `@[all]` @Everyone @Everyone"
    );
    assert_eq!(
        offsets,
        [
            "@😀@Everyone ".encode_utf16().count(),
            "@😀@Everyone @Everyone `@[all]` @Everyone "
                .encode_utf16()
                .count(),
        ]
    );
    let (literal, offsets) = render_push_mentions(text, &mentions, false);
    assert_eq!(literal, "@😀@Everyone @[all] `@[all]` @Everyone @[all]");
    assert!(offsets.is_empty());
    let (bounded, offsets) = render_push_mentions(&"@[all]".repeat(1000), &[], true);
    assert_eq!(bounded, "@Everyone".repeat(100) + "…");
    assert_eq!(offsets.len(), 100);
    let (late, offsets) = render_push_mentions(&("😀".repeat(100) + "@[all]"), &[], true);
    assert_eq!(late, "😀".repeat(100) + "…");
    assert!(offsets.is_empty());
}

#[test]
fn extract_mention_uids_keeps_scanning_after_cjk_text() {
    let text = "@[uid:7] 你好 @[uid:8]";
    assert_eq!(extract_mention_uids(text), vec![7, 8]);
}

#[test]
fn render_mentions_as_text_leaves_invalid_tokens_untouched() {
    let text = "@[user:7] 你好";
    let mentions = vec![MentionInfo {
        uid: 7,
        username: Some("Alice".to_string()),
        avatar_url: None,
        gender: 0,
        user_group: None,
    }];

    assert_eq!(render_push_mentions(text, &mentions, false).0, text);
    assert!(extract_mention_uids(text).is_empty());
}

#[test]
fn build_push_preview_bundle_uses_typed_invite_preview() {
    let response = super::MessageResponse {
        pin_target_preview: None,
        audio_pending: false,
        system_kind: None,
        system_links: None,
        forwarded_from: None,
        can_jump_to_original_reply: None,
        id: 1,
        message: Some("abc123".to_string()),
        metadata: None,
        message_type: MessageType::Invite,
        sticker: None,
        reply_root_id: None,
        client_generated_id: "cgid".to_string(),
        sender: User {
            uid: 7,
            avatar_url: None,
            name: Some("Alice".to_string()),
            gender: 0,
            user_group: None,
        },
        chat_id: 10,
        created_at: Utc::now(),
        is_edited: false,
        is_deleted: false,
        has_attachments: false,
        thread_info: None,
        forwarded_thread_reply_count: None,
        reply_to_message: None,
        attachments: Vec::new(),
        reactions: Vec::new(),
        mentions: Vec::new(),
        forwarded_bundle_id: None,
        forwarded_preview: None,
    };

    let preview = build_push_preview_bundle(&response);
    assert_eq!(preview.body_preview, Some("sent an invite".to_string()));
    assert_eq!(preview.message_preview.message_type, MessageType::Invite);
    assert_eq!(preview.message_preview.message, None);
}
