use diesel::connection::SimpleConnection;

use super::*;
use crate::services::sync_test_support::SyncFixture;

fn scope(chat_id: i64, thread_id: Option<i64>) -> ConversationRef {
    ConversationRef { chat_id, thread_id }
}

#[test]
fn candidates_page_across_chats_and_only_authorized_active_subscriptions() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO user_extra(uid,first_seen_at,last_seen_at,mute_group_chats_by_default)
         VALUES (4305,now(),now(),true);
         INSERT INTO groups(id,name,membership_message_visibility) VALUES
             (10,'first','nobody'),(20,'second','members'),(30,'third','members'),(40,'private','members');
         INSERT INTO group_membership(chat_id,uid,archived,mute_override,last_read_message_id,last_reactions_read_at)
         VALUES (10,4305,false,false,100,'2020-01-01'),
                (20,4305,true,NULL,200,'2020-01-02'),
                (30,4305,false,NULL,NULL,'2020-01-03');
         INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread,is_published,deleted_at)
         VALUES (101,10,4306,'text','deleted root','candidate-101',now(),true,true,now()),
                (102,10,4306,'text','empty root','candidate-102',now(),false,true,NULL),
                (103,10,4306,'text','unsubscribed root','candidate-103',now(),true,true,NULL),
                (104,10,4306,'text','unpublished root','candidate-104',now(),true,false,NULL),
                (201,20,4306,'text','second root','candidate-201',now(),true,true,NULL),
                (401,40,4306,'text','private root','candidate-401',now(),true,true,NULL),
                (301,30,4306,'text','main message','candidate-301',now(),false,true,NULL);
         INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,reply_root_id)
         VALUES (105,10,4306,'text','reply','candidate-105',now(),101),
                (205,20,4306,'text','reply','candidate-205',now(),201);
         INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,archived,last_read_message_id,last_reactions_read_at)
         VALUES (10,101,4305,true,true,101,'2020-01-04'),
                (10,102,4305,true,false,NULL,'2020-01-04'),
                (10,103,4305,false,false,NULL,'2020-01-04'),
                (10,104,4305,true,false,NULL,'2020-01-04'),
                (20,101,4305,true,false,NULL,'2020-01-04'),
                (20,201,4305,true,false,201,'2020-01-05'),
                (40,401,4305,true,false,NULL,'2020-01-04');
         COMMIT;",
    )
    .unwrap();

    let expected = [
        scope(10, None),
        scope(10, Some(101)),
        scope(20, None),
        scope(20, Some(201)),
        scope(30, None),
    ];
    let rows = candidates(&mut conn, 4305, None, None).unwrap();
    assert_eq!(
        rows.iter()
            .map(|row| row.state.conversation)
            .collect::<Vec<_>>(),
        expected
    );
    assert!(!rows[0].state.muted);
    assert!(rows[0].probe.unwrap().hide_membership_messages);
    assert!(rows[1].state.archived && rows[1].state.muted);
    assert!(rows[2].state.archived && rows[2].state.muted);
    for row in &rows {
        let probe = row.probe.unwrap();
        assert_eq!(probe.conversation, row.state.conversation);
        assert_eq!(probe.last_read_message_id, row.state.last_read_message_id);
        assert_eq!(probe.reactions_read_at, row.state.reactions_read_at);
        assert!(probe.count_messages);
        assert_eq!(row.state.unread_message_count, 0);
        assert!(!row.state.has_unread_mention && !row.state.has_unread_reaction);
    }

    for limit in 1..=4 {
        let mut cursor = None;
        let mut paged = Vec::new();
        loop {
            let page = candidates(&mut conn, 4305, cursor, Some(limit)).unwrap();
            if page.is_empty() {
                break;
            }
            assert!(page.len() <= limit as usize);
            cursor = page.last().map(|row| row.state.conversation);
            paged.extend(page.into_iter().map(|row| row.state.conversation));
        }
        assert_eq!(paged, expected);
    }
    let after = candidates(&mut conn, 4305, Some(scope(10, Some(150))), Some(2)).unwrap();
    assert_eq!(
        after
            .iter()
            .map(|row| row.state.conversation)
            .collect::<Vec<_>>(),
        expected[2..4]
    );
}
