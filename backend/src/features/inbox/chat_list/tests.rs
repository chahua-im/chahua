use super::*;
use crate::features::{
    identity::avatars::AvatarService, messages::message_previews::load_message_previews,
};
use diesel::connection::SimpleConnection;

#[test]
fn last_message_previews_preserve_display_data_and_redact_deleted_content() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
        conn.batch_execute(
            "CREATE TEMP TABLE messages (LIKE public.messages INCLUDING ALL);
             CREATE TEMP TABLE attachments (LIKE public.attachments INCLUDING ALL);
             CREATE TEMP TABLE message_attachments (LIKE public.message_attachments INCLUDING ALL);
             CREATE TEMP TABLE stickers (LIKE public.stickers INCLUDING ALL);
             INSERT INTO discuz.common_member(uid, username, loginname) VALUES
               (16665900, 'preview-sender', 'preview-sender'),
               (16665901, 'preview-mention', 'preview-mention'),
               (16665902, 'preview-origin', 'preview-origin');
             INSERT INTO stickers(id, media_id, emoji, name) VALUES (77, 88, '🍵', 'Tea');
             INSERT INTO messages(id, chat_id, sender_uid, message_type, system_kind, message,
                                  client_generated_id, created_at) VALUES
               (1, 99, 16665902, 'text', NULL, 'origin @[uid:16665902]', 'preview-origin', NOW()),
               (10, 10, 16665900, 'text', NULL, 'hello @[uid:16665901] @[uid:16665901]', 'preview-text', NOW()),
               (11, 11, 16665900, 'sticker', NULL, NULL, 'preview-sticker', NOW()),
               (12, 12, 16665900, 'text', NULL, 'forwarded text', 'preview-forward', NOW()),
               (13, 13, 16665900, 'system', 'member_joined', '{\"text\":\"member joined\",\"links\":{\"uid\":16665901}}', 'preview-system', NOW()),
               (14, 14, 16665900, 'text', NULL, 'secret @[uid:16665902]', 'preview-deleted', NOW());
             UPDATE messages SET forwarded_from_message_id = 1 WHERE id IN (11, 12, 14);
             UPDATE messages SET sticker_id = 77 WHERE id IN (11, 14);
             UPDATE stickers SET emoji = '🙂', name = 'Smile' WHERE id = 77;
             UPDATE messages SET has_attachments = true WHERE id IN (10, 14);
             UPDATE messages SET deleted_at = NOW() WHERE id = 14;
             INSERT INTO attachments(id, kind, external_reference, size,
                                     created_at, deleted_at) VALUES
               (100, 'image/png', 'second', 1, NOW(), NULL),
               (101, 'image/jpeg', 'first', 1, NOW(), NULL),
               (102, 'image/gif', 'removed', 1, NOW(), NOW()),
               (103, 'application/pdf', 'secret', 1, NOW(), NULL);
             INSERT INTO message_attachments(message_id, attachment_id, position) VALUES
               (10, 101, 0), (10, 102, 1), (10, 100, 2), (14, 103, 0);",
        )?;
        let messages = messages::table
            .filter(messages::id.between(10, 14))
            .select(Message::as_select())
            .load(conn)?;
        let avatars = AvatarService::new(
            None,
            std::sync::Arc::new(crate::features::identity::avatars::AvatarMetrics::new(
                &prometheus::Registry::new(),
            )),
        );
        let previews = load_message_previews(conn, messages, Some(&avatars), |m| m.chat_id);
        let text = &previews[&10];
        assert_eq!(text.sender.name.as_deref(), Some("preview-sender"));
        assert_eq!(text.message.as_deref(), Some("hello @[uid:16665901] @[uid:16665901]"));
        assert_eq!(text.mentions.iter().map(|mention| (mention.uid, mention.username.as_deref())).collect::<Vec<_>>(),
                   [(16665901, Some("preview-mention"))]);
        assert_eq!(text.attachments.iter().map(|attachment| attachment.kind.as_str()).collect::<Vec<_>>(),
                   ["image/jpeg", "image/gif", "image/png"]);
        let sticker = &previews[&11];
        assert_eq!(sticker.sticker.as_ref().unwrap().emoji.as_deref(), Some("🙂"));
        assert_eq!(sticker.sticker.as_ref().unwrap().name,Some("Smile".into()));
        assert!(sticker.forwarded_from_name.is_none());
        let forwarded = &previews[&12];
        assert_eq!(forwarded.forwarded_from_name.as_deref(), Some("preview-origin"));
        assert!(forwarded.mentions.is_empty());
        let system = &previews[&13];
        assert_eq!(system.message.as_deref(), Some("member joined"));
        assert_eq!(system.system_links.as_ref().unwrap().uid, Some(16665901));
        let deleted = &previews[&14];
        assert!(deleted.is_deleted);
        assert_eq!(deleted.sender.name.as_deref(), Some("preview-sender"));
        assert!(deleted.message.is_none());
        assert!(deleted.sticker.is_none());
        assert!(deleted.attachments.is_empty());
        assert!(deleted.mentions.is_empty());
        assert!(deleted.forwarded_from_name.is_none());
        assert!(deleted.system_links.is_none());
        Ok(())
    });
}

#[test]
fn joined_at_and_ordinary_messages_order_pages_independently_of_previews() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
        conn.batch_execute("INSERT INTO groups(id, name) VALUES
            (987665201, 'A'), (987665202, 'B'), (987665203, 'hidden'),
            (987665204, 'empty'), (987665205, 'same-time'), (987665206, 'archived'),
            (987665207, 'not-a-member');
            INSERT INTO media(id, content_type, storage_key, size, created_at, purpose, deleted_at) VALUES
              (987665401, 'image/png', 'avatars/live.png', 1, NOW(), 'avatar', NULL),
              (987665402, 'image/png', 'avatars/deleted.png', 1, NOW(), 'avatar', NOW());
            UPDATE groups SET avatar_image_id = 987665401 WHERE id = 987665201;
            UPDATE groups SET avatar_image_id = 987665402 WHERE id = 987665204;
            INSERT INTO group_membership(chat_id, uid, archived, joined_at)
              SELECT id, 987665200, id = 987665206, CASE id
                WHEN 987665203 THEN TIMESTAMPTZ '2026-10-24 12:30Z'
                WHEN 987665201 THEN TIMESTAMPTZ '2026-10-24 11:30Z'
                ELSE TIMESTAMPTZ '2026-10-24 09:00Z' END FROM groups
              WHERE id BETWEEN 987665201 AND 987665206;
            INSERT INTO messages(id, chat_id, sender_uid, client_generated_id, message_type, system_kind, message, created_at) VALUES
              (987665301, 987665201, 1717, 'visible-A', 'text', NULL, 'A', '2026-10-24 10:00Z'),
              (987665302, 987665201, 1717, 'hidden-A', 'system', 'member_joined', 'joined', '2026-10-24 12:00Z'),
              (987665303, 987665202, 1717, 'visible-B', 'text', NULL, 'B', '2026-10-24 11:00Z'),
              (987665304, 987665203, 1717, 'hidden-only', 'system', 'member_left', 'left', '2026-10-24 13:00Z'),
              (987665305, 987665205, 1717, 'same-time', 'text', NULL, 'C', '2026-10-24 11:00Z'),
              (987665306, 987665206, 1717, 'archived', 'text', NULL, 'D', '2026-10-24 14:00Z');
            INSERT INTO group_membership(chat_id, uid, joined_at)
              SELECT id, 987665199, '2026-10-24 09:00Z' FROM groups WHERE id BETWEEN 987665201 AND 987665203;")?;
        for id in 987665201..=987665206 {
            crate::features::chats::chat::recalculate_group_last_message(conn, id, None).unwrap();
        }
        let existing = load_chat_page(conn, 987665199, false, None, None, 3)?;
        assert_eq!(existing.iter().map(|r| r.chat_id).collect::<Vec<_>>(), [987665202, 987665201, 987665203]);
        assert_eq!(existing[1].last_message.as_ref().unwrap().id, 987665301);
        assert_eq!(existing[1].last_message_at, "2026-10-24T10:00:00Z".parse::<DateTime<Utc>>().unwrap());
        let uid = 987665200;
        let first = load_chat_page(conn, uid, false, None, None, 2)?;
        assert_eq!(first.iter().map(|r| r.chat_id).collect::<Vec<_>>(), [987665203, 987665201]);
        assert!(first[0].last_message_at == first[0].joined_at && first[0].last_message.is_none());
        assert_eq!(first[1].avatar_key.as_deref(), Some("avatars/live.png"));
        let preview = first[1].last_message.as_ref().unwrap();
        assert_eq!(preview.id, 987665301);
        assert!(first[1].last_message_at > preview.created_at);
        let second = load_chat_page(conn, uid, false, None, Some(first[1].chat_id), 1)?;
        assert_eq!(second[0].chat_id, 987665205);
        let tail = load_chat_page(conn, uid, false, None, Some(second[0].chat_id), 2)?;
        assert_eq!(tail.iter().map(|r| r.chat_id).collect::<Vec<_>>(), [987665202, 987665204]);
        assert!(tail[1].avatar_key.is_none() && tail[1].last_message_at == tail[1].joined_at);
        assert!(load_chat_page(conn, uid, false, None, Some(987665204), 2)?.is_empty());
        assert!(load_chat_page(conn, uid, false, None, Some(987665207), 2)?.is_empty());
        let archived = load_chat_page(conn, uid, true, None, None, 10)?;
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0].chat_id, 987665206);
        let selected = load_chat_rows_by_ids(conn, uid, &[987665201, 987665206, 987665207])?;
        assert_eq!(selected.len(), 2);
        let active = &selected.iter().find(|row| row.row.chat_id == 987665201).unwrap().row;
        assert_eq!(active.last_message.as_ref().unwrap().id, 987665301);
        assert!(selected.iter().find(|row| row.row.chat_id == 987665206).unwrap().row.archived);
        assert!(load_chat_rows_by_ids(conn, uid, &[])?.is_empty());
        conn.batch_execute("INSERT INTO messages(id, chat_id, sender_uid, client_generated_id, message_type, system_kind, created_at)
            VALUES (987665308, 987665201, 1717, 'later-hidden', 'system', 'member_added', '2026-10-24 15:00Z');")?;
        crate::features::chats::chat::recalculate_group_last_message(conn, 987665201, None).unwrap();
        let next = load_chat_page(conn, uid, false, None, None, 1)?;
        assert_eq!(next[0].chat_id, 987665203);
        conn.batch_execute("UPDATE group_membership SET joined_at = '2026-10-24 16:00Z' WHERE chat_id=987665201 AND uid=987665200;")?;
        let rejoined = load_chat_page(conn, uid, false, None, None, 1)?;
        assert_eq!(rejoined[0].chat_id, 987665201);
        assert_eq!(rejoined[0].last_message.as_ref().unwrap().id, 987665301);
        assert_eq!(rejoined[0].last_message_at, rejoined[0].joined_at);
        assert!(crate::features::identity::user::load_chat_settings(conn, uid)?.show_membership_messages);
        crate::features::identity::user::save_chat_settings(conn, uid, crate::features::identity::dto::users::UpdateChatSettings { show_membership_messages: Some(false), ..Default::default() })?;
        assert!(!crate::features::identity::user::load_chat_settings(conn, uid)?.show_membership_messages);
        Ok(())
    });
}
