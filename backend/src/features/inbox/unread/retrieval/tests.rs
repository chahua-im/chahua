use super::*;
use crate::services::sync_test_support::SyncFixture;
use diesel::connection::SimpleConnection;

#[test]
fn snapshot_and_push_badges_count_subscribed_threads_and_attention_once() {
    use crate::features::inbox::unread::UnreadService;

    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) SELECT id,'badge' FROM generate_series(1,6) id;
         INSERT INTO group_membership(chat_id,uid,archived,mute_override,
             last_read_message_id,last_reactions_read_at)
         VALUES (1,1,false,true,100,'2020-01-01'), (2,1,false,false,200,'2020-01-01'),
                (3,1,true,false,300,'2020-01-01'), (4,1,false,false,400,'2020-01-01'),
                (5,1,false,true,NULL,'2020-01-01'), (6,1,false,false,600,'2020-01-01');
         INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,
                              reply_root_id,has_thread)
         VALUES (100,1,1,'text','100',now(),NULL,false), (101,1,2,'text','101',now(),NULL,false),
                (200,2,1,'text','200',now(),NULL,false),
                (300,3,1,'text','300',now(),NULL,false), (301,3,2,'text','301',now(),NULL,false),
                (400,4,2,'text','400',now(),NULL,true), (401,4,1,'text','401',now(),400,false),
                (302,3,1,'text','302',now(),NULL,true), (303,3,2,'text','303',now(),302,false),
                (304,3,2,'text','304',now(),302,false),
                (500,5,2,'text','500',now(),NULL,false),
                (600,6,2,'text','600',now(),NULL,false),
                (601,6,2,'text','601',now(),NULL,false), (602,6,2,'text','602',now(),NULL,false);
         INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,last_read_message_id,last_reactions_read_at)
         VALUES (4,400,1,true,401,'2020-01-01'), (3,302,1,true,302,'2020-01-01');
         INSERT INTO message_mentions(message_id,mentioned_uid,chat_id,created_at)
         VALUES (101,1,1,now()), (301,1,3,now());
         INSERT INTO message_reactions(message_id,user_uid,emoji,created_at,message_author_uid,chat_id,thread_id)
         VALUES (100,2,'one',now(),1,1,NULL), (100,3,'two',now(),1,1,NULL), (200,2,'one',now(),1,2,NULL),
                (300,2,'one',now(),1,3,NULL), (401,2,'one',now(),1,4,400);
         COMMIT;",
    )
    .unwrap();
    let first = snapshot(&mut conn, 1, UnreadSnapshotRequest::default()).unwrap();
    let active = first
        .collections
        .unwrap()
        .into_iter()
        .filter(|entry| !entry.archived);
    let (conversations, messages) = active.fold((0, 0), |(conversations, messages), entry| {
        (
            conversations + entry.badge_conversation_count,
            messages
                + if entry.muted {
                    0
                } else {
                    entry.unread_message_count
                },
        )
    });
    // A reaction-only thread and two replies in a thread under an archived parent.
    assert_eq!((conversations, messages), (5, 4));
    let unread = UnreadService::new();
    assert_eq!(
        unread.count_users_app_badges(&mut conn, &[1]).unwrap()[&1],
        conversations
    );
    conn.batch_execute(
        "INSERT INTO user_extra(uid,first_seen_at,last_seen_at,show_unread_message_count)
         VALUES (1,now(),now(),true);",
    )
    .unwrap();
    assert_eq!(
        unread.count_users_app_badges(&mut conn, &[1]).unwrap()[&1],
        messages
    );
    conn.batch_execute(
        "INSERT INTO group_membership(chat_id,uid,archived,mute_override,last_read_message_id)
         VALUES (3,2,false,true,302);
         INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,last_read_message_id)
         VALUES (3,302,2,true,302);",
    )
    .unwrap();
    let mixed = unread.count_users_app_badges(&mut conn, &[1, 2]).unwrap();
    assert_eq!((mixed[&1], mixed[&2]), (4, 1));
    conn.batch_execute("UPDATE thread_user_states SET archived=true WHERE thread_root_id=302")
        .unwrap();
    assert_eq!(
        unread.count_users_app_badges(&mut conn, &[1]).unwrap()[&1],
        2
    );
    conn.batch_execute(
        "UPDATE user_extra SET show_unread_message_count=false WHERE uid=1;
         UPDATE thread_user_states SET subscribed=false WHERE thread_root_id=400",
    )
    .unwrap();
    assert_eq!(
        unread.count_users_app_badges(&mut conn, &[1]).unwrap()[&1],
        3
    );
}

#[test]
fn paginates_after_a_conversation_key_and_reports_current_revisions() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
        INSERT INTO groups(id,name) SELECT i,'test' FROM generate_series(1,101)i;
        INSERT INTO group_membership(chat_id,uid) SELECT id,1 FROM groups;
        INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at)
        SELECT id+1000,id,2,'text',id::text,now() FROM groups; COMMIT;",
    )
    .unwrap();
    let get = |conn: &mut PgConnection, uid, after, limit| {
        snapshot(conn, uid, UnreadSnapshotRequest { limit, after })
    };
    for limit in [0, 101] {
        assert!(matches!(
            get(&mut conn, 1, None, Some(limit)),
            Err(AppError::BadRequest(_))
        ));
    }
    for (chat_id, thread_id) in [(0, None), (-1, None), (10, Some(0)), (10, Some(-1))] {
        let after = ConversationRef { chat_id, thread_id };
        assert!(matches!(
            get(&mut conn, 1, Some(after), None),
            Err(AppError::BadRequest(_))
        ));
    }
    let first = get(&mut conn, 1, None, None).unwrap();
    assert_eq!(first.contributions.len(), 100);
    assert!(!first.complete);
    assert_eq!(
        first
            .collections
            .unwrap()
            .iter()
            .map(|v| v.unread_conversation_count)
            .sum::<i64>(),
        101
    );
    let after = first.next_after.unwrap();
    assert_eq!(after, first.contributions[99].conversation);
    assert_eq!(after.chat_id, 100);
    let nonmember = get(&mut conn, 2, Some(after), None).unwrap();
    assert!(nonmember.complete && nonmember.contributions.is_empty());
    conn.batch_execute(
        "UPDATE group_membership SET archived=true WHERE chat_id=101;
         UPDATE list_sync_meta SET epoch=gen_random_uuid();",
    )
    .unwrap();
    let last = get(&mut conn, 1, Some(after), None).unwrap();
    assert_eq!(last.shared_revision, first.shared_revision);
    assert_eq!(last.personal_revision, first.personal_revision + 1);
    assert!(last.complete && last.next_after.is_none() && last.collections.is_none());
    assert_eq!(last.contributions.len(), 1);
    assert_eq!(last.contributions[0].conversation.chat_id, 101);
    assert!(last.contributions[0].archived);
    let select = |conn: &mut PgConnection, conversations| {
        states(conn, 1, UnreadStatesRequest { conversations })
    };
    assert!(select(&mut conn, vec![]).unwrap().states.is_empty());
    let ids = |n| {
        (1..=n)
            .map(|chat_id| ConversationRef {
                chat_id,
                thread_id: None,
            })
            .collect()
    };
    assert_eq!(select(&mut conn, ids(100)).unwrap().states.len(), 100);
    for bad in [
        ids(101),
        vec![first.contributions[0].conversation; 2],
        vec![ConversationRef {
            chat_id: 0,
            thread_id: None,
        }],
    ] {
        assert!(matches!(
            select(&mut conn, bad),
            Err(AppError::BadRequest(_))
        ));
    }
}
