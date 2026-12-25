use diesel::connection::SimpleConnection;

use super::*;

fn database() -> Option<PgConnection> {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return None;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE user_extra (
             uid INTEGER PRIMARY KEY,
             show_membership_messages BOOLEAN NOT NULL DEFAULT TRUE,
             show_unread_message_count BOOLEAN NOT NULL DEFAULT FALSE,
             mute_group_chats_by_default BOOLEAN NOT NULL DEFAULT FALSE,
             mute_direct_chats_by_default BOOLEAN NOT NULL DEFAULT FALSE
         );
         CREATE TEMP TABLE groups (
             id BIGINT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'group',
             membership_message_visibility TEXT NOT NULL DEFAULT 'members'
         );
         CREATE TEMP TABLE group_membership (
             uid INTEGER NOT NULL, chat_id BIGINT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
             archived BOOLEAN NOT NULL DEFAULT FALSE, mute_override BOOLEAN, muted_until TIMESTAMPTZ,
             last_read_message_id BIGINT, last_reactions_read_at TIMESTAMPTZ NOT NULL DEFAULT '2020-01-01',
             PRIMARY KEY (chat_id, uid)
         );
         CREATE TEMP TABLE thread_user_states (
             uid INTEGER NOT NULL, chat_id BIGINT NOT NULL, thread_root_id BIGINT NOT NULL,
             subscribed BOOLEAN NOT NULL DEFAULT TRUE, archived BOOLEAN NOT NULL DEFAULT FALSE,
             last_read_message_id BIGINT, last_reactions_read_at TIMESTAMPTZ NOT NULL DEFAULT '2020-01-01',
             muted BOOLEAN NOT NULL DEFAULT FALSE,
             PRIMARY KEY (chat_id, thread_root_id, uid)
         );
         CREATE TEMP TABLE messages (
             id BIGINT PRIMARY KEY, chat_id BIGINT NOT NULL, sender_uid INTEGER NOT NULL DEFAULT 2,
             reply_root_id BIGINT, has_thread BOOLEAN NOT NULL DEFAULT FALSE,
             message_type TEXT NOT NULL DEFAULT 'text', system_kind TEXT,
             is_published BOOLEAN NOT NULL DEFAULT TRUE, deleted_at TIMESTAMPTZ
         );
         CREATE TEMP TABLE message_mentions (
             chat_id BIGINT NOT NULL, thread_root_id BIGINT, message_id BIGINT NOT NULL,
             mentioned_uid INTEGER NOT NULL, PRIMARY KEY (message_id, mentioned_uid)
         );
         CREATE TEMP TABLE message_reactions (
             message_id BIGINT NOT NULL, message_author_uid INTEGER NOT NULL,
             user_uid INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL,
             chat_id BIGINT NOT NULL, thread_id BIGINT
         );",
    )
    .unwrap();
    Some(conn)
}

#[test]
fn badges_respect_mixed_modes_visibility_and_independent_thread_scope() {
    let Some(mut conn) = database() else {
        return;
    };
    conn.batch_execute(
        "INSERT INTO user_extra (uid, show_membership_messages, show_unread_message_count, mute_group_chats_by_default)
         VALUES (1,FALSE,FALSE,TRUE), (2,FALSE,TRUE,FALSE), (5,FALSE,TRUE,FALSE), (6,FALSE,FALSE,FALSE);
         INSERT INTO groups (id, kind) VALUES
             (1,'group'), (2,'group'), (3,'dm'), (4,'group'), (5,'group'),
             (6,'group'), (7,'group'), (8,'group'), (9,'group'), (10,'group');
         INSERT INTO group_membership (uid,chat_id,archived,mute_override,muted_until,last_read_message_id) VALUES
             (1,1,FALSE,NULL,NULL,100), (2,1,FALSE,FALSE,NULL,100),
             (4,1,FALSE,FALSE,NULL,100), (5,1,FALSE,FALSE,NULL,100), (6,1,FALSE,FALSE,NULL,100),
             (1,2,TRUE,FALSE,NULL,200), (2,2,TRUE,FALSE,NULL,200),
             (1,3,FALSE,TRUE,NULL,300), (2,3,FALSE,FALSE,NULL,300),
             (1,4,FALSE,FALSE,NULL,400), (1,5,FALSE,TRUE,NULL,500),
             (1,6,TRUE,FALSE,NULL,600), (1,7,FALSE,FALSE,NULL,700),
             (1,8,FALSE,TRUE,NULL,800), (1,9,FALSE,FALSE,'9999-01-01',900),
             (1,10,TRUE,FALSE,NULL,1000), (2,10,TRUE,FALSE,NULL,1000);
         INSERT INTO messages (id,chat_id,sender_uid,reply_root_id,has_thread,system_kind,is_published,deleted_at) VALUES
             (100,1,1,NULL,FALSE,NULL,TRUE,NULL), (101,1,2,NULL,FALSE,NULL,TRUE,NULL),
             (102,1,2,NULL,FALSE,'member_joined',TRUE,NULL), (103,1,2,NULL,FALSE,NULL,TRUE,NULL),
             (104,1,2,NULL,FALSE,NULL,FALSE,NULL), (105,1,2,NULL,FALSE,NULL,TRUE,'2021-01-01'),
             (110,1,1,NULL,FALSE,NULL,TRUE,'2021-01-01'), (111,1,2,110,FALSE,NULL,TRUE,NULL),
             (200,2,1,NULL,TRUE,NULL,TRUE,'2021-01-01'),
             (201,2,2,200,FALSE,NULL,TRUE,NULL), (202,2,2,200,FALSE,NULL,TRUE,NULL),
             (220,2,1,NULL,TRUE,NULL,TRUE,NULL), (221,2,2,220,FALSE,NULL,TRUE,NULL),
             (230,2,1,NULL,TRUE,NULL,TRUE,NULL), (231,2,2,230,FALSE,NULL,TRUE,NULL),
             (300,3,1,NULL,FALSE,NULL,TRUE,NULL), (301,3,2,NULL,FALSE,'member_joined',TRUE,NULL),
             (400,4,1,NULL,FALSE,NULL,TRUE,NULL), (401,4,2,NULL,FALSE,NULL,TRUE,NULL),
             (600,6,1,NULL,FALSE,NULL,TRUE,NULL), (601,6,2,NULL,FALSE,NULL,TRUE,NULL),
             (500,5,1,NULL,FALSE,NULL,TRUE,NULL), (700,7,1,NULL,FALSE,NULL,TRUE,'2021-01-01'),
             (800,8,1,NULL,FALSE,NULL,TRUE,NULL), (801,8,2,NULL,FALSE,'member_joined',TRUE,NULL),
             (900,9,1,NULL,FALSE,NULL,TRUE,NULL), (901,9,2,NULL,FALSE,NULL,TRUE,NULL),
             (1000,10,1,NULL,TRUE,NULL,TRUE,NULL), (1001,10,1,1000,FALSE,NULL,TRUE,NULL);
         INSERT INTO thread_user_states (uid,chat_id,thread_root_id,last_read_message_id) VALUES
             (1,1,110,110), (1,2,200,200), (2,2,200,200),
             (1,10,1000,1001), (2,10,1000,1001);
         INSERT INTO thread_user_states (uid,chat_id,thread_root_id,last_read_message_id,subscribed,archived)
         VALUES (1,2,220,220,FALSE,FALSE), (1,2,230,230,TRUE,TRUE);
         INSERT INTO message_mentions (chat_id,thread_root_id,message_id,mentioned_uid) VALUES
             (1,NULL,103,1), (1,110,111,1), (3,NULL,301,1),
             (4,NULL,401,1), (6,NULL,601,1), (8,NULL,801,1);
         INSERT INTO message_reactions (message_id,message_author_uid,user_uid,created_at,chat_id,thread_id) VALUES
             (100,1,2,'2021-01-01',1,NULL), (400,1,2,'2021-01-01',4,NULL),
             (500,1,2,'2021-01-01',5,NULL), (700,1,2,'2021-01-01',7,NULL),
             (1001,1,2,'2021-01-01',10,1000);",
    )
    .unwrap();

    let badges = app_badges(&mut conn, &[1, 2, 3, 4, 5, 6, 1]).unwrap();
    assert_eq!(badges.len(), 6);
    // Muted attention, an active thread below an archived parent, unread plus
    // attention counted once, reaction only, a hidden membership mention, and
    // a reaction-only thread under an archived parent.
    assert_eq!(badges[&1], 6);
    // Hidden group membership messages, visible DM membership message, and replies.
    assert_eq!(badges[&2], 5);
    assert_eq!(badges[&3], 0);
    assert_eq!(badges[&4], 1);
    assert_eq!(badges[&5], 2);
    assert_eq!(badges[&6], 1);
    conn.batch_execute("UPDATE thread_user_states SET muted=true WHERE thread_root_id=200")
        .unwrap();
    let muted = app_badges(&mut conn, &[1, 2]).unwrap();
    assert_eq!(muted[&1], 5);
    assert_eq!(muted[&2], 3);
}

#[test]
fn shared_windows_respect_cursor_gaps_visibility_and_the_cap_across_recipient_batches() {
    let Some(mut conn) = database() else { return };
    conn.batch_execute(
        "INSERT INTO groups (id) VALUES (1);
         INSERT INTO user_extra (uid, show_unread_message_count, show_membership_messages)
             SELECT uid, uid != 68, uid != 67 FROM generate_series(1,68) uid;
         INSERT INTO group_membership (uid,chat_id,last_read_message_id)
             SELECT uid,1,CASE uid WHEN 65 THEN NULL WHEN 66 THEN 11 WHEN 68 THEN 2010 ELSE 2006 END
             FROM generate_series(1,68) uid;
         INSERT INTO messages (id,chat_id) SELECT n*2,1 FROM generate_series(1,1005) n;
         UPDATE messages SET system_kind='member_joined' WHERE id=2008;",
    )
    .unwrap();
    let badges = app_badges(&mut conn, &(1..=68).collect::<Vec<_>>()).unwrap();
    assert_eq!(badges[&1], 2);
    assert_eq!(badges[&65], MAX_UNREAD_COUNT);
    assert_eq!(badges[&66], 1000);
    assert_eq!(badges[&67], 1);
    assert_eq!(badges[&68], 0);
}

#[test]
fn badge_pages_keep_uncapped_conversation_totals_and_cap_message_totals() {
    let Some(mut conn) = database() else {
        return;
    };
    conn.batch_execute(
        "INSERT INTO user_extra (uid, show_unread_message_count) VALUES (10, TRUE);
         INSERT INTO groups (id) SELECT id FROM generate_series(1,1031) id;
         INSERT INTO group_membership (uid,chat_id,last_read_message_id)
             VALUES (10,1,0);
         INSERT INTO group_membership (uid,chat_id,last_read_message_id)
             SELECT 11,id,0 FROM generate_series(2,1031) id;
         INSERT INTO group_membership (uid,chat_id,last_read_message_id)
             SELECT uid,1,0 FROM generate_series(100,229) uid;
         INSERT INTO messages (id,chat_id)
             SELECT id,1 FROM generate_series(1,1005) id;
         INSERT INTO messages (id,chat_id)
             SELECT 10000+id,id FROM generate_series(2,1031) id;",
    )
    .unwrap();

    let mut recipients = vec![11, 10, 12, 11];
    recipients.extend(100..230);
    let badges = app_badges(&mut conn, &recipients).unwrap();
    assert_eq!(badges[&10], MAX_UNREAD_COUNT);
    assert_eq!(badges[&11], 1030);
    assert_eq!(badges[&12], 0);
    for uid in 100..230 {
        assert_eq!(badges[&uid], 1);
    }
}
