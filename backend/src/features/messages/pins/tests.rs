use super::{message_belongs_to_thread, PinScope};

#[test]
fn chat_scope_has_no_thread_root() {
    assert_eq!(PinScope::Chat.thread_root_id(), None);
    assert_eq!(
        PinScope::Thread { thread_root_id: 7 }.thread_root_id(),
        Some(7)
    );
}

#[test]
fn thread_root_itself_belongs_to_its_thread() {
    assert!(message_belongs_to_thread(7, None, 7));
}

#[test]
fn thread_reply_belongs_to_its_thread() {
    assert!(message_belongs_to_thread(9, Some(7), 7));
}

#[test]
fn reply_in_another_thread_does_not_belong() {
    assert!(!message_belongs_to_thread(9, Some(8), 7));
}

#[test]
fn unrelated_top_level_message_does_not_belong() {
    assert!(!message_belongs_to_thread(9, None, 7));
}

#[test]
fn order_accepts_any_permutation_of_the_current_pins() {
    let validate = |ids: &[i64]| super::validate_pin_ids([1, 2, 3].into_iter(), ids);
    assert!(validate(&[3, 1, 2]).is_ok());
    assert!(validate(&[2, 3, 1]).is_ok());
    for ids in [vec![3, 1], vec![3, 1, 1], vec![3, 1, 4], vec![3, 1, 2, 4]] {
        assert!(validate(&ids).is_err());
    }
}

#[tokio::test]
async fn reorder_waits_for_moderation_before_checking_the_role() {
    use super::{AppError, ReorderPinsBody};
    use crate::features::{authorization::Actor, chats::speaking};
    use diesel::{connection::SimpleConnection, prelude::*};

    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    conn.batch_execute(
        "SET lock_timeout = '150ms';
         INSERT INTO groups(id, name) VALUES (88210, 'moderated');
         INSERT INTO group_membership(chat_id, uid, role) VALUES (88210, 1, 'member')",
    )
    .unwrap();
    let mut moderator =
        PgConnection::establish(&std::env::var("WETTY_TEST_DATABASE_URL").unwrap()).unwrap();
    moderator.begin_test_transaction().unwrap();
    speaking::lock_chat(&mut moderator, 88210, true).unwrap();
    let mut reorder = || {
        services.messages.reorder_pins(
            &Actor::for_test(1),
            88210,
            None,
            ReorderPinsBody {
                pin_ids: vec![10, 11],
            },
            &mut conn,
        )
    };
    // An early role lookup would return Forbidden even while moderation holds the lock.
    assert!(matches!(reorder(), Err(AppError::DbQuery(_))));
    drop(moderator);
    assert!(matches!(
        reorder(),
        Err(AppError::Forbidden("Admin role required"))
    ));
}

#[test]
fn database_reordering_is_scoped_and_keeps_pin_timestamps() {
    use super::{save_order, AppError, ReorderPinsBody};
    use crate::schema::pinned_messages as p;
    use diesel::{connection::SimpleConnection, prelude::*};
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<(), AppError, _>(|conn| {
        conn.batch_execute("
            INSERT INTO groups(id,name) VALUES (88200,'pin-order');
            INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,is_published)
            SELECT i,88200,1,'text',i::text,now(),true FROM generate_series(88201,88204) AS i;
            UPDATE messages SET deleted_at = now() WHERE id=88204;
            INSERT INTO pinned_messages(id, chat_id, message_id, pinned_by, pinned_at, thread_root_id)
            VALUES (10,88200,88202,1,'2026-01-01',NULL),
                   (11,88200,88201,1,'2026-01-02',NULL),
                   (12,88200,88201,1,'2026-01-03',88201),
                   (13,88200,88204,1,'2026-01-04',NULL);")?;
        let timestamps = |conn:&mut PgConnection| p::table.filter(p::chat_id.eq(88200)).order(p::id)
            .select(p::pinned_at).load::<chrono::DateTime<chrono::Utc>>(conn);
        let before = timestamps(conn)?;
        let first = ReorderPinsBody { pin_ids: vec![10, 11] };
        let last = ReorderPinsBody { pin_ids: vec![11, 10] };
        save_order(conn, 88200, PinScope::Chat, &first)?;
        assert_eq!(p::table.find(10_i64).select(p::sort_order).first::<i32>(conn)?, 1);
        save_order(conn, 88200, PinScope::Chat, &last)?;
        assert_eq!(timestamps(conn)?, before);
        conn.batch_execute("INSERT INTO pinned_messages(id,chat_id,message_id,pinned_by) VALUES(14,88200,88203,1)")?;
        assert!(matches!(save_order(conn, 88200, PinScope::Chat, &first), Err(AppError::Conflict(_))));
        let actual = p::table.filter(p::chat_id.eq(88200)).order(p::id)
            .select((p::id, p::sort_order)).load::<(i64, i32)>(conn)?;
        assert_eq!(actual, vec![(10, 2), (11, 1), (12, 0), (13, 0), (14, 0)]);
        Ok(())
    });
}

#[tokio::test]
async fn system_notices_cannot_be_pinned_and_cleanup_only_removes_their_pins() {
    use super::AppError;
    use crate::features::authorization::Actor;
    use crate::features::messages::dto::pins::CreatePinBody;
    use crate::schema::{messages, pinned_messages};
    use diesel::{connection::SimpleConnection, prelude::*};

    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    conn.batch_execute(
        "INSERT INTO groups(id, name) VALUES (88220, 'pin targets');
         INSERT INTO group_membership(chat_id, uid, role) VALUES (88220, 1, 'admin');
         INSERT INTO messages(id, chat_id, sender_uid, message_type, system_kind,
                              client_generated_id, created_at, is_published)
         VALUES (88221,88220,1,'text',NULL,'root',now(),true),
                (88222,88220,1,'system','message_pinned','notice',now(),true);
         INSERT INTO messages(id, chat_id, sender_uid, message_type, system_kind,
                              client_generated_id, created_at, is_published, reply_root_id)
         VALUES (88223,88220,1,'system','thread_message_pinned','thread-notice',now(),true,88221);",
    )
    .unwrap();
    let actor = Actor::for_test(1);
    let api = &services.messages;
    assert!(matches!(
        api.create_pin(
            &actor,
            88220,
            CreatePinBody { message_id: 88222 },
            &mut conn,
            &services.metrics
        )
        .await,
        Err(AppError::BadRequest("Cannot pin system messages"))
    ));
    assert!(matches!(
        api.create_thread_pin(
            &actor,
            88220,
            88221,
            CreatePinBody { message_id: 88223 },
            &mut conn,
            &services.metrics
        )
        .await,
        Err(AppError::BadRequest("Cannot pin system messages"))
    ));

    conn.batch_execute(
        "INSERT INTO pinned_messages(id, chat_id, message_id, pinned_by, thread_root_id)
         VALUES (88224,88220,88221,1,NULL), (88225,88220,88222,1,NULL), (88226,88220,88223,1,88221)",
    ).unwrap();
    assert_eq!(
        super::visible_targets(&[88221, 88222, 88223])
            .select(messages::id)
            .load::<i64>(&mut conn)
            .unwrap(),
        [88221]
    );
    conn.batch_execute(include_str!(
        "../../../../migrations/2026-12-25-070941-0000_remove_system_message_pins/up.sql"
    ))
    .unwrap();
    assert_eq!(
        pinned_messages::table
            .filter(pinned_messages::chat_id.eq(88220))
            .select(pinned_messages::id)
            .load::<i64>(&mut conn)
            .unwrap(),
        [88224]
    );
    assert_eq!(
        messages::table
            .filter(messages::chat_id.eq(88220))
            .count()
            .get_result::<i64>(&mut conn)
            .unwrap(),
        3
    );
}
