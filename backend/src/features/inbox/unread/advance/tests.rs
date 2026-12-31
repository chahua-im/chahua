use super::*;
use crate::{
    features::{
        authorization::Actor,
        inbox::{
            dto::chats::{MarkAsReadBody, MarkAsUnreadBody},
            InboxApi,
        },
        messages::dto::threads::MarkThreadReadBody,
    },
    metrics::Metrics,
    schema::list_sync_account,
    services::{
        events::ServerWsMessage, sync_test_support::SyncFixture,
        ws_registry::ConnectionCapabilities,
    },
};
use diesel::connection::SimpleConnection;

fn head(conn: &mut PgConnection) -> i64 {
    list_sync_account::table
        .find(1)
        .select(list_sync_account::head)
        .first(conn)
        .unwrap()
}

#[test]
fn compact_chat_advance_ignores_system_messages_after_the_read_target() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) VALUES (10,'chat');
         INSERT INTO group_membership(chat_id,uid) VALUES (10,1);
         INSERT INTO user_extra(uid,first_seen_at,last_seen_at,show_membership_messages)
         VALUES (1,now(),now(),false);
         INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,
                              reply_root_id,system_kind,deleted_at,is_published,has_thread) VALUES
           (100,10,2,'text','100',now(),NULL,NULL,NULL,true,true),
           (101,10,2,'system','101',now(),NULL,'member_joined',NULL,true,false),
           (102,10,2,'text','102',now(),NULL,NULL,NULL,true,false),
           (103,10,2,'text','103',now(),NULL,NULL,now(),true,false),
           (104,10,2,'text','104',now(),NULL,NULL,NULL,false,false),
           (105,10,2,'system','105',now(),NULL,'member_left',NULL,true,false),
           (106,10,2,'text','106',now(),100,NULL,NULL,true,false),
           (108,10,2,'system','108',now(),NULL,'message_pinned',NULL,true,false);
         COMMIT;",
    )
    .unwrap();
    let inbox = InboxApi::for_tests(&Metrics::new());
    let (_, mut events) = inbox.ws_registry.register_with_capabilities(
        1,
        "test".into(),
        ConnectionCapabilities {
            unread_sync: true,
            message_sync: false,
        },
    );
    while events.try_recv().is_ok() {}
    let advance = |conn: &mut PgConnection, uid, message_id| {
        inbox.advance_read(
            conn,
            &Actor::for_test(uid),
            AdvanceReadRequest {
                chat_id: 10,
                thread_id: None,
                message_id,
            },
        )
    };
    let initial = head(&mut conn);
    assert!(matches!(
        advance(&mut conn, 2, 104),
        Err(AppError::Forbidden(_))
    ));
    for invalid_target in [104, 106] {
        assert!(matches!(
            advance(&mut conn, 1, invalid_target),
            Err(AppError::BadRequest(_))
        ));
    }
    assert_eq!(head(&mut conn), initial);
    let partial = advance(&mut conn, 1, 100).unwrap();
    assert_eq!(
        partial,
        AdvanceReadResponse {
            last_read_message_id: Some(100),
            caught_up: false,
            personal_revision: initial + 1,
        }
    );
    assert!(matches!(
        &*events.try_recv().unwrap(),
        ServerWsMessage::ConversationReadStateChanged(event)
            if matches!(&event.change, ReadChange::Advanced { progress, .. } if *progress == partial)
    ));
    let legacy = inbox
        .mark_as_read(
            &mut conn,
            &Actor::for_test(1),
            10,
            MarkAsReadBody { message_id: 100 },
        )
        .unwrap();
    assert_eq!(
        (legacy.last_read_message_id, legacy.unread_count),
        (Some(100), 1)
    );
    assert_eq!(head(&mut conn), partial.personal_revision);
    assert!(events.try_recv().is_err());
    let done = advance(&mut conn, 1, 102).unwrap();
    assert_eq!(
        done,
        AdvanceReadResponse {
            last_read_message_id: Some(102),
            caught_up: true,
            personal_revision: initial + 2,
        }
    );
    assert!(matches!(
        &*events.try_recv().unwrap(),
        ServerWsMessage::ConversationReadStateChanged(event)
            if matches!(&event.change, ReadChange::Advanced { progress, .. } if *progress == done)
    ));
    let receipt = group_membership::table
        .find((10_i64, 1_i32))
        .select(group_membership::last_read_receipt_message_id)
        .first::<Option<i64>>(&mut conn)
        .unwrap();
    assert_eq!(receipt, Some(102));
    conn.batch_execute(
        "INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,system_kind)
         VALUES (107,10,2,'system','107',now(),'member_added');",
    )
    .unwrap();
    for replay in [100, 102] {
        assert_eq!(advance(&mut conn, 1, replay).unwrap(), done);
    }
    assert_eq!(head(&mut conn), done.personal_revision);
    assert!(events.try_recv().is_err());
}

#[test]
fn thread_root_read_is_read_only_and_reports_the_actual_tail() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) VALUES (10,'thread chat'),(20,'other');
         INSERT INTO group_membership(chat_id,uid) VALUES (10,1),(20,1);
         INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,
                              reply_root_id,deleted_at,is_published,has_thread) VALUES
           (100,10,2,'text','100',now(),NULL,NULL,true,true),
           (101,10,2,'text','101',now(),100,NULL,true,false),
           (102,10,2,'text','102',now(),100,NULL,true,false),
           (103,10,2,'text','103',now(),100,now(),true,false),
           (104,10,2,'text','104',now(),100,NULL,false,false),
           (200,10,2,'text','200',now(),NULL,NULL,true,false);
         COMMIT;",
    )
    .unwrap();
    let inbox = InboxApi::for_tests(&Metrics::new());
    let advance = |conn: &mut PgConnection, uid, chat_id, thread_id, message_id| {
        inbox.advance_read(
            conn,
            &Actor::for_test(uid),
            AdvanceReadRequest {
                chat_id,
                thread_id: Some(thread_id),
                message_id,
            },
        )
    };
    let legacy_root = |conn: &mut PgConnection, uid, id| {
        thread_api::mark_thread_read(
            uid,
            id,
            MarkThreadReadBody { message_id: id },
            conn,
            &inbox.unread,
            &inbox.ws_registry,
        )
    };
    let initial = head(&mut conn);
    assert!(matches!(
        advance(&mut conn, 1, 20, 100, 100),
        Err(AppError::NotFound(_))
    ));
    assert!(matches!(
        advance(&mut conn, 2, 20, 100, 100),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        legacy_root(&mut conn, 2, 999),
        Err(AppError::NotFound(_))
    ));
    assert!(matches!(
        legacy_root(&mut conn, 2, 100),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        legacy_root(&mut conn, 1, 101),
        Err(AppError::BadRequest(_))
    ));
    assert!(advance(&mut conn, 1, 10, 200, 200).unwrap().caught_up);
    assert_eq!(
        advance(&mut conn, 1, 10, 100, 100).unwrap(),
        AdvanceReadResponse {
            last_read_message_id: None,
            caught_up: false,
            personal_revision: initial,
        }
    );
    assert_eq!(
        threads::get_subscription_state(&mut conn, 10, 100, 1).unwrap(),
        None
    );
    let partial = advance(&mut conn, 1, 10, 100, 101).unwrap();
    assert_eq!(
        partial,
        AdvanceReadResponse {
            last_read_message_id: Some(101),
            caught_up: false,
            personal_revision: initial + 1,
        }
    );
    assert_eq!(
        threads::get_subscription_state(&mut conn, 10, 100, 1).unwrap(),
        Some(Default::default())
    );
    assert_eq!(advance(&mut conn, 1, 10, 100, 101).unwrap(), partial);
    assert_eq!(advance(&mut conn, 1, 10, 100, 100).unwrap(), partial);
    let legacy = legacy_root(&mut conn, 1, 100).unwrap();
    assert_eq!(
        (
            legacy.last_read_message_id,
            legacy.unread_count,
            legacy.unread_mentions
        ),
        (None, 0, 0)
    );
    assert_eq!(head(&mut conn), partial.personal_revision);
    let done = advance(&mut conn, 1, 10, 100, 102).unwrap();
    assert_eq!(
        done,
        AdvanceReadResponse {
            last_read_message_id: Some(102),
            caught_up: true,
            personal_revision: initial + 2,
        }
    );
}

#[test]
fn mark_as_unread_validates_explicit_targets_and_never_advances() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) VALUES (10,'chat'), (20,'foreign');
         INSERT INTO group_membership(chat_id,uid,last_read_message_id)
         VALUES (10,1,102), (10,2,NULL), (20,1,NULL);
         INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,
                              reply_root_id,deleted_at,is_published) VALUES
           (101,10,3,'text','101',now(),NULL,NULL,true),
           (102,10,3,'text','102',now(),NULL,NULL,true),
           (103,10,3,'text','103',now(),101,NULL,true),
           (104,10,3,'text','104',now(),NULL,now(),true),
           (105,10,3,'text','105',now(),NULL,NULL,false),
           (106,10,3,'text','106',now(),NULL,NULL,true),
           (201,20,3,'text','201',now(),NULL,NULL,true);
         COMMIT;",
    )
    .unwrap();
    let inbox = InboxApi::for_tests(&Metrics::new());
    let mark = |conn: &mut PgConnection, uid, message_id| {
        inbox.mark_as_unread(
            conn,
            &Actor::for_test(uid),
            10,
            Some(MarkAsUnreadBody { message_id }),
        )
    };

    let initial = head(&mut conn);
    for invalid in [103, 104, 105, 201, 999] {
        assert!(matches!(
            mark(&mut conn, 1, Some(invalid)),
            Err(AppError::BadRequest(_))
        ));
    }
    for (uid, requested, expected) in [
        (1, Some(106), (Some(102), 1)),
        (2, Some(101), (None, 3)),
        (2, None, (None, 3)),
    ] {
        let state = mark(&mut conn, uid, requested).unwrap();
        assert_eq!((state.last_read_message_id, state.unread_count), expected);
    }
    assert_eq!(head(&mut conn), initial);
    let rewound = mark(&mut conn, 1, Some(101)).unwrap();
    assert_eq!(
        (rewound.last_read_message_id, rewound.unread_count),
        (Some(101), 2)
    );
    assert_eq!(head(&mut conn), initial + 1);
    let implicit = mark(&mut conn, 1, None).unwrap();
    assert_eq!(
        (implicit.last_read_message_id, implicit.unread_count),
        (Some(101), 2)
    );
    assert_eq!(head(&mut conn), initial + 1);

    conn.batch_execute(
        "INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,system_kind)
         VALUES (100,10,3,'system','100',now(),'member_joined');
         UPDATE groups SET membership_message_visibility = 'admins' WHERE id = 10;",
    )
    .unwrap();
    assert!(matches!(
        mark(&mut conn, 1, Some(100)),
        Err(AppError::BadRequest(_))
    ));
    assert_eq!(head(&mut conn), initial + 1);
    conn.batch_execute(
        "UPDATE groups SET membership_message_visibility = 'members' WHERE id = 10;",
    )
    .unwrap();
    assert!(matches!(
        mark(&mut conn, 1, Some(100)),
        Err(AppError::BadRequest(_))
    ));
    assert_eq!(head(&mut conn), initial + 1);
}

#[test]
fn rewind_and_reaction_ack_publish_authoritative_state_only_for_changes() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) VALUES (10,'events');
         INSERT INTO group_membership(chat_id,uid,last_read_message_id,last_read_receipt_message_id,
                                      last_reactions_read_at,archived)
             VALUES (10,1,102,102,'2010-01-01T00:00:00Z',true);
         INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at) VALUES
             (101,10,1,'text','101',now()),(102,10,2,'text','102',now());
         INSERT INTO message_mentions(message_id,mentioned_uid,chat_id,created_at) VALUES (102,1,10,now());
         INSERT INTO message_reactions(message_id,user_uid,emoji,created_at,message_author_uid,chat_id,thread_id) VALUES
             (101,2,'first','2020-01-01T00:00:00Z',1,10,NULL),(101,3,'later','2020-01-03T00:00:00Z',1,10,NULL);
         COMMIT;",
    )
    .unwrap();
    let inbox = InboxApi::for_tests(&Metrics::new());
    let (_, mut events) = inbox.ws_registry.register_with_capabilities(
        1,
        "test".into(),
        ConnectionCapabilities {
            unread_sync: true,
            message_sync: false,
        },
    );
    while events.try_recv().is_ok() {}
    let rewind = |conn: &mut PgConnection| {
        inbox
            .mark_as_unread(conn, &Actor::for_test(1), 10, None)
            .unwrap()
    };
    let initial = head(&mut conn);
    let legacy = rewind(&mut conn);
    assert_eq!(
        (
            legacy.last_read_message_id,
            legacy.unread_count,
            legacy.unread_mentions,
            legacy.unread_reactions
        ),
        (Some(101), 1, 1, 1),
    );
    let event = events.try_recv().unwrap();
    let ServerWsMessage::ConversationReadStateChanged(event) = event.as_ref() else {
        panic!("unexpected event: {event:?}");
    };
    let ReadChange::MarkedUnread {
        state,
        personal_revision,
    } = &event.change
    else {
        panic!("unexpected read change: {:?}", event.change);
    };
    assert_eq!(*personal_revision, initial + 1);
    assert_eq!(
        state.conversation,
        ConversationRef {
            chat_id: 10,
            thread_id: None
        }
    );
    assert_eq!(state.last_read_message_id, Some(101));
    assert_eq!(state.unread_message_count, 1);
    assert!(state.archived && state.has_unread_mention && state.has_unread_reaction);
    let receipt = group_membership::table
        .find((10_i64, 1_i32))
        .select(group_membership::last_read_receipt_message_id)
        .first::<Option<i64>>(&mut conn)
        .unwrap();
    assert_eq!(receipt, Some(102));
    assert_eq!(rewind(&mut conn).unread_count, 1);
    assert_eq!(head(&mut conn), initial + 1);
    assert!(events.try_recv().is_err());

    let ack = |conn: &mut PgConnection, read_through| {
        inbox
            .acknowledge_reactions(
                conn,
                &Actor::for_test(1),
                10,
                AcknowledgeReactionsBody {
                    thread_id: None,
                    read_through: Some(read_through),
                },
            )
            .unwrap()
            .unread_reactions
    };
    let earlier = "2020-01-02T00:00:00Z".parse().unwrap();
    let later = "2020-01-03T00:00:00Z".parse().unwrap();
    for (i, (timestamp, remaining)) in [(earlier, 1), (later, 0)].into_iter().enumerate() {
        assert_eq!(ack(&mut conn, timestamp), remaining);
        let event = events.try_recv().unwrap();
        let ServerWsMessage::ConversationReadStateChanged(event) = event.as_ref() else {
            panic!("unexpected event: {event:?}");
        };
        let ReadChange::ReactionsRead {
            conversation,
            reactions_read_at,
            has_unread_reaction,
            personal_revision,
        } = &event.change
        else {
            panic!("unexpected read change: {:?}", event.change);
        };
        assert_eq!(
            *conversation,
            ConversationRef {
                chat_id: 10,
                thread_id: None
            }
        );
        assert_eq!(*reactions_read_at, timestamp);
        assert_eq!(*has_unread_reaction, remaining > 0);
        assert_eq!(*personal_revision, initial + 2 + i as i64);
    }
    for replay in [earlier, later] {
        assert_eq!(ack(&mut conn, replay), 0);
    }
    assert_eq!(head(&mut conn), initial + 3);
    assert!(events.try_recv().is_err());
}
