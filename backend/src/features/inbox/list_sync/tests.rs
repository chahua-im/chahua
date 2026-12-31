use std::collections::{BTreeMap, BTreeSet};

use diesel::{connection::SimpleConnection, PgConnection};
use serde_json::{json, Value};

use super::{
    cursor::{Mode, Position, Revisions},
    Reader,
};
use crate::{
    errors::AppError,
    features::{
        authorization::Actor,
        inbox::{
            dto::{
                chats::ListChatsQuery,
                conversations::{ConversationRef, UnreadStatesRequest},
            },
            InboxApi,
        },
        messages::{
            dto::{threads::ListThreadsQuery, MessagePreview},
            threads::{self, operations::get_threads},
        },
    },
    metrics::Metrics,
    models::MessageType,
    services::{sync_cursor::CursorKey, sync_test_support::SyncFixture},
};

const UID: i32 = 4305;

type ListMap = BTreeMap<(String, String), Value>;

struct Dependencies {
    inbox: InboxApi,
    metrics: Metrics,
}

impl Dependencies {
    fn new() -> Self {
        let metrics = Metrics::new();
        Self {
            inbox: InboxApi::for_tests(&metrics),
            metrics,
        }
    }

    fn reader(&self) -> Reader<'_> {
        Reader {
            key: &self.inbox.cursor_key,
            media: &self.inbox.media,
            avatars: &self.inbox.avatars,
            stages: self.metrics.api.stages("test", "chats.difference"),
        }
    }

    fn page(&self, conn: &mut PgConnection, uid: i32, token: Option<&str>, limit: usize) -> Value {
        serde_json::to_value(
            self.reader()
                .difference_with_limit(conn, uid, token, limit)
                .unwrap(),
        )
        .unwrap()
    }
}

fn cursor(page: &Value) -> &str {
    page["cursor"].as_str().unwrap()
}
fn array<'a>(page: &'a Value, name: &str) -> &'a [Value] {
    page[name].as_array().unwrap()
}
fn position(deps: &Dependencies, page: &Value) -> Position {
    deps.inbox.cursor_key.decode(cursor(page)).unwrap()
}

fn item_key(item: &Value) -> (String, String) {
    (
        item["chatId"].as_str().unwrap().into(),
        item["threadId"].as_str().unwrap_or("0").into(),
    )
}

fn apply(map: &mut ListMap, page: &Value) {
    for item in array(page, "chats").iter().chain(array(page, "threads")) {
        map.insert(item_key(item), item.clone());
    }
    for state in array(page, "unreadStates") {
        let key = item_key(state);
        let entry = map
            .get_mut(&key)
            .unwrap_or_else(|| panic!("read patch without entry: {state}"));
        assert!(state.get("lastMessage").is_none() && state.get("lastReply").is_none());
        entry
            .as_object_mut()
            .unwrap()
            .extend(state.as_object().unwrap().clone());
    }
    for item in array(page, "removed") {
        let (chat, thread) = item_key(item);
        if item.get("threadId").is_some() {
            map.remove(&(chat, thread));
        } else {
            map.retain(|(id, _), _| id != &chat);
        }
    }
}

fn catch_up(
    deps: &Dependencies,
    conn: &mut PgConnection,
    mut token: String,
    limit: usize,
    map: &mut ListMap,
) -> String {
    for _ in 0..100 {
        let page = deps.page(conn, UID, Some(&token), limit);
        assert!(page["reset"].is_null(), "unexpected reset: {page}");
        apply(map, &page);
        token = cursor(&page).into();
        if page["complete"] == true {
            return token;
        }
    }
    panic!("sync did not terminate");
}

fn legacy_read_fields(item: &mut Value) {
    let fields = item.as_object_mut().unwrap();
    let count = fields.remove("unreadCount").unwrap();
    fields.insert("unreadMessageCount".into(), count);
    for (count, presence) in [
        ("unreadMentions", "hasUnreadMention"),
        ("unreadReactions", "hasUnreadReaction"),
    ] {
        let present = fields.remove(count).unwrap().as_i64().unwrap() > 0;
        fields.insert(presence.into(), json!(present));
    }
}

fn as_preview(mut message: Value) -> Value {
    if message.is_null() {
        return message;
    }
    if let Some(name) = message["forwardedFrom"]["sender"]["name"].as_str() {
        message["forwardedFromName"] = json!(name);
    }
    if message.get("mentions").is_none() {
        message["mentions"] = json!([]);
    }
    let mut preview: MessagePreview = serde_json::from_value(message).unwrap();
    // Full messages include file names for every attachment, previews only for a single file.
    if preview.message_type != MessageType::File || preview.attachments.len() != 1 {
        for attachment in &mut preview.attachments {
            attachment.file_name = None;
        }
    }
    serde_json::to_value(preview).unwrap()
}

fn assert_legacy_parity(
    deps: &Dependencies,
    conn: &mut PgConnection,
    uid: i32,
    projected: &ListMap,
    chats: &[i64],
    roots: &[(i64, bool)],
) {
    let mut expected = ListMap::new();
    for &id in chats {
        for archived in [false, true] {
            let response = deps
                .inbox
                .list(
                    conn,
                    &Actor::for_test(uid),
                    ListChatsQuery {
                        chat_id: Some(id),
                        limit: Some(10),
                        after: None,
                        archived: Some(archived),
                    },
                    deps.metrics.api.stages("test", "chats.list"),
                )
                .unwrap();
            for chat in response.chats {
                let mut item = serde_json::to_value(chat).unwrap();
                legacy_read_fields(&mut item);
                let fields = item.as_object_mut().unwrap();
                let id = fields.remove("id").unwrap();
                let muted = fields.remove("isMuted").unwrap();
                for setting in ["mutedUntil", "muteOverride"] {
                    if fields.get(setting).is_some_and(Value::is_null) {
                        fields.remove(setting);
                    }
                }
                fields.insert("chatId".into(), id);
                fields.insert("threadId".into(), Value::Null);
                fields.insert("muted".into(), muted);
                fields.insert("category".into(), fields["kind"].clone());
                expected.insert(item_key(&item), item);
            }
        }
    }
    for &(root, archived) in roots {
        let response = get_threads(
            uid,
            ListThreadsQuery {
                root_id: Some(root),
                limit: Some(10),
                before: None,
                archived: Some(archived),
            },
            conn,
            &deps.inbox.media,
            &deps.inbox.avatars,
        )
        .unwrap();
        for thread in response.threads {
            let mut item = serde_json::to_value(thread).unwrap();
            legacy_read_fields(&mut item);
            item["threadId"] = item["threadRootMessage"]["id"].clone();
            item["category"] = json!("thread");
            item["subscribed"] = json!(true);
            item["muted"] = json!(item["archived"] == true || item["muted"] == true);
            expected.insert(item_key(&item), item);
        }
    }
    let mut comparable = projected.clone();
    for item in comparable.values_mut() {
        let fields = item.as_object_mut().unwrap();
        // Legacy lists did not expose the reactions acknowledgement cursor.
        fields.remove("reactionsReadAt");
        let message_key = if fields.contains_key("lastReply") {
            "lastReply"
        } else {
            "lastMessage"
        };
        let full = fields.remove(message_key).unwrap();
        fields.insert(message_key.into(), as_preview(full));
    }
    assert_eq!(comparable, expected);
}

#[tokio::test]
async fn list_sync_baseline_keyset_retry_and_catchup_match_legacy_projections() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute("BEGIN;
        INSERT INTO groups(id,name) VALUES (10,'one'),(20,'two'),(30,'three');
        INSERT INTO group_membership(chat_id,uid) VALUES (10,4305),(20,4305),(30,4305);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread)
        VALUES (101,10,4305,'text','first','root-101',now(),true),
               (102,10,4305,'text','second','root-102',now(),true),
               (201,20,4305,'text','third','root-201',now(),true);
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,subscribed_at,archived)
        VALUES (10,101,4305,true,'2020-01-01',false),(20,201,4305,true,'2020-01-01',true);
        COMMIT;").unwrap();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 2);
    assert_eq!(reset["reset"], "noBaseline");
    let start = cursor(&reset).to_owned();
    let page = deps.page(&mut conn, UID, Some(&start), 2);
    assert_eq!(page["complete"], false);
    let retry = deps.page(&mut conn, UID, Some(&start), 2);
    assert_eq!(page, retry);
    let mut staged = BTreeMap::new();
    apply(&mut staged, &page);
    conn.batch_execute("BEGIN;
        DELETE FROM group_membership WHERE chat_id=10 AND uid=4305;
        UPDATE group_membership SET archived=true WHERE chat_id=20 AND uid=4305;
        INSERT INTO groups(id,name) VALUES (5,'behind');
        INSERT INTO group_membership(chat_id,uid) VALUES (5,4305);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread)
          VALUES (51,5,4305,'text','new root','root-51',now(),true);
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,subscribed_at,archived)
          VALUES (5,51,4305,true,'2020-01-01',false);
        COMMIT;").unwrap();
    let next = deps.page(&mut conn, UID, Some(cursor(&page)), 2);
    assert_eq!(position(&deps, &next).at, position(&deps, &reset).at);
    apply(&mut staged, &next);
    let done = catch_up(&deps, &mut conn, cursor(&next).into(), 2, &mut staged);
    assert_legacy_parity(
        &deps,
        &mut conn,
        UID,
        &staged,
        &[5, 20, 30],
        &[(51, false), (201, true)],
    );
    let empty = deps.page(&mut conn, UID, Some(&done), 2);
    assert_eq!(empty["complete"], true);
    for name in ["chats", "threads", "unreadStates", "removed"] {
        assert!(array(&empty, name).is_empty());
    }
}

#[tokio::test]
async fn list_sync_empty_account_and_cursor_fences() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 2);
    assert_eq!(reset["reset"], "noBaseline");
    let baseline = deps.page(&mut conn, UID, Some(cursor(&reset)), 2);
    assert_eq!(baseline["complete"], false);
    assert_eq!(position(&deps, &baseline).mode, Mode::Delta { upper: None });
    let delta = deps.page(&mut conn, UID, Some(cursor(&baseline)), 2);
    assert_eq!(delta["complete"], true);
    for bad in [
        "bad".to_owned(),
        "x".repeat(513),
        CursorKey::new(b"list-test-secret", b"chahua.message-sync.cursor.v1")
            .encode(&position(&deps, &delta)),
        deps.inbox.cursor_key.encode(&json!({"bad":true})),
        deps.inbox.cursor_key.encode(&json!({
            "e": position(&deps, &delta).e, "u": UID, "s": 0,
            "mode": {"kind": "delta"}
        })),
    ] {
        let page = deps.page(&mut conn, UID, Some(&bad), 2);
        assert_eq!(page["reset"], "invalidCursor");
        assert_eq!(page["complete"], false);
        for name in ["chats", "threads", "unreadStates", "removed"] {
            assert!(array(&page, name).is_empty());
        }
        assert!(matches!(
            position(&deps, &page).mode,
            Mode::Baseline { last: None }
        ));
    }
    let current = position(&deps, &delta);
    let mut altered = current;
    let token = cursor(&delta);
    let mut tampered = token.as_bytes().to_vec();
    let index = token.find('.').unwrap() + 1;
    tampered[index] = if tampered[index] == b'A' { b'B' } else { b'A' };
    assert_eq!(
        deps.page(
            &mut conn,
            UID,
            Some(std::str::from_utf8(&tampered).unwrap()),
            2
        )["reset"],
        "invalidCursor"
    );
    altered.u += 1;
    assert_eq!(
        deps.page(
            &mut conn,
            UID,
            Some(&deps.inbox.cursor_key.encode(&altered)),
            2
        )["reset"],
        "invalidCursor"
    );
    altered = current;
    altered.e = uuid::Uuid::new_v4();
    assert_eq!(
        deps.page(
            &mut conn,
            UID,
            Some(&deps.inbox.cursor_key.encode(&altered)),
            2
        )["reset"],
        "epochChanged"
    );
    for at in [
        Revisions {
            shared: 1,
            personal: 0,
        },
        Revisions {
            shared: 0,
            personal: 1,
        },
        Revisions {
            shared: -1,
            personal: 0,
        },
        Revisions {
            shared: 0,
            personal: -1,
        },
    ] {
        altered = Position { at, ..current };
        assert_eq!(
            deps.page(
                &mut conn,
                UID,
                Some(&deps.inbox.cursor_key.encode(&altered)),
                2
            )["reset"],
            "invalidCursor"
        );
    }
    conn.batch_execute(
        "UPDATE list_sync_meta SET head=9;
         INSERT INTO list_sync_account(uid,head,retained_after) VALUES (4305,2,1);",
    )
    .unwrap();
    altered = Position {
        at: Revisions {
            shared: 0,
            personal: 1,
        },
        ..current
    };
    assert!(deps.page(
        &mut conn,
        UID,
        Some(&deps.inbox.cursor_key.encode(&altered)),
        2
    )["reset"]
        .is_null());
    for upper in [
        Revisions {
            shared: 10,
            personal: 2,
        },
        Revisions {
            shared: 9,
            personal: 3,
        },
        Revisions {
            shared: 9,
            personal: 0,
        },
    ] {
        altered.mode = Mode::Delta { upper: Some(upper) };
        assert_eq!(
            deps.page(
                &mut conn,
                UID,
                Some(&deps.inbox.cursor_key.encode(&altered)),
                2
            )["reset"],
            "invalidCursor"
        );
    }
    altered = Position {
        at: Revisions {
            shared: 9,
            personal: 0,
        },
        ..current
    };
    assert_eq!(
        deps.page(
            &mut conn,
            UID,
            Some(&deps.inbox.cursor_key.encode(&altered)),
            2
        )["reset"],
        "expired"
    );
    conn.batch_execute("UPDATE list_sync_account SET reset_after=2 WHERE uid=4305")
        .unwrap();
    for mode in [Mode::Delta { upper: None }, Mode::Baseline { last: None }] {
        altered.at.personal = 1;
        altered.mode = mode;
        let page = deps.page(
            &mut conn,
            UID,
            Some(&deps.inbox.cursor_key.encode(&altered)),
            2,
        );
        assert_eq!(page["reset"], "accountChanged");
        assert_eq!(
            position(&deps, &page).at,
            Revisions {
                shared: 9,
                personal: 2
            }
        );
    }
}

#[tokio::test]
async fn list_sync_whole_positions_bound_hydration_not_backlog() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 100);
    let baseline = deps.page(&mut conn, UID, Some(cursor(&reset)), 100);
    let start = cursor(&baseline).to_owned();
    conn.batch_execute("INSERT INTO list_sync_account(uid,head) VALUES (4305,2);
        INSERT INTO list_sync_personal(uid,chat_id,thread_root_id,seq,full_seq,removed,recorded_at)
        SELECT 4305,id,0,seq,seq,true,now()
        FROM (SELECT id,CASE WHEN id<=99 THEN 1 ELSE 2 END AS seq FROM generate_series(1,199) id) stamps;").unwrap();
    let first = deps.page(&mut conn, UID, Some(&start), 100);
    assert_eq!(array(&first, "removed").len(), 99);
    assert_eq!(first["complete"], false);
    assert_eq!(array(&first, "removed")[0].as_object().unwrap().len(), 1);
    let second = deps.page(&mut conn, UID, Some(cursor(&first)), 100);
    assert_eq!(array(&second, "removed").len(), 100);
    assert_eq!(second["complete"], true);
    assert_eq!(deps.page(&mut conn, UID, Some(&start), 100), first);
    conn.batch_execute(
        "TRUNCATE list_sync_personal; UPDATE list_sync_account SET head=3 WHERE uid=4305;
        INSERT INTO list_sync_personal(uid,chat_id,thread_root_id,seq,full_seq,removed,recorded_at)
        SELECT 4305,id,0,3,3,true,now() FROM generate_series(1,1000) id;",
    )
    .unwrap();
    let thousand = deps.page(&mut conn, UID, Some(cursor(&second)), 100);
    assert!(thousand["reset"].is_null());
    assert_eq!(array(&thousand, "removed").len(), 1000);
    conn.batch_execute("UPDATE list_sync_account SET head=4 WHERE uid=4305;
        UPDATE list_sync_personal SET seq=4,full_seq=4;
        INSERT INTO list_sync_personal(uid,chat_id,thread_root_id,seq,full_seq,removed,recorded_at) VALUES (4305,1001,0,4,4,true,now());").unwrap();
    let too_large = deps.page(&mut conn, UID, Some(cursor(&thousand)), 100);
    assert_eq!(too_large["reset"], "tooLarge");
    for name in ["chats", "threads", "unreadStates", "removed"] {
        assert!(array(&too_large, name).is_empty());
    }
    conn.batch_execute(
        "TRUNCATE list_sync_personal; UPDATE list_sync_account SET head=24 WHERE uid=4305;
        INSERT INTO list_sync_personal(uid,chat_id,thread_root_id,seq,full_seq,removed,recorded_at)
        SELECT 4305,id,0,seq,seq,true,now()
        FROM (SELECT id,5+(id-1)/100 AS seq FROM generate_series(1,2000) id) stamps;",
    )
    .unwrap();
    let mut token = cursor(&thousand).to_owned();
    let mut count = 0;
    loop {
        let page = deps.page(&mut conn, UID, Some(&token), 100);
        assert!(page["reset"].is_null());
        assert!(array(&page, "removed").len() <= 100);
        count += array(&page, "removed").len();
        token = cursor(&page).into();
        if page["complete"] == true {
            break;
        }
        assert!(count <= 2000);
    }
    assert_eq!(count, 2000);
}

#[tokio::test]
async fn list_sync_bounded_shared_replay_does_not_starve_personal_or_skip_newer_stamps() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    let deps = Dependencies::new();
    conn.batch_execute(
        "BEGIN; INSERT INTO groups(id,name) VALUES (10,'one'),(20,'two'),(30,'three'),(40,'four');
         INSERT INTO group_membership(chat_id,uid) VALUES (10,4305),(20,4305),(30,4305),(40,4305),(10,4306);
         COMMIT;",
    )
    .unwrap();
    let reset = deps.page(&mut conn, UID, None, 100);
    let mut map = BTreeMap::new();
    let start = catch_up(&deps, &mut conn, cursor(&reset).into(), 100, &mut map);
    conn.batch_execute("UPDATE group_membership SET archived=true WHERE uid=4306")
        .unwrap();
    let quiet = deps.page(&mut conn, UID, Some(&start), 1);
    assert_eq!(cursor(&quiet), start);
    assert_eq!(quiet["complete"], true);

    // Separate autocommit transactions give each domain multiple positions.
    for sql in [
        "UPDATE groups SET name='first shared' WHERE id=10",
        "UPDATE groups SET name='second shared' WHERE id=20",
        "UPDATE groups SET name='third shared' WHERE id=30",
        "UPDATE group_membership SET archived=true WHERE uid=4305 AND chat_id=10",
        "UPDATE group_membership SET archived=true WHERE uid=4305 AND chat_id=40",
    ] {
        conn.batch_execute(sql).unwrap();
    }
    let first = deps.page(&mut conn, UID, Some(&start), 1);
    assert_eq!(first["chats"][0]["chatId"], "10");
    let start_position: Position = deps.inbox.cursor_key.decode(&start).unwrap();
    let first_position = position(&deps, &first);
    assert_eq!(first_position.at.personal, start_position.at.personal);
    let Mode::Delta { upper: Some(upper) } = first_position.mode else {
        panic!("incomplete replay must pin its two bounds");
    };
    apply(&mut map, &first);

    // Move an unserved stamp in each domain outside the run. Neither domain
    // may advance past its original bound to the replacement stamp.
    conn.batch_execute(
        "BEGIN; UPDATE groups SET name='after bound' WHERE id=20;
         UPDATE group_membership SET muted_until='2100-01-01' WHERE uid=4305 AND chat_id=40;
         COMMIT;",
    )
    .unwrap();
    let second = deps.page(&mut conn, UID, Some(cursor(&first)), 1);
    assert_eq!(second["chats"][0]["chatId"], "30");
    assert_eq!(second["complete"], false);
    apply(&mut map, &second);
    let third = deps.page(&mut conn, UID, Some(cursor(&second)), 1);
    assert_eq!(third["chats"][0]["chatId"], "10");
    assert_eq!(third["chats"][0]["archived"], true);
    assert_eq!(third["complete"], true);
    assert_eq!(position(&deps, &third).at, upper);
    apply(&mut map, &third);

    let last = deps.page(&mut conn, UID, Some(cursor(&third)), 2);
    assert_eq!(array(&last, "chats").len(), 2);
    assert_eq!(last["complete"], true);
    apply(&mut map, &last);
    assert_legacy_parity(&deps, &mut conn, UID, &map, &[10, 20, 30, 40], &[]);
}

#[tokio::test]
async fn list_sync_projection_matches_legacy_and_history_with_hidden_tail_and_mixed_threads() {
    use crate::features::messages::{dto::ListMessagesQuery, operations::load_history};
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute("BEGIN;
        INSERT INTO groups(id,name,membership_message_visibility) VALUES (10,'projection','nobody');
        INSERT INTO group_membership(chat_id,uid) VALUES (10,4305);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread)
        VALUES (101,10,4306,'text','redacted root','redacted',now(),true),
               (102,10,4306,'text','archived root','archived',now(),true),
               (110,10,4306,'text','visible tail','visible',now(),false);
        UPDATE messages SET deleted_at=now() WHERE id=101;
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,reply_root_id)
        VALUES (103,10,4306,'text','reply one','reply-one',now(),101),
               (104,10,4306,'text','reply two','reply-two',now(),102);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,system_kind,message,client_generated_id,created_at)
        VALUES (111,10,4306,'system','member_joined','hidden','hidden',now());
        UPDATE groups SET last_message_id=110 WHERE id=10;
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,subscribed_at,archived)
        VALUES (10,101,4305,true,'2020-01-01',false),(10,102,4305,true,'2020-01-01',true);
        UPDATE thread_user_states SET muted=true WHERE thread_root_id=101;
        INSERT INTO attachments(id,kind,external_reference,size,created_at)
        VALUES (501,'image/png','test',1,now()),(502,'image/png','reply-test',1,now());
        INSERT INTO message_attachments(message_id,attachment_id,position) VALUES (110,501,0),(103,502,0);
        INSERT INTO message_reactions(message_id,user_uid,emoji,message_author_uid,chat_id,thread_id)
        VALUES (110,4305,'👍',4306,10,NULL),(103,4305,'👍',4306,10,101);
        UPDATE messages SET has_attachments=true, has_reactions=true WHERE id IN (110,103);
        COMMIT;").unwrap();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 100);
    let page = deps.page(&mut conn, UID, Some(cursor(&reset)), 100);
    let mut projected = BTreeMap::new();
    apply(&mut projected, &page);
    assert_legacy_parity(
        &deps,
        &mut conn,
        UID,
        &projected,
        &[10],
        &[(101, false), (102, true)],
    );
    let last_message = &page["chats"][0]["lastMessage"];
    assert_eq!(last_message["attachments"][0]["id"], "501");
    assert_eq!(last_message["reactions"][0]["emoji"], "👍");
    let history = load_history(
        UID,
        10,
        ListMessagesQuery {
            before: None,
            around: None,
            after: None,
            max: None,
            thread_id: None,
        },
        &mut conn,
        &deps.inbox.media,
        &deps.inbox.avatars,
    )
    .await
    .unwrap();
    let selected = history
        .messages
        .iter()
        .find(|message| message.id == 110)
        .unwrap();
    assert_eq!(*last_message, serde_json::to_value(selected).unwrap());
    assert!(!history.messages.iter().any(|message| message.id == 111));
    let threads = array(&page, "threads");
    for (root_id, reply_id) in [(101, 103), (102, 104)] {
        let root_key = root_id.to_string();
        let thread = threads
            .iter()
            .find(|thread| thread["threadId"] == root_key.as_str())
            .unwrap();
        assert!(thread["unreadMessageCount"].as_i64().unwrap() > 0);
        let history = load_history(
            UID,
            10,
            ListMessagesQuery {
                before: None,
                around: None,
                after: None,
                max: None,
                thread_id: Some(root_id),
            },
            &mut conn,
            &deps.inbox.media,
            &deps.inbox.avatars,
        )
        .await
        .unwrap();
        let reply = history
            .messages
            .iter()
            .find(|message| message.id == reply_id)
            .unwrap();
        assert_eq!(thread["lastReply"], serde_json::to_value(reply).unwrap());
        if root_id == 101 {
            assert_eq!(thread["threadRootMessage"]["isDeleted"], true);
            assert!(thread["threadRootMessage"]["message"].is_null());
            assert_eq!(thread["lastReply"]["attachments"][0]["id"], "502");
            assert_eq!(thread["lastReply"]["reactions"][0]["emoji"], "👍");
        }
    }

    conn.batch_execute(r#"BEGIN;
        INSERT INTO messages(id,chat_id,sender_uid,message_type,system_kind,message,client_generated_id,created_at)
        VALUES (112,10,4305,'system','message_pinned','{"text":"pinned","links":{"messageId":"103"}}','pin',now());
        INSERT INTO messages(id,chat_id,sender_uid,message_type,system_kind,reply_root_id,client_generated_id,created_at)
        VALUES (113,10,4305,'system','thread_message_pinned',101,'thread-pin',now());
        COMMIT;"#).unwrap();
    let delta = deps.page(&mut conn, UID, Some(cursor(&page)), 100);
    assert_eq!(cursor(&delta), cursor(&page));
    for field in ["chats", "threads", "unreadStates"] {
        assert!(array(&delta, field).is_empty());
    }
    assert_legacy_parity(
        &deps,
        &mut conn,
        UID,
        &projected,
        &[10],
        &[(101, false), (102, true)],
    );
    let fresh = deps.page(&mut conn, UID, Some(cursor(&reset)), 100);
    assert_eq!(fresh["chats"], page["chats"]);
    assert_eq!(fresh["threads"], page["threads"]);
}

#[tokio::test]
async fn list_sync_visibility_transitions_and_settings_are_replayed() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute("BEGIN;
        INSERT INTO groups(id,name) VALUES (10,'transitions');
        INSERT INTO group_membership(chat_id,uid,muted_until) VALUES (10,4305,now()-interval '1 day');
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread)
        VALUES (101,10,4306,'text','root','transition-root',now(),true);
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed) VALUES (10,101,4305,true);
        INSERT INTO user_extra(uid,first_seen_at,last_seen_at,mute_group_chats_by_default)
        VALUES (4305,now(),now(),true);
        COMMIT;").unwrap();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 100);
    let baseline = deps.page(&mut conn, UID, Some(cursor(&reset)), 100);
    assert_eq!(array(&baseline, "chats")[0]["muted"], true);
    assert_eq!(
        baseline["notificationSettings"]["muteGroupChatsByDefault"],
        true
    );
    let mut map = BTreeMap::new();
    apply(&mut map, &baseline);
    let mut token = catch_up(&deps, &mut conn, cursor(&baseline).into(), 100, &mut map);
    let status = threads::set_thread_muted(&mut conn, 10, 101, UID, true)
        .unwrap()
        .unwrap();
    assert!(status.subscribed && status.muted && !status.archived);
    assert!(threads::set_thread_muted(&mut conn, 10, 101, UID, true)
        .unwrap()
        .is_none());
    let muted = deps.page(&mut conn, UID, Some(&token), 100);
    assert_eq!(muted["threads"][0]["muted"], true);
    assert_eq!(muted["threads"][0]["archived"], false);
    apply(&mut map, &muted);
    token = cursor(&muted).into();
    assert!(threads::archive_thread(&mut conn, 10, 101, UID).unwrap());
    assert!(threads::unarchive_thread(&mut conn, 10, 101, UID).unwrap());
    let status = threads::get_subscription_state(&mut conn, 10, 101, UID)
        .unwrap()
        .unwrap();
    assert!(status.subscribed && status.muted && !status.archived);
    assert!(
        !threads::set_thread_muted(&mut conn, 10, 101, UID, false)
            .unwrap()
            .unwrap()
            .muted
    );
    conn.batch_execute(
        "BEGIN; UPDATE messages SET has_thread=false WHERE id=101;
         UPDATE thread_user_states SET archived=true WHERE thread_root_id=101 AND uid=4305;
         COMMIT;",
    )
    .unwrap();
    let vanished = deps.page(&mut conn, UID, Some(&token), 100);
    // The shared eligibility change and personal edit name the same removed thread.
    assert_eq!(
        vanished["removed"],
        json!([{"chatId":"10","threadId":"101"}])
    );
    apply(&mut map, &vanished);
    token = cursor(&vanished).into();
    conn.batch_execute("UPDATE messages SET has_thread=true WHERE id=101")
        .unwrap();
    let restored = deps.page(&mut conn, UID, Some(&token), 100);
    assert_eq!(array(&restored, "threads").len(), 1);
    apply(&mut map, &restored);
    token = cursor(&restored).into();
    conn.batch_execute(
        "UPDATE thread_user_states SET subscribed=false WHERE thread_root_id=101 AND uid=4305",
    )
    .unwrap();
    let unsubscribed = deps.page(&mut conn, UID, Some(&token), 100);
    assert!(array(&unsubscribed, "removed").contains(&json!({"chatId":"10","threadId":"101"})));
    token = cursor(&unsubscribed).into();
    conn.batch_execute(
        "UPDATE thread_user_states SET subscribed=true WHERE thread_root_id=101 AND uid=4305",
    )
    .unwrap();
    let resubscribed = deps.page(&mut conn, UID, Some(&token), 100);
    assert_eq!(array(&resubscribed, "threads").len(), 1);
    token = cursor(&resubscribed).into();
    conn.batch_execute("DELETE FROM group_membership WHERE chat_id=10 AND uid=4305")
        .unwrap();
    let left = deps.page(&mut conn, UID, Some(&token), 100);
    assert!(array(&left, "removed").contains(&json!({"chatId":"10"})));
    assert!(array(&left, "threads").is_empty());
    token = cursor(&left).into();
    // The still-subscribed state is deliberately left behind without membership.
    let missing = deps.page(&mut conn, UID, None, 100);
    let missing = deps.page(&mut conn, UID, Some(cursor(&missing)), 100);
    assert!(array(&missing, "threads").is_empty());
    conn.batch_execute("INSERT INTO group_membership(chat_id,uid) VALUES (10,4305)")
        .unwrap();
    let rejoined = deps.page(&mut conn, UID, Some(&token), 100);
    assert_eq!(array(&rejoined, "chats").len(), 1);
    assert_eq!(array(&rejoined, "threads").len(), 1);
    token = cursor(&rejoined).into();
    conn.batch_execute("UPDATE user_extra SET show_unread_message_count=true WHERE uid=4305")
        .unwrap();
    let display = deps.page(&mut conn, UID, Some(&token), 100);
    assert!(display["reset"].is_null());
    assert_eq!(display["complete"], true);
    assert_eq!(display["chatSettings"]["showUnreadMessageCount"], true);
    assert!(array(&display, "chats").is_empty());
    conn.batch_execute("UPDATE user_extra SET mute_group_chats_by_default=false WHERE uid=4305")
        .unwrap();
    let changed = deps.page(&mut conn, UID, Some(cursor(&display)), 100);
    assert_eq!(changed["reset"], "accountChanged");
    assert_eq!(
        changed["notificationSettings"]["muteGroupChatsByDefault"],
        false
    );
    let restart = deps.page(&mut conn, UID, Some(cursor(&changed)), 100);
    assert_eq!(array(&restart, "chats")[0]["muted"], false);
}

#[tokio::test]
async fn list_sync_read_only_pages_patch_chat_and_thread_without_resending_entries() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
        INSERT INTO groups(id,name) VALUES (10,'read cursors');
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread)
        VALUES (100,10,4305,'text','older','read-older',now(),false),
               (101,10,4305,'text','root','read-root',now(),true),
               (110,10,4306,'text','tail','read-tail',now(),false);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,reply_root_id)
        VALUES (102,10,4306,'text','reply','read-reply',now(),101),
               (103,10,4305,'text','last reply','read-last-reply',now(),101);
        UPDATE groups SET last_message_id=110 WHERE id=10;
        INSERT INTO group_membership(chat_id,uid,last_read_message_id,last_reactions_read_at)
        VALUES (10,4305,100,'2020-01-01T00:00:00Z');
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,last_read_message_id,last_reactions_read_at)
        VALUES (10,101,4305,true,101,'2020-01-01T00:00:00Z');
        INSERT INTO message_mentions(message_id,mentioned_uid,chat_id,thread_root_id)
        VALUES (110,4305,10,NULL),(102,4305,10,101);
        INSERT INTO message_reactions(message_id,user_uid,emoji,message_author_uid,chat_id,thread_id,created_at)
        VALUES (101,4306,'👍',4305,10,NULL,'2020-01-02T00:00:00Z'),
               (103,4306,'👍',4305,10,101,'2020-01-02T00:00:00Z');
        COMMIT;",
    )
    .unwrap();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 100);
    let mut map = ListMap::new();
    let start = catch_up(&deps, &mut conn, cursor(&reset).into(), 100, &mut map);
    for entry in map.values() {
        assert_eq!(entry["unreadMessageCount"], 2);
        assert_eq!(entry["hasUnreadMention"], true);
        assert_eq!(entry["hasUnreadReaction"], true);
    }
    assert_legacy_parity(&deps, &mut conn, UID, &map, &[10], &[(101, false)]);

    conn.batch_execute(
        "UPDATE group_membership
         SET last_read_message_id=110,last_reactions_read_at='2020-01-03T00:00:00Z'
         WHERE chat_id=10 AND uid=4305",
    )
    .unwrap();
    conn.batch_execute(
        "UPDATE thread_user_states
         SET last_read_message_id=103,last_reactions_read_at='2020-01-04T00:00:00Z'
         WHERE chat_id=10 AND thread_root_id=101 AND uid=4305",
    )
    .unwrap();
    let before: Position = deps.inbox.cursor_key.decode(&start).unwrap();
    let chat = deps.page(&mut conn, UID, Some(&start), 1);
    let thread = deps.page(&mut conn, UID, Some(cursor(&chat)), 1);
    assert_eq!(chat["complete"], false);
    assert_eq!(thread["complete"], true);
    assert_eq!(
        position(&deps, &thread).at,
        Revisions {
            shared: before.at.shared,
            personal: before.at.personal + 2,
        }
    );
    for (page, thread_id, category, read, reactions_read_at) in [
        (&chat, None, "group", "110", "2020-01-03T00:00:00Z"),
        (
            &thread,
            Some("101"),
            "thread",
            "103",
            "2020-01-04T00:00:00Z",
        ),
    ] {
        for field in ["chats", "threads", "removed"] {
            assert!(array(page, field).is_empty(), "{page}");
        }
        let patches = array(page, "unreadStates");
        assert_eq!(patches.len(), 1, "{page}");
        let state = &patches[0];
        assert_eq!(state["chatId"], "10");
        assert_eq!(state["threadId"], json!(thread_id));
        assert_eq!(state["category"], category);
        assert_eq!(state["lastReadMessageId"], read);
        assert_eq!(state["reactionsReadAt"], reactions_read_at);
        assert_eq!(state["unreadMessageCount"], 0);
        assert_eq!(state["hasUnreadMention"], false);
        assert_eq!(state["hasUnreadReaction"], false);
        apply(&mut map, page);
    }
    assert_legacy_parity(&deps, &mut conn, UID, &map, &[10], &[(101, false)]);
}

#[test]
fn list_sync_pending_full_change_survives_later_reads_and_is_superseded_by_removal() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
        INSERT INTO groups(id,name) VALUES (10,'coalesced'),(20,'other');
        INSERT INTO group_membership(chat_id,uid) VALUES (10,4305),(20,4305);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at)
        VALUES (101,10,4306,'text','first','coalesced-first',now()),
               (102,10,4306,'text','second','coalesced-second',now());
        UPDATE groups SET last_message_id=102 WHERE id=10;
        COMMIT;",
    )
    .unwrap();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 100);
    let mut map = ListMap::new();
    let start = catch_up(&deps, &mut conn, cursor(&reset).into(), 100, &mut map);
    let chat = ("10".to_owned(), "0".to_owned());
    let other = ("20".to_owned(), "0".to_owned());
    assert_eq!(map[&chat]["archived"], false);
    for sql in [
        "UPDATE group_membership SET archived=true WHERE chat_id=10 AND uid=4305",
        "UPDATE group_membership SET archived=true WHERE chat_id=20 AND uid=4305",
        "UPDATE group_membership SET last_read_message_id=101 WHERE chat_id=10 AND uid=4305",
    ] {
        conn.batch_execute(sql).unwrap();
    }

    let first = deps.page(&mut conn, UID, Some(&start), 1);
    let Mode::Delta { upper: Some(upper) } = position(&deps, &first).mode else {
        panic!("the first full change must not drain this replay");
    };
    apply(&mut map, &first);
    // A read beyond the pin moves the current stamp but cannot discard the archive update.
    conn.batch_execute(
        "UPDATE group_membership SET last_read_message_id=102 WHERE chat_id=10 AND uid=4305",
    )
    .unwrap();
    let pinned = deps.page(&mut conn, UID, Some(cursor(&first)), 1);
    assert_eq!(position(&deps, &pinned).at, upper);
    assert_eq!(pinned["complete"], true);
    apply(&mut map, &pinned);
    assert_eq!(map[&chat]["archived"], true);
    assert_eq!(map[&other]["archived"], true);

    let advance = deps.page(&mut conn, UID, Some(cursor(&pinned)), 1);
    assert!(array(&advance, "chats").is_empty());
    assert_eq!(array(&advance, "unreadStates").len(), 1);
    assert_eq!(advance["unreadStates"][0]["chatId"], "10");
    assert_eq!(advance["unreadStates"][0]["lastReadMessageId"], "102");
    assert_eq!(advance["complete"], true);
    apply(&mut map, &advance);
    assert_eq!(map[&chat]["lastMessage"]["id"], "102");
    assert_eq!(map[&chat]["archived"], true);

    conn.batch_execute(
        "UPDATE group_membership SET last_read_message_id=101 WHERE chat_id=10 AND uid=4305",
    )
    .unwrap();
    conn.batch_execute("DELETE FROM group_membership WHERE chat_id=10 AND uid=4305")
        .unwrap();
    let removed = deps.page(&mut conn, UID, Some(cursor(&advance)), 1);
    for field in ["chats", "threads", "unreadStates"] {
        assert!(array(&removed, field).is_empty(), "{removed}");
    }
    assert_eq!(removed["removed"], json!([{ "chatId": "10" }]));
    assert_eq!(removed["complete"], true);
    apply(&mut map, &removed);
    assert!(!map.contains_key(&chat));
}

fn scope(chat_id: i64, thread_id: Option<i64>) -> ConversationRef {
    ConversationRef { chat_id, thread_id }
}

#[test]
fn list_sync_entries_returns_only_requested_eligible_pairs_including_archived() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
        INSERT INTO groups(id,name) VALUES (10,'active'),(20,'archive'),(30,'thread only'),(40,'private');
        INSERT INTO group_membership(chat_id,uid,archived) VALUES (10,4305,false),(20,4305,true),(30,4305,false);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread)
        VALUES (101,10,4306,'text','active root','entries-101',now(),true),
               (102,10,4306,'text','unsubscribed root','entries-102',now(),true),
               (103,10,4306,'text','never subscribed root','entries-103',now(),true),
               (201,20,4306,'text','archived root','entries-201',now(),true),
               (301,30,4306,'text','selected root','entries-301',now(),true),
               (401,40,4306,'text','private root','entries-401',now(),true);
        UPDATE groups SET last_message_id=101 WHERE id=10;
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,reply_root_id)
        VALUES (202,20,4306,'text','selected reply','entries-202',now(),201);
        INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,archived)
        VALUES (10,101,4305,true,false),(10,102,4305,false,false),(20,201,4305,true,true),
               (30,301,4305,true,false),(40,401,4305,true,false);
        COMMIT;",
    )
    .unwrap();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 100);
    let mut baseline = ListMap::new();
    let at = catch_up(&deps, &mut conn, cursor(&reset).into(), 100, &mut baseline);
    let at: Position = deps.inbox.cursor_key.decode(&at).unwrap();

    let selected = deps
        .inbox
        .entries(
            &mut conn,
            &Actor::for_test(UID),
            UnreadStatesRequest {
                conversations: vec![
                    scope(10, None),
                    scope(20, None),
                    scope(20, Some(201)),
                    scope(30, Some(301)),
                    scope(10, Some(201)), // Root belongs to another accessible chat.
                    scope(10, Some(999)),
                    scope(10, Some(102)),
                    scope(10, Some(103)),
                    scope(40, None),
                    scope(40, Some(401)),
                    scope(99, None),
                ],
            },
        )
        .unwrap();
    assert_eq!(selected.shared_revision, at.at.shared);
    assert_eq!(selected.personal_revision, at.at.personal);
    assert_eq!(selected.removed.len(), 7);
    assert_eq!(
        selected
            .removed
            .iter()
            .map(|removal| (removal.chat_id, removal.thread_id))
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([
            (10, Some(102)),
            (10, Some(103)),
            (10, Some(201)),
            (10, Some(999)),
            (40, None),
            (40, Some(401)),
            (99, None),
        ])
    );
    let selected = serde_json::to_value(selected).unwrap();
    for (field, keys) in [
        ("chats", [("10", "0"), ("20", "0")]),
        ("threads", [("20", "201"), ("30", "301")]),
    ] {
        let actual = array(&selected, field);
        assert_eq!(actual.len(), keys.len(), "{selected}");
        for (chat, thread) in keys {
            let key = (chat.to_owned(), thread.to_owned());
            assert!(
                actual.contains(&baseline[&key]),
                "missing {key:?}: {selected}"
            );
        }
    }
}

#[test]
fn mixed_full_entries_and_lightweight_patches_share_authorized_read_state() {
    use std::collections::{HashMap, HashSet};

    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) VALUES (10,'first'),(20,'second'),(30,'private');
         INSERT INTO group_membership(chat_id,uid,last_read_message_id,last_reactions_read_at)
         VALUES (10,4305,100,'2020-01-01'),(20,4305,200,'2020-01-02');
         INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,has_thread)
         VALUES (101,10,4306,'text','first root','mixed-101',now(),true),
                (201,20,4306,'text','second root','mixed-201',now(),true);
         INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,reply_root_id)
         VALUES (102,10,4306,'text','first reply','mixed-102',now(),101),
                (202,20,4306,'text','second reply','mixed-202',now(),201);
         UPDATE groups SET last_message_id=CASE id WHEN 10 THEN 101 WHEN 20 THEN 201 END WHERE id IN (10,20);
         INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,archived,last_read_message_id,last_reactions_read_at)
         VALUES (10,101,4305,true,false,101,'2020-01-03'),
                (20,201,4305,true,true,201,'2020-01-04');
         COMMIT;",
    )
    .unwrap();
    let deps = Dependencies::new();
    let scopes = vec![
        scope(10, None),
        scope(10, Some(101)),
        scope(20, None),
        scope(20, Some(201)),
        scope(10, Some(201)),
        scope(30, None),
    ];
    let baseline = deps
        .inbox
        .entries(
            &mut conn,
            &Actor::for_test(UID),
            UnreadStatesRequest {
                conversations: scopes.clone(),
            },
        )
        .unwrap();
    let expected: HashMap<_, _> = baseline
        .chats
        .into_iter()
        .map(|entry| entry.read)
        .chain(baseline.threads.into_iter().map(|entry| entry.read))
        .map(|read| (read.state.conversation, read.state))
        .collect();
    let lightweight = HashSet::from([
        scope(10, None),
        scope(20, Some(201)),
        scope(10, Some(201)),
        scope(30, None),
    ]);
    let (_, account) = super::super::selection::list_account(&mut conn, UID).unwrap();
    let mixed = super::projection::project(
        &mut conn,
        UID,
        &scopes,
        &lightweight,
        &account,
        &deps.inbox.media,
        &deps.inbox.avatars,
    )
    .unwrap();
    assert_eq!(mixed.chats.len(), 1);
    assert_eq!(mixed.threads.len(), 1);
    assert_eq!(mixed.unread_states.len(), 2);
    for read in mixed
        .chats
        .into_iter()
        .map(|entry| entry.read)
        .chain(mixed.threads.into_iter().map(|entry| entry.read))
        .chain(mixed.unread_states)
    {
        assert_eq!(read.state, expected[&read.state.conversation]);
    }
    assert_eq!(
        mixed
            .removed
            .into_iter()
            .map(|row| (row.chat_id, row.thread_id))
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([(10, Some(201)), (30, None)])
    );
}

#[test]
fn list_sync_entries_accepts_one_hundred_distinct_pairs_and_rejects_invalid_selections() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    let deps = Dependencies::new();
    let mut select = |conversations| {
        deps.inbox.entries(
            &mut conn,
            &Actor::for_test(UID),
            UnreadStatesRequest { conversations },
        )
    };
    let response = select((1..=100).map(|id| scope(id, None)).collect()).unwrap();
    assert!(response.chats.is_empty() && response.threads.is_empty());
    assert_eq!(
        response
            .removed
            .into_iter()
            .map(|removal| (removal.chat_id, removal.thread_id))
            .collect::<BTreeSet<_>>(),
        (1..=100).map(|id| (id, None)).collect::<BTreeSet<_>>()
    );
    for invalid in [
        (1..=101).map(|id| scope(id, None)).collect(),
        vec![scope(1, None), scope(1, None)],
        vec![scope(1, Some(2)), scope(1, Some(2))],
        vec![scope(0, None)],
        vec![scope(1, Some(0))],
    ] {
        assert!(matches!(select(invalid), Err(AppError::BadRequest(_))));
    }
}

#[tokio::test]
async fn list_sync_projection_sql_failure_never_returns_a_cursor() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
        INSERT INTO groups(id,name) VALUES (10,'error');
        INSERT INTO group_membership(chat_id,uid) VALUES (10,4305);
        COMMIT;",
    )
    .unwrap();
    let deps = Dependencies::new();
    let reset = deps.page(&mut conn, UID, None, 100);
    // Destroy only the private fixture's projection input. A swallowed SQL
    // error still poisons the snapshot and must not acknowledge a checkpoint.
    conn.batch_execute("ALTER TABLE groups DROP COLUMN name")
        .unwrap();
    assert!(deps
        .reader()
        .difference_with_limit(&mut conn, UID, Some(cursor(&reset)), 100)
        .is_err());
}

#[path = "snapshot_tests.rs"]
mod snapshot_tests;

#[path = "dependency_tests.rs"]
mod dependency_tests;
