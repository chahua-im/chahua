use crate::{constants::MAX_UNREAD_COUNT, features::inbox::unread::UnreadService};

#[test]
fn hidden_membership_unreads_and_read_advancement_preserve_visible_messages() {
    use super::*;
    use crate::features::{
        identity::dto::users::UpdateChatSettings,
        inbox::{
            aggregation::app_badges,
            unread::progress::{apply_chat_read, mark_chat_as_read},
        },
    };
    use diesel::connection::SimpleConnection;
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
        let uid = 987669100;
        let other = uid + 1;
        let chat = 987669200;
        conn.batch_execute("INSERT INTO groups(id, name) VALUES (987669200, 'visible-read');
            INSERT INTO group_membership(chat_id, uid, last_read_message_id, mute_override)
                VALUES (987669200, 987669100, 987669300, false), (987669200, 987669101, 987669300, false);
            INSERT INTO messages(id, chat_id, sender_uid, client_generated_id, message_type, system_kind, created_at)
                VALUES (987669300, 987669200, 1717, 'baseline', 'text', NULL, NOW()),
                       (987669301, 987669200, 1717, 'hidden-1', 'system', 'member_joined', NOW()),
                       (987669302, 987669200, 1717, 'unread-visible', 'text', NULL, NOW()),
                       (987669303, 987669200, 1717, 'hidden-2', 'system', 'member_removed', NOW()),
                       (987669304, 987669200, 1717, 'unread-unknown', 'system', 'unknown', NOW());
            INSERT INTO messages(id, chat_id, sender_uid, client_generated_id, message_type, system_kind, created_at)
                SELECT 987669304 + n, 987669200, 1717, 'tail-' || n, 'system', 'member_left', NOW()
                FROM generate_series(1, 1200) n;")?;
        crate::features::identity::user::save_chat_settings(conn, uid, UpdateChatSettings {show_membership_messages: Some(false), ..Default::default()})?;
        let unread = UnreadService::new();
        assert_eq!(unread.count_chat_unread(conn, uid, chat, Some(987669300))?, 2);
        assert_eq!(unread.count_chat_unread(conn, other, chat, Some(987669300))?, 1000);
        let counts = app_badges(conn, &[uid, other])?;
        assert_eq!(counts[&uid], 1);
        assert_eq!(counts[&other], 1);
        for user in [uid, other] {
            crate::features::identity::user::save_chat_settings(conn, user, UpdateChatSettings {show_unread_message_count: Some(true), ..Default::default()})?;
        }
        let counts = app_badges(conn, &[uid, other])?;
        assert_eq!(counts[&uid], 2);
        assert_eq!(counts[&other], 1000);
        assert_eq!(unread.count_user_unread_summary(conn, uid)?.unread_count, 2);
        let read = |conn: &mut PgConnection, message_id| -> QueryResult<_> {
            let current = get_chat_last_read_message_id(conn, chat, uid)?;
            let (cursor, _) = apply_chat_read(conn, chat, uid, message_id, current)?;
            Ok((cursor, unread.count_chat_unread(conn, uid, chat, cursor)?))
        };
        // Reading the old boundary may skip 301, but never the unseen normal message 302.
        assert_eq!(read(conn, 987669300)?, (Some(987669301), 2));
        // Reading 302 skips 303 and stops at the unknown (visible) system event.
        assert_eq!(read(conn, 987669302)?, (Some(987669303), 1));
        assert_eq!(read(conn, 987669304)?, (Some(987670504), 0));
        let (cursor, _) = read(conn, 987669300)?;
        assert_eq!(cursor, Some(987670504));
        // Re-enabling cannot resurrect unread events already covered by the saved cursor.
        crate::features::identity::user::save_chat_settings(conn, uid, UpdateChatSettings {show_membership_messages: Some(true), ..Default::default()})?;
        assert_eq!(unread.count_chat_unread(conn, uid, chat, cursor)?, 0);
        mark_chat_as_read(conn, chat, other, 987669302)?;
        assert_eq!(get_chat_last_read_message_id(conn, chat, other)?, Some(987669302));
        // The account switch applies to group main scopes only, never DMs.
        crate::features::identity::user::save_chat_settings(conn, uid, UpdateChatSettings {show_membership_messages: Some(false), ..Default::default()})?;
        conn.batch_execute("UPDATE groups SET kind='dm', dm_uid1=987669100, dm_uid2=987669101 WHERE id=987669200;
            UPDATE group_membership SET last_read_message_id=987669300 WHERE chat_id=987669200 AND uid=987669100;")?;
        assert_eq!(unread.count_chat_unread(conn, uid, chat, Some(987669300))?, 1000);
        mark_chat_as_read(conn, chat, uid, 987669300)?;
        assert_eq!(get_chat_last_read_message_id(conn, chat, uid)?, Some(987669300));
        Ok(())
    });
}

#[test]
fn unread_count_cap_matches_display_overflow_boundary() {
    assert_eq!(MAX_UNREAD_COUNT, 1000);
}
