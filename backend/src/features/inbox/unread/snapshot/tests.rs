use diesel::connection::SimpleConnection;

use super::*;
use crate::{
    constants::MAX_UNREAD_COUNT,
    features::inbox::{
        dto::conversations::{UnreadCategory, UnreadCategory::*},
        selection::{load_selected, Selection},
    },
};
use chrono::{DateTime, Utc};

fn database() -> Option<PgConnection> {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return None;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "SET TIME ZONE 'UTC';
         CREATE TEMP TABLE user_extra (
             uid INTEGER PRIMARY KEY, show_membership_messages BOOLEAN NOT NULL DEFAULT TRUE,
             show_unread_message_count BOOLEAN NOT NULL DEFAULT FALSE,
             mute_group_chats_by_default BOOLEAN NOT NULL DEFAULT FALSE,
             mute_direct_chats_by_default BOOLEAN NOT NULL DEFAULT FALSE
         );
         CREATE TEMP TABLE groups (
             id BIGINT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'group',
             membership_message_visibility TEXT NOT NULL DEFAULT 'members'
         );
         CREATE TEMP TABLE group_membership (
             chat_id BIGINT, uid INTEGER DEFAULT 1, role TEXT NOT NULL DEFAULT 'member',
             archived BOOLEAN NOT NULL DEFAULT FALSE, mute_override BOOLEAN, muted_until TIMESTAMPTZ,
             last_read_message_id BIGINT, last_reactions_read_at TIMESTAMPTZ NOT NULL DEFAULT '2020-01-05',
             PRIMARY KEY (chat_id, uid)
         );
         CREATE TEMP TABLE thread_user_states (
             chat_id BIGINT, thread_root_id BIGINT, uid INTEGER DEFAULT 1, subscribed BOOLEAN NOT NULL DEFAULT TRUE,
             archived BOOLEAN NOT NULL DEFAULT FALSE, last_read_message_id BIGINT,
             last_reactions_read_at TIMESTAMPTZ NOT NULL DEFAULT '2020-01-05',
             muted BOOLEAN NOT NULL DEFAULT FALSE,
             PRIMARY KEY (chat_id, thread_root_id, uid)
         );
         CREATE TEMP TABLE messages (
             id BIGINT PRIMARY KEY, chat_id BIGINT NOT NULL, sender_uid INTEGER NOT NULL DEFAULT 2,
             reply_root_id BIGINT, has_thread BOOLEAN NOT NULL DEFAULT FALSE,
             message_type TEXT NOT NULL DEFAULT 'text',
             is_published BOOLEAN NOT NULL DEFAULT TRUE, deleted_at TIMESTAMPTZ, system_kind TEXT
         );
         CREATE TEMP TABLE message_mentions (
             chat_id BIGINT NOT NULL, thread_root_id BIGINT, message_id BIGINT NOT NULL, mentioned_uid INTEGER NOT NULL,
             PRIMARY KEY (message_id, mentioned_uid)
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
fn external_indicator_matches_active_message_total() {
    let Some(mut conn) = database() else { return };
    let service = crate::features::inbox::unread::UnreadService::new();
    conn.batch_execute(
        "INSERT INTO groups (id) VALUES (1);
         INSERT INTO user_extra (uid, show_membership_messages) VALUES (6, FALSE);
         INSERT INTO group_membership (chat_id, uid, archived, muted_until, last_read_message_id) VALUES
          (1,1,FALSE,NULL,NULL), (1,2,TRUE,NULL,NULL), (1,3,FALSE,now()+interval '1 day',NULL),
          (1,4,FALSE,now()-interval '1 day',NULL), (1,5,FALSE,NULL,11), (1,6,FALSE,NULL,10);
         INSERT INTO messages (id,chat_id,system_kind) VALUES (10,1,NULL),(11,1,'member_joined');
         INSERT INTO messages (id,chat_id,reply_root_id) VALUES (12,1,10);
         INSERT INTO messages (id,chat_id,deleted_at) VALUES (13,1,now());
         INSERT INTO messages (id,chat_id,is_published) VALUES (14,1,FALSE);"
    ).unwrap();
    for (uid, expected) in [
        (1, true),
        (2, false),
        (3, false),
        (4, true),
        (5, false),
        (6, false),
        (7, false),
    ] {
        let probes = crate::features::inbox::selection::active_main_chats(&mut conn, uid).unwrap();
        let actual = super::super::activity::has_main_messages(&mut conn, &probes).unwrap();
        assert_eq!(actual, expected, "uid {uid}");
        assert_eq!(
            actual,
            service
                .count_user_unread_summary(&mut conn, uid)
                .unwrap()
                .unread_count
                > 0
        );
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Snapshot {
    entries: Vec<UnreadState>,
    collections: Vec<UnreadCollection>,
}

fn page(
    conn: &mut PgConnection,
    after: Option<ConversationRef>,
    limit: usize,
) -> (Vec<UnreadState>, Option<Vec<UnreadCollection>>) {
    conn.build_transaction()
        .read_only()
        .repeatable_read()
        .run(|conn| load_page(conn, 1, after, limit))
        .unwrap()
}

fn snapshot(conn: &mut PgConnection) -> Snapshot {
    let (entries, collections) = page(conn, None, 100);
    Snapshot {
        entries,
        collections: collections.unwrap(),
    }
}

fn collection(
    snapshot: &Snapshot,
    category: UnreadCategory,
    archived: bool,
    muted: bool,
) -> &UnreadCollection {
    snapshot
        .collections
        .iter()
        .find(|c| (c.category, c.archived, c.muted) == (category, archived, muted))
        .unwrap()
}

fn timestamp(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value).unwrap().to_utc()
}

#[test]
fn messages_cap_and_order_positive_scopes_without_losing_visibility_or_mute() {
    let Some(mut conn) = database() else {
        return;
    };
    conn.batch_execute(
        "INSERT INTO user_extra (uid, mute_group_chats_by_default) VALUES (1, TRUE);
         INSERT INTO groups (id, kind, membership_message_visibility) VALUES
             (1,'group','members'), (2,'dm','nobody'), (3,'group','members'),
             (4,'group','admins'), (5,'group','admins'), (6,'group','nobody'), (7,'group','members');
         INSERT INTO group_membership (chat_id, role, archived, mute_override, muted_until, last_read_message_id) VALUES
             (1,'member',FALSE,NULL,NULL,100), (2,'member',FALSE,FALSE,'9999-01-01',NULL),
             (4,'member',FALSE,NULL,NULL,NULL), (5,'admin',FALSE,FALSE,NULL,NULL),
             (6,'admin',TRUE,FALSE,'2000-01-01',NULL), (7,'member',FALSE,NULL,NULL,700);
         INSERT INTO messages (id, chat_id, has_thread, is_published, deleted_at, system_kind) VALUES
             (10,1,TRUE,TRUE,'2020-01-06',NULL), (11,1,TRUE,TRUE,NULL,NULL),
             (20,1,TRUE,TRUE,NULL,NULL), (30,1,TRUE,FALSE,NULL,NULL), (40,1,FALSE,TRUE,NULL,NULL),
             (100,1,FALSE,TRUE,NULL,NULL), (101,1,FALSE,TRUE,NULL,NULL), (102,1,FALSE,TRUE,NULL,'member_joined'),
             (103,1,FALSE,FALSE,NULL,NULL), (104,1,TRUE,TRUE,'2020-01-06',NULL),
             (201,2,FALSE,TRUE,NULL,'member_added'), (210,2,TRUE,TRUE,NULL,NULL),
             (300,3,TRUE,TRUE,NULL,NULL), (401,4,FALSE,TRUE,NULL,'member_left'),
             (501,5,FALSE,TRUE,NULL,'member_removed'), (502,5,FALSE,TRUE,NULL,'thread_created'),
             (601,6,FALSE,TRUE,NULL,NULL), (602,6,FALSE,TRUE,NULL,'member_joined');
         UPDATE messages SET sender_uid = 1 WHERE id = 101;
         INSERT INTO messages (id, chat_id, reply_root_id, is_published, deleted_at, has_thread) VALUES
             (50,1,10,TRUE,NULL,TRUE), (105,1,10,TRUE,NULL,FALSE), (106,1,10,TRUE,NULL,FALSE),
             (107,1,10,FALSE,NULL,FALSE), (108,1,10,TRUE,'2020-01-06',FALSE),
             (121,1,20,TRUE,NULL,FALSE), (131,1,30,TRUE,NULL,FALSE), (141,1,40,TRUE,NULL,FALSE),
             (151,1,50,TRUE,NULL,FALSE), (211,2,210,TRUE,NULL,FALSE), (301,3,300,TRUE,NULL,FALSE);
         INSERT INTO messages (id, chat_id) SELECT id, 7 FROM generate_series(701,1707) id;
         INSERT INTO messages (id, chat_id, reply_root_id) SELECT id, 1, 11 FROM generate_series(2000,3006) id;
         INSERT INTO thread_user_states (chat_id, thread_root_id, subscribed, archived, last_read_message_id) VALUES
             (1,10,TRUE,FALSE,50), (1,11,TRUE,FALSE,NULL), (1,20,FALSE,FALSE,NULL),
             (1,30,TRUE,FALSE,NULL), (1,40,TRUE,FALSE,NULL), (1,50,TRUE,FALSE,NULL),
             (2,210,TRUE,TRUE,210), (3,300,TRUE,FALSE,NULL), (6,10,TRUE,FALSE,NULL);",
    )
    .unwrap();

    let result = snapshot(&mut conn);
    assert_eq!(
        result
            .entries
            .iter()
            .map(|e| (
                e.conversation.chat_id,
                e.conversation.thread_id,
                e.category,
                e.archived,
                e.muted,
                e.unread_message_count,
            ))
            .collect::<Vec<_>>(),
        [
            (1, None, Group, false, true, 2),
            (1, Some(10), Thread, false, false, 2),
            (1, Some(11), Thread, false, false, MAX_UNREAD_COUNT),
            (2, None, Dm, false, true, 2),
            (2, Some(210), Thread, true, true, 1),
            (5, None, Group, false, false, 2),
            (6, None, Group, true, false, 1),
            (7, None, Group, false, true, MAX_UNREAD_COUNT),
        ]
    );
    assert_eq!(result.entries[0].last_read_message_id, Some(100));
    assert_eq!(result.entries[2].last_read_message_id, None);
    let dm = &result.entries[3];
    assert_eq!(dm.mute_override, Some(false));
    assert!(dm.muted_until.is_some_and(|until| until > Utc::now()));
    let thread = &result.entries[4];
    assert_eq!((thread.muted_until, thread.mute_override), (None, None));
    let group = collection(&result, Group, false, true);
    assert_eq!(
        (group.unread_message_count, group.unread_conversation_count),
        (MAX_UNREAD_COUNT, 2)
    );
    let threads = collection(&result, Thread, false, false);
    assert_eq!(
        (
            threads.unread_message_count,
            threads.unread_conversation_count
        ),
        (MAX_UNREAD_COUNT, 2)
    );

    conn.batch_execute(
        "UPDATE user_extra SET show_membership_messages = FALSE, mute_direct_chats_by_default = TRUE;
         UPDATE group_membership SET muted_until = '2000-01-01' WHERE chat_id = 2;
         UPDATE thread_user_states SET muted = TRUE WHERE chat_id = 1 AND thread_root_id = 10;",
    )
    .unwrap();
    let result = snapshot(&mut conn);
    let muted = collection(&result, Thread, false, true);
    assert_eq!(muted.unread_message_count, 2);
    assert_eq!(muted.unread_conversation_count, 1);
    assert_eq!(muted.badge_conversation_count, 0);
    let groups = result.entries.iter().filter(|e| e.category == Group);
    assert_eq!(
        groups
            .map(|e| (e.conversation.chat_id, e.unread_message_count))
            .collect::<Vec<_>>(),
        [(1, 1), (5, 1), (6, 1), (7, MAX_UNREAD_COUNT)]
    );
    let dm = collection(&result, Dm, false, false);
    assert_eq!(
        (dm.unread_message_count, dm.unread_conversation_count),
        (2, 1)
    );
    conn.batch_execute("UPDATE group_membership SET mute_override = NULL WHERE chat_id = 2")
        .unwrap();
    let result = snapshot(&mut conn);
    assert_eq!(collection(&result, Dm, false, true).unread_message_count, 2);
}

#[test]
fn merges_attention_and_applies_recipient_scope_and_cursor_boundaries() {
    let Some(mut conn) = database() else {
        return;
    };
    conn.batch_execute(
        "INSERT INTO user_extra (uid, mute_group_chats_by_default) VALUES (1, TRUE);
         INSERT INTO groups (id, kind, membership_message_visibility) VALUES
             (1,'group','members'), (2,'group','nobody'), (3,'dm','members'),
             (4,'group','nobody'), (5,'group','members'), (6,'group','members');
         INSERT INTO group_membership (chat_id, last_read_message_id, last_reactions_read_at) VALUES
             (1,100,'2020-01-05'), (2,299,'2020-01-10'), (3,310,'2020-01-05'),
             (4,400,'2020-01-05'), (6,600,'2020-01-05');
         UPDATE group_membership SET mute_override = FALSE WHERE chat_id IN (1,6);
         UPDATE group_membership SET archived = TRUE WHERE chat_id = 4;
         INSERT INTO thread_user_states (chat_id, thread_root_id, subscribed, archived, last_read_message_id, last_reactions_read_at) VALUES
             (1,10,TRUE,TRUE,12,'2020-01-01'), (1,20,FALSE,FALSE,20,'2020-01-01'),
             (1,30,TRUE,FALSE,30,'2020-01-01'), (3,310,TRUE,FALSE,310,'2020-01-05'),
             (5,510,TRUE,FALSE,510,'2020-01-01');
         INSERT INTO messages (id, chat_id, reply_root_id, has_thread, sender_uid) VALUES
             (10,1,NULL,TRUE,1), (11,1,10,FALSE,1), (20,1,NULL,TRUE,1), (21,1,20,FALSE,1),
             (30,1,NULL,FALSE,1), (31,1,30,FALSE,1), (100,1,NULL,FALSE,1), (101,1,NULL,FALSE,1),
             (201,2,NULL,FALSE,1), (202,2,NULL,FALSE,1), (203,2,NULL,FALSE,1), (204,2,NULL,FALSE,2),
             (205,2,NULL,FALSE,1), (206,2,NULL,FALSE,1), (299,2,NULL,FALSE,1), (300,2,NULL,FALSE,1),
             (310,3,NULL,TRUE,1), (311,3,310,FALSE,1), (312,3,NULL,FALSE,1),
             (401,4,NULL,FALSE,1), (510,5,NULL,TRUE,1), (511,5,510,FALSE,1), (600,6,NULL,FALSE,1);
         UPDATE messages SET system_kind = 'member_joined' WHERE id IN (299,300,401);
         UPDATE messages SET deleted_at = '2020-01-06' WHERE id = 205;
         UPDATE messages SET is_published = FALSE WHERE id = 206;
         INSERT INTO message_mentions VALUES
             (1,NULL,100,1), (1,NULL,101,1), (1,10,11,1), (1,20,21,1), (1,30,31,1),
             (2,NULL,299,1), (2,NULL,300,2), (3,310,311,1), (3,NULL,312,1),
             (4,NULL,401,1), (5,510,511,1);
         INSERT INTO message_reactions VALUES
             (100,1,2,'2020-01-04',1,NULL), (101,1,2,'2020-01-06',1,NULL),
             (101,1,3,'2020-01-07',1,NULL), (11,1,2,'2020-01-02',1,10),
             (21,1,2,'2020-01-09',1,20), (31,1,2,'2020-01-09',1,30),
             (201,1,2,'2020-01-09',2,NULL), (202,1,2,'2020-01-10',2,NULL), (203,1,1,'2020-01-11',2,NULL),
             (204,2,3,'2020-01-11',2,NULL), (205,1,2,'2020-01-11',2,NULL), (206,1,2,'2020-01-11',2,NULL),
             (311,1,2,'2020-01-07',3,310), (312,1,2,'2020-01-07',3,NULL),
             (511,1,2,'2020-01-07',5,510), (600,1,2,'2020-01-06',6,NULL);",
    )
    .unwrap();

    let result = snapshot(&mut conn);
    assert_eq!(
        result
            .entries
            .iter()
            .map(|e| (
                e.conversation.chat_id,
                e.conversation.thread_id,
                e.unread_message_count,
                e.has_unread_mention,
                e.has_unread_reaction,
            ))
            .collect::<Vec<_>>(),
        [
            (1, None, 1, true, true),
            (1, Some(10), 0, false, true),
            (3, None, 1, false, true),
            (3, Some(310), 1, false, true),
            (4, None, 0, true, false),
            (6, None, 0, false, true),
        ]
    );
    let reaction_only_thread = &result.entries[1];
    assert_eq!(reaction_only_thread.last_read_message_id, Some(12));
    assert_eq!(
        reaction_only_thread.reactions_read_at,
        Some(timestamp("2020-01-01T00:00:00Z"))
    );
    let active_groups = collection(&result, Group, false, false);
    assert_eq!(active_groups.unread_message_count, 1);
    assert_eq!(active_groups.unread_conversation_count, 1);
    assert_eq!(active_groups.badge_conversation_count, 2);
    assert!(active_groups.has_unread_mention && active_groups.has_unread_reaction);
    let archived_groups = collection(&result, Group, true, true);
    assert_eq!(archived_groups.badge_conversation_count, 0);
    assert!(archived_groups.has_unread_mention && !archived_groups.has_unread_reaction);
    let threads = collection(&result, Thread, true, true);
    assert_eq!(threads.unread_conversation_count, 0);
    assert_eq!(threads.badge_conversation_count, 0);
    assert!(threads.has_unread_reaction && !threads.has_unread_mention);

    // Reply 13 is beyond the thread cursor (12), but not the parent cursor (100).
    conn.batch_execute(
        "INSERT INTO messages (id, chat_id, reply_root_id) VALUES (13,1,10);
         INSERT INTO message_mentions VALUES (1,10,13,1);",
    )
    .unwrap();
    let updated = snapshot(&mut conn);
    assert!(updated.entries[1].has_unread_mention);
    assert!(collection(&updated, Thread, true, true).has_unread_mention);

    // A missing thread cursor does not inherit the main conversation's cursor.
    conn.batch_execute(
        "UPDATE thread_user_states SET last_read_message_id = NULL WHERE chat_id = 1 AND thread_root_id = 10;",
    )
    .unwrap();
    let updated = snapshot(&mut conn);
    let thread = &updated.entries[1];
    assert_eq!(thread.last_read_message_id, None);
    assert_eq!(thread.unread_message_count, 2);
    assert!(thread.has_unread_mention);
}

#[test]
fn empty_snapshot_returns_every_zero_collection_even_with_read_history() {
    let Some(mut conn) = database() else {
        return;
    };
    let empty = snapshot(&mut conn);
    conn.batch_execute(
        "INSERT INTO groups (id) VALUES (1);
         INSERT INTO group_membership (chat_id, last_read_message_id) VALUES (1,100);
         INSERT INTO messages (id, chat_id) VALUES (100,1);
         INSERT INTO message_mentions VALUES (1,NULL,100,1);",
    )
    .unwrap();

    let result = snapshot(&mut conn);
    assert_eq!(result, empty);
    assert!(result.entries.is_empty());
    assert_eq!(result.collections.len(), 12);
    for category in [Group, Dm, Thread] {
        for (archived, muted) in [(false, false), (false, true), (true, false), (true, true)] {
            let c = collection(&result, category, archived, muted);
            assert_eq!(
                (c.unread_message_count, c.unread_conversation_count),
                (0, 0)
            );
            assert_eq!(c.badge_conversation_count, 0);
            assert!(!c.has_unread_mention && !c.has_unread_reaction);
        }
    }
}

fn scope(chat_id: i64, thread_id: Option<i64>) -> ConversationRef {
    ConversationRef { chat_id, thread_id }
}

#[test]
fn continuation_skips_read_conversations_without_losing_a_reaction_only_thread() {
    let Some(mut conn) = database() else { return };
    conn.batch_execute(
        "INSERT INTO groups(id) SELECT generate_series(1, 600);
         INSERT INTO group_membership(chat_id, last_read_message_id)
             SELECT id, 1000 FROM groups;
         INSERT INTO messages(id, chat_id, sender_uid, reply_root_id, has_thread) VALUES
             (800, 599, 2, NULL, TRUE), (801, 599, 1, 800, FALSE), (1001, 600, 2, NULL, FALSE);
         INSERT INTO thread_user_states(chat_id, thread_root_id, last_read_message_id)
             VALUES (599, 800, 801);
         INSERT INTO message_reactions VALUES (801, 1, 2, '2020-01-06', 599, 800);",
    )
    .unwrap();

    let (states, collections) = page(&mut conn, Some(scope(1, None)), 1);
    assert!(collections.is_none());
    assert_eq!(states[0].conversation, scope(599, Some(800)));
    assert!(states[0].has_unread_reaction);
    assert_eq!(states[0].unread_message_count, 0);
    assert_eq!(states[1].conversation, scope(600, None));
    assert_eq!(states[1].unread_message_count, 1);
}

#[test]
fn page_cursor_walks_messages_and_attention_in_scope_order() {
    let Some(mut conn) = database() else {
        return;
    };
    conn.batch_execute(
        "INSERT INTO groups (id, membership_message_visibility) VALUES
             (1,'members'), (2,'nobody'), (3,'members'), (4,'members');
         INSERT INTO group_membership (chat_id, last_read_message_id)
             VALUES (1,NULL), (2,200), (3,NULL), (4,NULL);
         INSERT INTO messages (id, chat_id, reply_root_id, has_thread, system_kind) VALUES
             (10,1,NULL,TRUE,NULL), (11,1,NULL,TRUE,NULL), (12,1,NULL,TRUE,NULL),
             (101,1,10,FALSE,NULL), (102,1,11,FALSE,NULL), (103,1,12,FALSE,NULL),
             (201,2,NULL,FALSE,'member_joined'), (301,3,NULL,FALSE,NULL), (401,4,NULL,FALSE,NULL);
         UPDATE messages SET sender_uid = 1 WHERE id = 102;
         INSERT INTO thread_user_states (chat_id, thread_root_id, last_read_message_id, last_reactions_read_at)
             VALUES (1,10,NULL,'2020-01-05'), (1,11,102,'2020-01-01'), (1,12,NULL,'2020-01-05');
         INSERT INTO message_mentions VALUES (1,12,103,1), (2,NULL,201,1);
         INSERT INTO message_reactions VALUES (102,1,2,'2020-01-02',1,11);",
    )
    .unwrap();

    let full = snapshot(&mut conn);
    assert_eq!(
        full.entries
            .iter()
            .map(|state| (
                state.conversation,
                state.unread_message_count,
                state.has_unread_mention,
                state.has_unread_reaction
            ))
            .collect::<Vec<_>>(),
        [
            (scope(1, None), 3, false, false),
            (scope(1, Some(10)), 1, false, false),
            (scope(1, Some(11)), 0, false, true),
            (scope(1, Some(12)), 1, true, false),
            (scope(2, None), 0, true, false),
            (scope(3, None), 1, false, false),
            (scope(4, None), 1, false, false),
        ]
    );

    let (first, collections) = page(&mut conn, None, 1);
    assert_eq!(first.as_slice(), &full.entries[..2]);
    assert_eq!(collections.as_deref(), Some(full.collections.as_slice()));
    let groups = collection(&full, Group, false, false);
    assert_eq!(
        (
            groups.unread_message_count,
            groups.unread_conversation_count
        ),
        (5, 3)
    );
    assert!(groups.has_unread_mention);

    for (index, previous) in full.entries.iter().enumerate() {
        let (later, collections) = page(&mut conn, Some(previous.conversation), 1);
        assert!(collections.is_none());
        assert_eq!(
            later.as_slice(),
            &full.entries[index + 1..(index + 3).min(full.entries.len())]
        );
    }
}

#[test]
fn root_with_only_system_events_can_restart_without_reappearing_in_lists_or_badges() {
    let Some(mut conn) = database() else {
        return;
    };
    conn.batch_execute(
        "INSERT INTO groups (id) VALUES (1);
         INSERT INTO group_membership (chat_id, last_read_message_id) VALUES (1,10);
         INSERT INTO messages (id, chat_id, reply_root_id, message_type, sender_uid)
             VALUES (10,1,NULL,'text',2), (11,1,10,'system',1);
         INSERT INTO thread_user_states (chat_id, thread_root_id, subscribed) VALUES (1,10,TRUE);
         INSERT INTO message_mentions VALUES (1,10,11,1);
         INSERT INTO message_reactions VALUES (11,1,2,'2020-01-06',1,10);",
    )
    .unwrap();
    let requested = [scope(1, Some(10))];
    let selected = load_selected(&mut conn, 1, &requested, Selection::Unread).unwrap();
    let state = &selected[0];
    assert_eq!(state.subscribed, Some(true));
    assert_eq!(state.unread_message_count, 0);
    assert!(!state.has_unread_mention && !state.has_unread_reaction);
    assert!(load_selected(&mut conn, 1, &requested, Selection::List)
        .unwrap()
        .is_empty());
    assert!(snapshot(&mut conn).entries.is_empty());
}

#[test]
fn selected_scopes_keep_zeroes_and_use_actual_thread_state_and_eligibility() {
    let Some(mut conn) = database() else {
        return;
    };
    conn.batch_execute(
        "INSERT INTO groups (id, kind, membership_message_visibility) VALUES
             (1,'group','members'), (2,'dm','members'), (3,'group','members'), (4,'group','nobody');
         INSERT INTO group_membership (chat_id, last_read_message_id)
             VALUES (1,170), (2,212), (4,400);
         INSERT INTO messages (id, chat_id, reply_root_id, has_thread, is_published, deleted_at, system_kind) VALUES
             (10,1,NULL,TRUE,TRUE,'2020-01-06',NULL), (20,1,NULL,TRUE,TRUE,NULL,NULL),
             (30,1,NULL,TRUE,FALSE,NULL,NULL), (40,1,NULL,FALSE,TRUE,NULL,NULL),
             (41,1,NULL,FALSE,TRUE,'2020-01-06',NULL), (42,1,NULL,FALSE,TRUE,NULL,'member_joined'),
             (50,1,20,TRUE,TRUE,NULL,NULL), (60,1,NULL,TRUE,TRUE,NULL,NULL),
             (70,1,NULL,TRUE,TRUE,NULL,NULL), (110,1,10,FALSE,TRUE,NULL,NULL),
             (120,1,20,FALSE,TRUE,NULL,NULL), (121,1,20,FALSE,TRUE,NULL,NULL),
             (160,1,60,FALSE,TRUE,NULL,NULL), (170,1,70,FALSE,TRUE,'2020-01-06',NULL),
             (210,2,NULL,TRUE,TRUE,NULL,NULL), (211,2,210,FALSE,TRUE,NULL,NULL),
             (212,2,NULL,FALSE,TRUE,NULL,NULL), (310,3,NULL,TRUE,TRUE,NULL,NULL),
             (401,4,NULL,FALSE,TRUE,NULL,'member_joined');
         UPDATE messages SET message_type = 'system' WHERE id = 42;
         UPDATE messages SET sender_uid = 1 WHERE id IN (110,120,160,170,211);
         INSERT INTO thread_user_states
             (chat_id, thread_root_id, subscribed, archived, last_read_message_id, last_reactions_read_at) VALUES
             (1,20,FALSE,TRUE,120,'2020-01-03'), (1,60,TRUE,FALSE,160,'2020-01-05');
         INSERT INTO message_mentions VALUES
             (1,10,110,1), (1,20,120,1), (2,210,211,1), (2,NULL,212,1);
         INSERT INTO message_reactions VALUES
             (110,1,2,'2020-01-01',1,10), (120,1,2,'2020-01-03',1,20), (160,1,1,'2020-01-06',1,60),
             (170,1,2,'2020-01-09',1,70), (211,1,2,'2020-01-01',2,210);",
    )
    .unwrap();

    let accessible = [
        scope(1, Some(20)),
        scope(1, Some(10)),
        scope(1, Some(70)),
        scope(2, Some(210)),
        scope(2, None),
        scope(4, None),
        scope(1, Some(60)),
        scope(1, Some(40)),
    ];
    let inaccessible = [
        scope(3, None),
        scope(3, Some(310)),
        scope(1, Some(310)),
        scope(1, Some(30)),
        scope(1, Some(41)),
        scope(1, Some(42)),
        scope(1, Some(50)),
        scope(1, Some(999)),
    ];
    let requested: Vec<_> = inaccessible.into_iter().chain(accessible).collect();
    let selected = conn
        .build_transaction()
        .read_only()
        .repeatable_read()
        .run(|conn| load_selected(conn, 1, &requested, Selection::Unread))
        .unwrap();
    assert_eq!(
        selected
            .iter()
            .map(|state| state.conversation)
            .collect::<Vec<_>>(),
        accessible
    );

    let unsubscribed = &selected[0];
    assert_eq!(unsubscribed.subscribed, Some(false));
    assert!(unsubscribed.archived && unsubscribed.muted);
    assert_eq!(unsubscribed.last_read_message_id, Some(120));
    assert_eq!(
        unsubscribed.reactions_read_at,
        Some(timestamp("2020-01-03T00:00:00Z"))
    );
    assert_eq!(unsubscribed.unread_message_count, 1);
    assert!(!unsubscribed.has_unread_mention && !unsubscribed.has_unread_reaction);

    let no_state = &selected[1];
    assert_eq!(no_state.subscribed, Some(false));
    assert!(!no_state.archived && !no_state.muted);
    assert_eq!(no_state.last_read_message_id, None);
    assert_eq!(no_state.reactions_read_at, None);
    assert_eq!(no_state.unread_message_count, 0);
    assert!(no_state.has_unread_mention && no_state.has_unread_reaction);

    let dm_thread = &selected[3];
    assert_eq!(dm_thread.category, Thread);
    assert_eq!(dm_thread.unread_message_count, 0);
    assert!(!dm_thread.has_unread_mention && dm_thread.has_unread_reaction);
    assert_eq!(selected[4].category, Dm);
    assert_eq!(selected[4].subscribed, None);
    assert_eq!(selected[6].subscribed, Some(true));
    let new_thread = &selected[7];
    assert_eq!(new_thread.category, Thread);
    assert_eq!(new_thread.subscribed, Some(false));
    assert_eq!(new_thread.last_read_message_id, None);
    assert_eq!(new_thread.reactions_read_at, None);
    for index in [2, 4, 5, 6, 7] {
        let zero = &selected[index];
        assert_eq!(zero.unread_message_count, 0);
        assert!(!zero.has_unread_mention && !zero.has_unread_reaction);
    }
    assert_eq!(
        crate::schema::thread_user_states::table
            .count()
            .get_result::<i64>(&mut conn)
            .unwrap(),
        2
    );
}
