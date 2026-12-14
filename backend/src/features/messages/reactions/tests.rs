use super::*;
use crate::features::inbox::unread::UnreadService;
use diesel::connection::SimpleConnection;
use std::sync::mpsc;
use std::time::{Duration, Instant};

const CHAT: i64 = 9_876_710_000;
const ROOT: i64 = CHAT + 1;
const REPLY: i64 = CHAT + 2;
const AUTHOR: i32 = 4305;
const ACTOR: i32 = 4306;

fn connect(url: &str) -> PgConnection {
    let mut conn = PgConnection::establish(url).expect("connect to test database");
    conn.batch_execute("SET lock_timeout = '5s'").unwrap();
    conn
}

struct Fixture(String, i64);

impl Drop for Fixture {
    fn drop(&mut self) {
        let mut conn = connect(&self.0);
        let chat_id = self.1;
        conn.batch_execute(&format!(
            "BEGIN;
             DELETE FROM message_reactions
                 WHERE message_id IN (SELECT id FROM messages WHERE chat_id = {chat_id});
             DELETE FROM thread_user_states WHERE chat_id = {chat_id};
             DELETE FROM messages WHERE chat_id = {chat_id};
             DELETE FROM group_membership WHERE chat_id = {chat_id};
             DELETE FROM groups WHERE id = {chat_id};
             COMMIT;"
        ))
        .expect("remove committed concurrency-test fixtures");
    }
}

fn wait_until_blocked(conn: &mut PgConnection, pid: i32) {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let blocked: bool = diesel::select(diesel::dsl::sql::<diesel::sql_types::Bool>(&format!(
            "cardinality(pg_blocking_pids({pid})) > 0"
        )))
        .get_result(conn)
        .unwrap();
        if blocked {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "reaction operation did not wait for the scope lock"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn backend_pid(conn: &mut PgConnection) -> i32 {
    diesel::select(diesel::dsl::sql::<diesel::sql_types::Integer>(
        "pg_backend_pid()",
    ))
    .get_result(conn)
    .unwrap()
}

#[test]
fn snapshots_wait_for_writes_and_later_writes_survive_acknowledgement() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = connect(&url);
    conn.batch_execute(&format!(
        "BEGIN;
         INSERT INTO groups (id, name) VALUES ({CHAT}, 'reaction-concurrency-test');
         INSERT INTO group_membership (chat_id, uid, last_reactions_read_at)
             VALUES ({CHAT}, {AUTHOR}, '-infinity');
         INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, has_thread)
             VALUES ({ROOT}, 'text', 'reaction-concurrency-root', {AUTHOR}, {CHAT}, NOW(), TRUE);
         INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, reply_root_id)
             VALUES ({REPLY}, 'text', 'reaction-concurrency-reply', {AUTHOR}, {CHAT}, NOW(), {ROOT});
         INSERT INTO thread_user_states (chat_id, thread_root_id, uid, subscribed_at, last_reactions_read_at)
             VALUES ({CHAT}, {ROOT}, {AUTHOR}, NOW(), '-infinity');
         COMMIT;"
    )).unwrap();
    let _fixture = Fixture(url.clone(), CHAT);
    let service = UnreadService::new();

    for (scope, message_id) in [(None, ROOT), (Some(ROOT), REPLY)] {
        let message = messages::table
            .find(message_id)
            .first::<Message>(&mut conn)
            .unwrap();
        // Keep a real reaction insert uncommitted while another connection
        // requests a snapshot. The snapshot must wait and include that insert.
        let reader = conn
            .transaction::<_, diesel::result::Error, _>(|conn| {
                assert!(insert_reaction(conn, &message, ACTOR, "👍".into())?.is_some());
                let (ready, started) = mpsc::channel();
                let url = url.clone();
                let reader = std::thread::spawn(move || {
                    let mut conn = connect(&url);
                    ready.send(backend_pid(&mut conn)).unwrap();
                    UnreadService::new()
                        .snapshot_chat_unread_reactions(&mut conn, AUTHOR, CHAT, scope, 1000, None)
                });
                wait_until_blocked(conn, started.recv().unwrap());
                Ok(reader)
            })
            .unwrap();
        let snapshot = reader.join().unwrap().unwrap();
        assert_eq!(snapshot.message_ids, vec![message_id.to_string()]);

        // Hold a snapshot open, queue a writer, then acknowledge the snapshot.
        // The queued writer must timestamp its insert only after this commits.
        let writer = conn
            .transaction::<_, diesel::result::Error, _>(|conn| {
                let snapshot = service.snapshot_chat_unread_reactions(
                    conn,
                    AUTHOR,
                    CHAT,
                    scope,
                    1000,
                    Some(snapshot.read_through),
                )?;
                assert!(snapshot.message_ids.is_empty());
                let (ready, started) = mpsc::channel();
                let url = url.clone();
                let writer = std::thread::spawn(move || {
                    let mut conn = connect(&url);
                    let message = messages::table
                        .find(message_id)
                        .first::<Message>(&mut conn)
                        .unwrap();
                    ready.send(backend_pid(&mut conn)).unwrap();
                    insert_reaction(&mut conn, &message, ACTOR, "🎉".into())
                });
                wait_until_blocked(conn, started.recv().unwrap());
                assert_eq!(
                    service
                        .acknowledge_chat_unread_reactions(
                            conn,
                            AUTHOR,
                            CHAT,
                            scope,
                            Some(snapshot.read_through),
                        )?
                        .0,
                    0
                );
                Ok(writer)
            })
            .unwrap();
        assert!(writer.join().unwrap().unwrap().unwrap() > snapshot.read_through);
        assert_eq!(
            service
                .count_chat_unread_reactions(&mut conn, AUTHOR, CHAT, scope)
                .unwrap(),
            1
        );
        let snapshot = service
            .snapshot_chat_unread_reactions(&mut conn, AUTHOR, CHAT, scope, 1000, None)
            .unwrap();
        assert_eq!(snapshot.message_ids, vec![message_id.to_string()]);
        // Omitting readThrough uses the same serialized database clock.
        assert_eq!(
            conn.transaction::<_, diesel::result::Error, _>(|conn| {
                service.acknowledge_chat_unread_reactions(conn, AUTHOR, CHAT, scope, None)
            })
            .unwrap()
            .0,
            0
        );
        assert_eq!(
            insert_reaction(&mut conn, &message, ACTOR, "🎉".into()).unwrap(),
            None
        );
    }
}

#[test]
fn reaction_insert_and_deletion_shift_read_pointer_without_deadlock() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    const CHAT_ID: i64 = 9_876_720_000;
    const PREVIOUS: i64 = CHAT_ID + 1;
    const TARGET: i64 = CHAT_ID + 2;
    const AUTHOR_UID: i32 = 4307;
    const ACTOR_UID: i32 = 4308;

    let mut conn = connect(&url);
    conn.batch_execute(&format!(
        "BEGIN;
         INSERT INTO groups (id, name) VALUES ({CHAT_ID}, 'reaction-delete-concurrency-test');
         INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, is_published, has_thread)
             VALUES ({PREVIOUS}, 'text', 'reaction-delete-previous', {AUTHOR_UID}, {CHAT_ID}, NOW(), TRUE, FALSE),
                    ({TARGET}, 'text', 'reaction-delete-target', {AUTHOR_UID}, {CHAT_ID}, NOW(), TRUE, FALSE);
         INSERT INTO group_membership (chat_id, uid, last_read_message_id)
             VALUES ({CHAT_ID}, {AUTHOR_UID}, {TARGET});
         COMMIT;"
    ))
    .unwrap();
    let _fixture = Fixture(url.clone(), CHAT_ID);
    let message = messages::table
        .find(TARGET)
        .first::<Message>(&mut conn)
        .unwrap();

    let writer = conn
        .transaction::<_, diesel::result::Error, _>(|conn| {
            // Deletion owns the message lock before it shifts any anchored
            // membership pointers, exactly as in the deletion service.
            diesel::update(messages::table.find(TARGET))
                .set(messages::deleted_at.eq(Some(Utc::now())))
                .execute(conn)?;

            let (ready, started) = mpsc::channel();
            let url = url.clone();
            let writer = std::thread::spawn(move || {
                let mut conn = connect(&url);
                ready.send(backend_pid(&mut conn)).unwrap();
                insert_reaction(&mut conn, &message, ACTOR_UID, "👍".into())
            });
            // The only possible blocker is this deletion's message lock.
            // With the old order, the writer already owns the membership
            // lock here; shifting the pointer would complete a deadlock.
            wait_until_blocked(conn, started.recv().unwrap());
            assert_eq!(
                crate::features::chats::chat::shift_chat_read_pointers_on_delete(
                    conn,
                    CHAT_ID,
                    &[TARGET],
                )?,
                1
            );
            Ok(writer)
        })
        .unwrap();

    assert!(writer.join().unwrap().unwrap().is_some());
    assert_eq!(
        group_membership::table
            .filter(group_membership::chat_id.eq(CHAT_ID))
            .filter(group_membership::uid.eq(AUTHOR_UID))
            .select(group_membership::last_read_message_id)
            .first::<Option<i64>>(&mut conn)
            .unwrap(),
        Some(PREVIOUS)
    );
    let message = messages::table
        .find(TARGET)
        .first::<Message>(&mut conn)
        .unwrap();
    assert!(message.deleted_at.is_some());
    assert!(message.has_reactions);
}
