use super::*;
use crate::features::messages::system_messages::with_message;
use diesel::connection::SimpleConnection;

#[test]
fn pin_targets_are_current_visible_and_one_level_deep() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
        conn.batch_execute(
            r#"CREATE TEMP TABLE messages (LIKE public.messages INCLUDING ALL);
            INSERT INTO messages(id, chat_id, reply_root_id, sender_uid, message_type, system_kind,
                                 message, client_generated_id, created_at, is_published) VALUES
                (1, 10, NULL, 1, 'text', NULL, 'root', 'root', now(), true),
                (2, 10, 1, 1, 'text', NULL, 'reply', 'reply', now(), true),
                (3, 10, NULL, 1, 'system', 'member_joined', 'joined', 'member', now(), true),
                (4, 10, NULL, 1, 'text', NULL, 'pending', 'pending', now(), false),
                (5, 10, NULL, 1, 'system', 'message_pinned',
                 '{"text":"pinned","links":{"messageId":"2"}}', 'pin', now(), true);"#,
        )?;
        let template = messages::table
            .find(5)
            .select(Message::as_select())
            .first::<Message>(conn)?;
        let notice = |id, chat_id, root: Option<i64>, target| Message {
            id,
            chat_id,
            reply_root_id: root,
            system_kind: Some(if root.is_some() {
                SystemMessageKind::ThreadMessagePinned
            } else {
                SystemMessageKind::MessageUnpinned
            }),
            message: Some(with_message("pin", target)),
            ..template.clone()
        };
        let notices = [
            notice(10, 10, None, 2),
            notice(11, 10, Some(1), 2),
            notice(12, 10, Some(1), 1),
            notice(13, 20, None, 2),
            notice(14, 10, Some(99), 2),
            notice(15, 10, None, 3),
            notice(16, 10, None, 4),
            notice(17, 10, None, 999),
            notice(18, 10, None, 5),
            Message {
                message: Some("legacy".into()),
                ..notice(19, 10, None, 2)
            },
        ];
        let previews = load_pin_targets(conn, &notices)?;
        assert_eq!(previews.len(), 4);
        assert_eq!(previews[&10].message.as_deref(), Some("reply"));
        assert_eq!(previews[&11].id, 2);
        assert_eq!(previews[&12].id, 1);
        assert_eq!(previews[&18].id, 5);
        assert!(previews[&18].pin_target_preview.is_none());
        diesel::update(messages::table.find(2))
            .set(messages::message.eq("edited"))
            .execute(conn)?;
        assert_eq!(
            load_pin_targets(conn, &notices)?[&11].message.as_deref(),
            Some("edited")
        );
        diesel::update(messages::table.find(2))
            .set(messages::deleted_at.eq(diesel::dsl::now))
            .execute(conn)?;
        let previews = load_pin_targets(conn, &notices)?;
        assert!(!previews.contains_key(&10));
        assert!(!previews.contains_key(&11));
        Ok(())
    });
}

#[test]
fn attachment_preview_map_preserves_order_within_each_message() {
    let map = attachment_preview_map(vec![
        (10, "image/png".into(), "first.png".into()),
        (10, "video/mp4".into(), "second.mp4".into()),
        (20, "text/plain".into(), "notes.txt".into()),
    ]);
    assert_eq!(
        map[&10].iter().map(|a| a.kind.as_str()).collect::<Vec<_>>(),
        ["image/png", "video/mp4"]
    );
    assert_eq!(map[&20][0].file_name.as_deref(), Some("notes.txt"));
}
