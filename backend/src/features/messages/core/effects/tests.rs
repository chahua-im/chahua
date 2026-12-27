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
    let mut sticker = super::PushMessagePreviewSticker {
        emoji: Some("🙂".into()),
        name: None,
    };
    assert_eq!(sticker_preview_text(Some(&sticker)), "[Sticker] 🙂");
    sticker.name = Some("微笑".into());
    assert_eq!(sticker_preview_text(Some(&sticker)), "[Sticker] 🙂 微笑");
    sticker.emoji = None;
    assert_eq!(sticker_preview_text(Some(&sticker)), "[Sticker] 微笑");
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
fn personal_mentions_in_code_neither_notify_nor_expand_in_push_text() {
    let mentions = [MentionInfo {
        uid: 7,
        username: Some("Alice".into()),
        avatar_url: None,
        gender: 0,
        user_group: None,
    }];
    for code in [
        "`@[uid:7]`",
        "``a ` @[uid:7]``",
        "```rust\n@[uid:7]\n```",
        "- ```\n  @[uid:7]\n  ```",
        "```\n@[uid:7]",
    ] {
        assert!(extract_mention_uids(code).is_empty(), "{code}");
        assert_eq!(render_push_mentions(code, &mentions, false).0, code);
    }
    let text = "示例 `@[uid:7]` @[uid:7] @[all]\n```\n@[uid:8]\n```\n@[uid:7]";
    assert_eq!(extract_mention_uids(text), [7]);
    let (preview, offsets) = render_push_mentions(text, &mentions, true);
    assert_eq!(
        preview,
        "示例 `@[uid:7]` @Alice @Everyone\n```\n@[uid:8]\n```\n@Alice"
    );
    assert_eq!(offsets, ["示例 `@[uid:7]` @Alice ".encode_utf16().count()]);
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

fn message() -> super::MessageResponse {
    super::MessageResponse {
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
        thread_target_preview: None,
        attachments: Vec::new(),
        reactions: Vec::new(),
        mentions: Vec::new(),
        forwarded_bundle_id: None,
        forwarded_preview: None,
    }
}

#[test]
fn build_push_preview_bundle_uses_typed_invite_preview() {
    let response = message();
    let preview = build_push_preview_bundle(&response);
    assert_eq!(preview.body_preview, Some("sent an invite".to_string()));
    assert_eq!(preview.message_preview.message_type, MessageType::Invite);
    assert_eq!(preview.message_preview.message, None);
}

#[test]
fn membership_announcements_query_only_visible_recipients_once() {
    use crate::models::SystemMessageKind;
    use diesel::{
        connection::{InstrumentationEvent, SimpleConnection},
        prelude::*,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE groups (LIKE public.groups INCLUDING ALL);
         CREATE TEMP TABLE group_membership (LIKE public.group_membership INCLUDING ALL);
         INSERT INTO groups (id, name, membership_message_visibility) VALUES
         (10, 'all', 'members'), (11, 'admins', 'admins'), (12, 'hidden', 'nobody');
         INSERT INTO group_membership (chat_id,uid,role)
         SELECT id,7,'admin' FROM groups;
         INSERT INTO group_membership (chat_id,uid) SELECT id,8 FROM groups;",
    )
    .unwrap();
    let queries = Arc::new(AtomicUsize::new(0));
    let recorded = queries.clone();
    conn.set_instrumentation(move |event: InstrumentationEvent<'_>| {
        if matches!(event, InstrumentationEvent::StartQuery { .. }) {
            recorded.fetch_add(1, Ordering::Relaxed);
        }
    });
    for (chat_id, expected) in [(10, vec![7, 8]), (11, vec![7]), (12, vec![])] {
        let response = super::MessageResponse {
            chat_id,
            message_type: MessageType::System,
            system_kind: Some(SystemMessageKind::MemberJoined),
            message: Some("joined the chat".into()),
            ..message()
        };
        let mut effects =
            super::build_message_side_effects(&mut conn, &response, 7, chat_id, false, true)
                .unwrap();
        assert_eq!(queries.swap(0, Ordering::Relaxed), 1);
        effects.broadcast_uids.sort_unstable();
        assert_eq!(effects.broadcast_uids, expected);
        assert!(effects.notifications.is_empty());
        assert!(effects.push_job.is_none());
    }
}

#[test]
fn push_titles_follow_the_dm_sender_and_preserve_group_names() {
    use diesel::{connection::SimpleConnection, prelude::*};
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, crate::errors::AppError, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO discuz.common_member(uid,username,loginname)
             VALUES (16669601,'Alice','title-a'),(16669602,'Bob','title-b');
             INSERT INTO groups(id,name,kind,dm_uid1,dm_uid2)
             VALUES (987696001,'old A - old B','dm',16669601,16669602),
                    (987696002,'General','group',NULL,NULL);",
        )?;
        for (chat_id, sender, thread, title) in [
            (987696001, 16669601, None, "Alice"),
            (987696001, 16669602, Some(5), "Bob"),
            (987696002, 16669601, None, "General"),
        ] {
            let mut response = message();
            response.sender.uid = sender;
            response.chat_id = chat_id;
            response.reply_root_id = thread;
            response.message_type = MessageType::Text;
            let effects =
                super::build_message_side_effects(conn, &response, sender, chat_id, true, true)?;
            assert_eq!(effects.push_job.unwrap().chat_name, title);
        }
        Ok(())
    });
}
