use super::*;
use diesel::connection::SimpleConnection;

#[test]
fn thread_read_state_serializes_counters_without_losing_the_cursor() {
    let response = ReadStateResponse {
        last_read_message_id: Some(9_007_199_254_740_993),
        unread_count: 3,
        unread_mentions: 1,
        unread_reactions: 0,
    };
    assert_eq!(
        serde_json::to_value(response).unwrap(),
        serde_json::json!({
            "lastReadMessageId": "9007199254740993", "unreadCount": 3,
            "unreadMentions": 1, "unreadReactions": 0,
        })
    );
}

#[test]
fn thread_authorization_rejects_replies_and_checks_membership_first() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    let result = conn.transaction::<(), diesel::result::Error, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO groups (id, name) VALUES (9876720000, 'thread-auth-test'), (9876720003, 'other-chat');
             INSERT INTO group_membership (chat_id, uid) VALUES (9876720000, 4307), (9876720003, 4307);
             INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at)
                 VALUES (9876720001, 'text', 'thread-auth-root', 4307, 9876720000, NOW());
             INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, reply_root_id)
                 VALUES (9876720002, 'text', 'thread-auth-reply', 4307, 9876720000, NOW(), 9876720001);"
        )?;
        let member = Actor::for_test(4307);
        let outsider = Actor::for_test(4308);
        assert!(authorize_thread_in_chat(conn, 9876720000, 9876720001, &member).is_ok());
        assert!(matches!(authorize_thread_in_chat(conn, 9876720000, 9876720002, &member), Err(AppError::NotFound(_))));
        assert!(matches!(authorize_thread_in_chat(conn, 9876720003, 9876720001, &member), Err(AppError::NotFound(_))));
        for id in [9876720001, 9876720002, 9876720099] {
            assert!(matches!(authorize_thread_in_chat(conn, 9876720000, id, &outsider), Err(AppError::Forbidden(_))));
        }
        conn.batch_execute(
            "INSERT INTO thread_user_states (chat_id, thread_root_id, uid, last_read_message_id)
                VALUES (9876720000, 9876720001, 4307, 9876720001);
             INSERT INTO message_mentions (message_id, mentioned_uid, chat_id, thread_root_id, created_at)
                VALUES (9876720002, 4307, 9876720000, 9876720001, NOW());"
        )?;
        let chat_member = ChatMember::authorize(conn, &member, 9876720000).unwrap();
        let state = load_thread_read_state(conn, &UnreadService::new(), &chat_member, 9876720001).unwrap();
        assert_eq!((state.unread_count, state.unread_mentions, state.unread_reactions), (1, 1, 0));
        assert_eq!(state.last_read_message_id, Some(9876720001));
        assert_eq!(thread_svc::get_thread_last_read_message_id(conn, 9876720000, 9876720001, 4307)?, Some(9876720001));
        Err(diesel::result::Error::RollbackTransaction)
    });
    assert!(matches!(
        result,
        Err(diesel::result::Error::RollbackTransaction)
    ));
}

#[test]
fn subscription_and_member_removal_serialize_in_both_orders() {
    use crate::features::chats::speaking;
    use crate::services::sync_test_support::{backend_pid, wait_for_blocked_writer, SyncFixture};
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut first = fixture.connect();
    first
        .batch_execute(
            "INSERT INTO groups(id,name) VALUES (689,'subscription');
         INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at)
             VALUES (690,689,7,'text','root',now());",
        )
        .unwrap();
    let add = |conn: &mut PgConnection| subscribe(conn, &Actor::for_test(7), 689, 690);
    let remove = |conn: &mut PgConnection| {
        conn.transaction::<_, AppError, _>(|conn| {
            speaking::lock_chat(conn, 689, true)?;
            conn.batch_execute("DELETE FROM group_membership WHERE chat_id=689 AND uid=7")?;
            thread_svc::unsubscribe_user_from_chat(conn, 689, 7)?;
            Ok(())
        })
    };
    for remove_first in [true, false] {
        first
            .batch_execute("INSERT INTO group_membership(chat_id,uid) VALUES(689,7)")
            .unwrap();
        let mut second = fixture.connect();
        let pid = backend_pid(&mut second);
        let writer = first
            .transaction::<_, AppError, _>(|conn| {
                if remove_first {
                    remove(conn)?;
                } else {
                    assert!(add(conn)?);
                }
                let writer = std::thread::spawn(move || {
                    if remove_first {
                        assert!(matches!(add(&mut second), Err(AppError::Forbidden(_))));
                    } else {
                        remove(&mut second).unwrap();
                    }
                });
                wait_for_blocked_writer(conn, pid);
                Ok(writer)
            })
            .unwrap();
        writer.join().unwrap();
        assert!(!thread_svc::get_subscription_state(&mut first, 689, 690, 7)
            .unwrap()
            .is_some_and(|status| status.subscribed));
    }
}
