use super::*;

fn start(deps: &Dependencies, conn: &mut PgConnection, uid: i32) -> (String, ListMap) {
    let reset = deps.page(conn, uid, None, 100);
    let mut token = cursor(&reset).to_owned();
    let mut map = BTreeMap::new();
    loop {
        let page = deps.page(conn, uid, Some(&token), 100);
        assert!(page["reset"].is_null());
        apply(&mut map, &page);
        token = cursor(&page).to_owned();
        if page["complete"] == true {
            return (token, map);
        }
    }
}

fn delta(
    deps: &Dependencies,
    conn: &mut PgConnection,
    uid: i32,
    token: &mut String,
    map: &mut ListMap,
    chats: &[i64],
    roots: &[(i64, bool)],
) -> Value {
    let page = deps.page(conn, uid, Some(token), 100);
    assert!(page["reset"].is_null(), "{page}");
    assert_eq!(page["complete"], true, "{page}");
    apply(map, &page);
    *token = cursor(&page).to_owned();
    assert_legacy_parity(deps, conn, uid, map, chats, roots);
    page
}

#[tokio::test]
async fn membership_notices_and_display_preferences_leave_the_list_cursor_unchanged() {
    use crate::schema::message_sync_head;
    use diesel::prelude::*;

    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
        INSERT INTO groups(id,name) VALUES (10,'notices');
        INSERT INTO group_membership(chat_id,uid) VALUES (10,4305);
        COMMIT;",
    )
    .unwrap();
    let deps = Dependencies::new();
    let (mut token, mut map) = start(&deps, &mut conn, UID);
    let initial = token.clone();
    for sql in [
        "INSERT INTO messages(id,chat_id,sender_uid,message_type,system_kind,client_generated_id,created_at)
         VALUES (101,10,4306,'system','member_joined','member-notice',now())",
        "INSERT INTO user_extra(uid,first_seen_at,last_seen_at,show_membership_messages) VALUES (4305,now(),now(),false)",
        "UPDATE user_extra SET show_membership_messages=true WHERE uid=4305",
    ] {
        conn.batch_execute(sql).unwrap();
        let page = delta(&deps, &mut conn, UID, &mut token, &mut map, &[10], &[]);
        for field in ["chats", "threads", "removed", "unreadStates"] {
            assert!(array(&page, field).is_empty(), "{sql}: {page}");
        }
        assert_eq!(token, initial, "{sql}");
    }
    let head = message_sync_head::table
        .find(10_i64)
        .select(message_sync_head::head)
        .first::<i64>(&mut conn)
        .unwrap();
    assert!(head > 0);
}

#[tokio::test]
async fn list_sync_dependency_dm_receipt_patches_respect_privacy_for_both_participants() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute("BEGIN;
        INSERT INTO groups(id,name,kind,dm_uid1,dm_uid2) VALUES (10,'dm','dm',4305,4306);
        INSERT INTO group_membership(chat_id,uid) VALUES (10,4305),(10,4306);
        INSERT INTO friendships(uid1,uid2,initiated_by) VALUES (4305,4306,4305);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread)
        VALUES (101,10,4305,'text','root','dm-root',now(),true), (102,10,4305,'text','tail','dm-tail',now(),false);
        UPDATE groups SET last_message_id=102 WHERE id=10;
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed) VALUES (10,101,4305,true);
        COMMIT;").unwrap();
    let deps = Dependencies::new();
    let (mut a, mut ma) = start(&deps, &mut conn, UID);
    let (mut b, mut mb) = start(&deps, &mut conn, 4306);
    assert_legacy_parity(&deps, &mut conn, UID, &ma, &[10], &[(101, false)]);
    assert_legacy_parity(&deps, &mut conn, 4306, &mb, &[10], &[]);
    // The second participant is not subscribed, but can still share its receipt.
    for (sql, expected) in [
        ("INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,last_read_receipt_message_id) VALUES (10,101,4306,false,101)", Some("101")),
        ("UPDATE thread_user_states SET last_read_receipt_message_id=NULL WHERE chat_id=10 AND thread_root_id=101 AND uid=4306", None),
        ("UPDATE thread_user_states SET last_read_receipt_message_id=101 WHERE chat_id=10 AND thread_root_id=101 AND uid=4306", Some("101")),
        ("DELETE FROM thread_user_states WHERE chat_id=10 AND thread_root_id=101 AND uid=4306", None),
        ("INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,last_read_receipt_message_id) VALUES (10,101,4306,false,101)", Some("101")),
    ] {
        conn.batch_execute(sql).unwrap();
        let page = delta(&deps, &mut conn, UID, &mut a, &mut ma, &[10], &[(101, false)]);
        for field in ["chats", "threads", "removed"] {
            assert!(array(&page, field).is_empty(), "{sql}: {page}");
        }
        let patches = array(&page, "unreadStates");
        assert_eq!(patches.len(), 1, "{sql}: {page}");
        assert_eq!(patches[0]["chatId"], "10");
        assert_eq!(patches[0]["threadId"], "101");
        assert_eq!(patches[0]["peerLastReadMessageId"], json!(expected), "{sql}");
        let own = delta(&deps, &mut conn, 4306, &mut b, &mut mb, &[10], &[]);
        assert!(array(&own, "threads").is_empty(), "{sql}: {own}");
        assert!(array(&own, "unreadStates").is_empty(), "{sql}: {own}");
    }
    // The converse does not stamp the unsubscribed participant's list.
    conn.batch_execute(
        "UPDATE thread_user_states SET last_read_receipt_message_id=101
         WHERE chat_id=10 AND thread_root_id=101 AND uid=4305",
    )
    .unwrap();
    delta(
        &deps,
        &mut conn,
        UID,
        &mut a,
        &mut ma,
        &[10],
        &[(101, false)],
    );
    let unsubscribed_at = b.clone();
    let unsubscribed = delta(&deps, &mut conn, 4306, &mut b, &mut mb, &[10], &[]);
    assert!(array(&unsubscribed, "unreadStates").is_empty());
    assert_eq!(cursor(&unsubscribed), unsubscribed_at);

    for (sql, expected) in [
        ("UPDATE group_membership SET last_read_receipt_message_id=101 WHERE chat_id=10 AND uid=4306", Some("101")),
        ("UPDATE group_membership SET last_read_receipt_message_id=NULL WHERE chat_id=10 AND uid=4306", None),
        ("UPDATE group_membership SET last_read_receipt_message_id=102 WHERE chat_id=10 AND uid=4306", Some("102")),
    ] {
        conn.batch_execute(sql).unwrap();
        let page = delta(&deps, &mut conn, UID, &mut a, &mut ma, &[10], &[(101, false)]);
        for field in ["chats", "threads", "removed"] {
            assert!(array(&page, field).is_empty(), "{sql}: {page}");
        }
        let patches = array(&page, "unreadStates");
        assert_eq!(patches.len(), 1, "{sql}: {page}");
        assert_eq!(patches[0]["chatId"], "10");
        assert!(patches[0]["threadId"].is_null());
        assert_eq!(patches[0]["peerLastReadMessageId"], json!(expected), "{sql}");
        delta(&deps, &mut conn, 4306, &mut b, &mut mb, &[10], &[]);
    }
    let chat = ("10".to_owned(), "0".to_owned());
    let thread = ("10".to_owned(), "101".to_owned());
    for (sql, expected_chat, expected_thread) in [
        ("UPDATE friendships SET uid1_shares_read_receipts=false,uid2_shares_read_receipts=false WHERE uid1=4305 AND uid2=4306", None, None),
        ("UPDATE friendships SET uid1_shares_read_receipts=true,uid2_shares_read_receipts=true WHERE uid1=4305 AND uid2=4306", Some("102"), Some("101")),
        ("DELETE FROM friendships WHERE uid1=4305 AND uid2=4306", None, None),
        ("UPDATE group_membership SET last_read_receipt_message_id=101 WHERE chat_id=10 AND uid=4306", None, None),
        ("INSERT INTO friendships(uid1,uid2,initiated_by) VALUES (4305,4306,4305)", Some("101"), Some("101")),
        ("INSERT INTO blocks(blocker_uid,blocked_uid) VALUES (4305,4306)", None, None),
        ("DELETE FROM blocks WHERE blocker_uid=4305 AND blocked_uid=4306", Some("101"), Some("101")),
        ("INSERT INTO user_extra(uid,first_seen_at,last_seen_at) VALUES (4306,now(),now())", Some("101"), Some("101")),
        ("UPDATE user_extra SET read_receipt_visibility='nobody' WHERE uid=4306", None, None),
        ("DELETE FROM user_extra WHERE uid=4306", Some("101"), Some("101")),
    ] {
        conn.batch_execute(sql).unwrap();
        let previous_cursor = a.clone();
        let page = delta(&deps, &mut conn, UID, &mut a, &mut ma, &[10], &[(101, false)]);
        if sql.starts_with("UPDATE group_membership") {
            for field in ["chats", "threads", "unreadStates", "removed"] {
                assert!(array(&page, field).is_empty(), "{sql}: {page}");
            }
            assert_eq!(cursor(&page), previous_cursor);
        }
        assert_eq!(ma[&chat]["peerLastReadMessageId"], json!(expected_chat), "{sql}");
        assert_eq!(ma[&thread]["peerLastReadMessageId"], json!(expected_thread), "{sql}");
        delta(&deps, &mut conn, 4306, &mut b, &mut mb, &[10], &[]);
    }
}

#[tokio::test]
async fn list_sync_dependency_shared_avatar_scope_and_identity() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute("BEGIN;
        INSERT INTO media(id,content_type,storage_key,size,created_at,purpose) VALUES (501,'image/png','avatar-one',1,now(),'avatar'),(502,'image/png','avatar-two',1,now(),'avatar');
        INSERT INTO groups(id,name,avatar_image_id) VALUES (10,'one',501),(20,'two',501),(30,'three',502);
        INSERT INTO group_membership(chat_id,uid) VALUES (10,4305),(20,4305),(30,4305);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread) VALUES (101,10,4305,'text','root','avatar-root',now(),true);
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed) VALUES (10,101,4305,true);
        COMMIT;").unwrap();
    let deps = Dependencies::new();
    let (mut token, mut map) = start(&deps, &mut conn, UID);
    for (sql, expected_chats, expected_threads) in [
        (
            "UPDATE groups SET name='renamed' WHERE id=10",
            vec!["10"],
            1,
        ),
        (
            "UPDATE groups SET avatar_image_id=502 WHERE id=10",
            vec!["10"],
            1,
        ),
        (
            "UPDATE media SET deleted_at=now() WHERE id=501",
            vec!["20"],
            0,
        ),
        (
            "UPDATE media SET deleted_at=now() WHERE id=502",
            vec!["10", "30"],
            1,
        ),
    ] {
        conn.batch_execute(sql).unwrap();
        let page = delta(
            &deps,
            &mut conn,
            UID,
            &mut token,
            &mut map,
            &[10, 20, 30],
            &[(101, false)],
        );
        let mut ids: Vec<_> = array(&page, "chats")
            .iter()
            .map(|v| v["chatId"].as_str().unwrap())
            .collect();
        ids.sort_unstable();
        assert_eq!(ids, expected_chats, "{sql}");
        assert_eq!(array(&page, "threads").len(), expected_threads, "{sql}");
    }
}

#[tokio::test]
async fn list_sync_dependency_projection_and_thread_lifecycle() {
    use crate::features::messages::{dto::ListMessagesQuery, operations::load_history};
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute("BEGIN;
        INSERT INTO groups(id,name) VALUES (10,'dependencies');
        INSERT INTO group_membership(chat_id,uid) VALUES (10,4305);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread) VALUES (101,10,4306,'text','root','dep-root',now(),true),(110,10,4306,'text','tail','dep-tail',now(),false);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,reply_root_id) VALUES (102,10,4306,'text','reply','dep-reply',now(),101);
        INSERT INTO thread_meta(chat_id,thread_root_id,reply_count,last_reply_at) VALUES (10,101,1,now());
        UPDATE groups SET last_message_id=110 WHERE id=10;
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed) VALUES (10,101,4305,true);
        COMMIT;").unwrap();
    let deps = Dependencies::new();
    let (mut token, mut map) = start(&deps, &mut conn, UID);
    for sql in [
        "UPDATE messages SET message='edited',updated_at=now() WHERE id=110",
        "INSERT INTO message_reactions(message_id,user_uid,emoji,message_author_uid,chat_id) VALUES (110,4305,'👍',4306,10)",
        "INSERT INTO message_mentions(message_id,mentioned_uid,chat_id) VALUES (110,4305,10)",
        "DELETE FROM message_mentions WHERE message_id=110 AND mentioned_uid=4305",
        "UPDATE group_membership SET archived=true WHERE chat_id=10 AND uid=4305",
        "UPDATE group_membership SET role='admin' WHERE chat_id=10 AND uid=4305",
        "UPDATE groups SET membership_message_visibility='nobody' WHERE id=10",
    ] {
        conn.batch_execute(sql).unwrap();
        let page = delta(&deps, &mut conn, UID, &mut token, &mut map, &[10], &[(101,false)]);
        assert_eq!(array(&page, "chats").len(), 1, "{sql}");
        let history = load_history(UID, 10, ListMessagesQuery { before: None, around: None, after: None, max: None, thread_id: None }, &mut conn, &deps.inbox.media, &deps.inbox.avatars).await.unwrap();
        let selected = history.messages.iter().find(|m| m.id == 110).unwrap();
        assert_eq!(page["chats"][0]["lastMessage"], serde_json::to_value(selected).unwrap(), "{sql}");
    }
    // Maintenance changes are tested separately from message writes, including loss of the last reply.
    for sql in [
        "UPDATE thread_meta SET reply_count=7,last_reply_at=now() WHERE chat_id=10 AND thread_root_id=101",
        "DELETE FROM messages WHERE id=102",
        "UPDATE thread_meta SET reply_count=0,last_reply_at=NULL WHERE chat_id=10 AND thread_root_id=101",
    ] {
        conn.batch_execute(sql).unwrap();
        let page = delta(&deps, &mut conn, UID, &mut token, &mut map, &[10], &[(101,false)]);
        assert_eq!(array(&page, "threads").len(), 1, "{sql}");
    }
    for (sql, visible) in [
        ("UPDATE messages SET is_published=false WHERE id=101", false),
        ("UPDATE messages SET is_published=true WHERE id=101", true),
        ("UPDATE messages SET has_thread=false WHERE id=101", false),
        ("UPDATE messages SET has_thread=true WHERE id=101", true),
        ("UPDATE thread_user_states SET subscribed=false WHERE chat_id=10 AND thread_root_id=101 AND uid=4305", false),
        ("UPDATE thread_user_states SET subscribed=true WHERE chat_id=10 AND thread_root_id=101 AND uid=4305", true),
    ] {
        conn.batch_execute(sql).unwrap();
        let roots: &[(i64,bool)] = if visible { &[(101,false)] } else { &[] };
        let page = delta(&deps, &mut conn, UID, &mut token, &mut map, &[10], roots);
        if visible { assert_eq!(array(&page, "threads").len(), 1, "{sql}"); }
        else { assert!(array(&page, "removed").contains(&json!({"chatId":"10","threadId":"101"})), "{sql}"); }
    }
    conn.batch_execute("DELETE FROM group_membership WHERE chat_id=10 AND uid=4305")
        .unwrap();
    let page = delta(&deps, &mut conn, UID, &mut token, &mut map, &[], &[]);
    assert!(array(&page, "removed").contains(&json!({"chatId":"10"})));
    conn.batch_execute("INSERT INTO group_membership(chat_id,uid) VALUES (10,4305)")
        .unwrap();
    let page = delta(
        &deps,
        &mut conn,
        UID,
        &mut token,
        &mut map,
        &[10],
        &[(101, false)],
    );
    assert_eq!(array(&page, "threads").len(), 1);
    conn.batch_execute("BEGIN; DELETE FROM thread_meta WHERE chat_id=10 AND thread_root_id=101; DELETE FROM thread_user_states WHERE chat_id=10 AND thread_root_id=101; DELETE FROM messages WHERE id=101; COMMIT;").unwrap();
    let page = delta(&deps, &mut conn, UID, &mut token, &mut map, &[10], &[]);
    assert!(array(&page, "removed").contains(&json!({"chatId":"10","threadId":"101"})));
}
