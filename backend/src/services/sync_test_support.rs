//! Private writer state for multi-connection sync tests. Primary table shapes
//! come from the migrated test database; sync functions and triggers come from
//! the production migrations. Provider replicas remain read-only.

use diesel::{
    connection::{InstrumentationEvent, SimpleConnection},
    prelude::*,
    sql_types::Text,
};
use std::{sync::mpsc, thread::JoinHandle, time::Duration};

#[derive(QueryableByName)]
struct Table {
    #[diesel(sql_type = Text)]
    name: String,
    #[diesel(sql_type = Text)]
    qualified_name: String,
}

#[derive(Debug)]
pub(crate) struct SyncFixture {
    url: String,
    schema: String,
}

impl SyncFixture {
    pub(crate) fn new() -> Option<Self> {
        let url = std::env::var("WETTY_TEST_DATABASE_URL").ok()?;
        let mut conn = PgConnection::establish(&url).expect("connect private sync fixture");
        let tables = diesel::sql_query(
            "SELECT tablename::text AS name, format('%I.%I', schemaname, tablename) AS qualified_name
             FROM pg_catalog.pg_tables WHERE schemaname = current_schema()
               AND tablename <> '__diesel_schema_migrations'
               AND tablename NOT LIKE 'message_sync_%' AND tablename NOT LIKE 'list_sync_%'",
        )
        .load::<Table>(&mut conn)
        .unwrap();
        let fixture = Self {
            url,
            schema: format!("list_sync_test_{}", uuid::Uuid::new_v4().simple()),
        };
        conn.batch_execute(&format!("CREATE SCHEMA \"{}\"", fixture.schema))
            .unwrap();
        fixture.set_path(&mut conn);
        for table in tables {
            if table.name == "message_attachments" {
                continue;
            }
            conn.batch_execute(&format!(
                "CREATE TABLE \"{}\" (LIKE {} INCLUDING ALL)",
                table.name.replace('"', "\"\""),
                table.qualified_name,
            ))
            .unwrap();
        }
        conn.batch_execute(include_str!(
            "../../migrations/2026-11-19-192526-0000_add_message_sync/up.sql"
        ))
        .unwrap();
        conn.batch_execute(include_str!(
            "../../migrations/2026-11-20-070844-0000_message_sync_commit_heads/up.sql"
        ))
        .unwrap();
        conn.batch_execute(include_str!(
            "../../migrations/2026-11-20-234802-0000_list_sync/up.sql"
        ))
        .unwrap();
        conn.batch_execute(
            "ALTER TABLE attachments ADD COLUMN message_id BIGINT REFERENCES messages(id),
             ADD COLUMN \"order\" SMALLINT NOT NULL DEFAULT 0;",
        )
        .unwrap();
        conn.batch_execute(include_str!(
            "../../migrations/2026-11-29-052717-0000_create_message_attachments/up.sql"
        ))
        .unwrap();
        conn.batch_execute(include_str!(
            "../../migrations/2026-12-12-172431-0000_split_list_sync_revisions/up.sql"
        ))
        .unwrap();
        conn.batch_execute(include_str!(
            "../../migrations/2026-12-16-072348-0000_drop_sticker_list_sync_trigger/up.sql"
        ))
        .unwrap();
        // LIKE already copied the new column. Replay the migration to install its trigger.
        conn.batch_execute("ALTER TABLE thread_user_states DROP COLUMN muted")
            .unwrap();
        conn.batch_execute(include_str!(
            "../../migrations/2026-12-25-095911-0000_add_thread_mute/up.sql"
        ))
        .unwrap();
        // LIKE copies indexes under generated names. Keep the migration's DROP INDEX local.
        conn.batch_execute(
            "CREATE INDEX idx_group_membership_uid_chat_last_read
             ON group_membership(uid, archived, chat_id, last_read_message_id, muted_until)",
        )
        .unwrap();
        conn.batch_execute(include_str!(
            "../../migrations/2026-12-30-065000-0000_exclude_system_messages_from_inbox/up.sql"
        ))
        .unwrap();
        conn.batch_execute(include_str!(
            "../../migrations/2026-12-30-080519-0000_add_message_attachment_spoilered/up.sql"
        ))
        .unwrap();
        Some(fixture)
    }

    pub(crate) fn connect(&self) -> PgConnection {
        let mut conn = PgConnection::establish(&self.url).unwrap();
        self.set_path(&mut conn);
        conn
    }

    fn set_path(&self, conn: &mut PgConnection) {
        conn.batch_execute(&format!(
            "SET search_path TO \"{}\", public; SET lock_timeout = '5s'",
            self.schema,
        ))
        .unwrap();
    }
}

// Workers that manage their own transactions need an isolated schema on every checkout.
impl diesel::r2d2::CustomizeConnection<PgConnection, diesel::r2d2::Error> for SyncFixture {
    fn on_acquire(&self, conn: &mut PgConnection) -> Result<(), diesel::r2d2::Error> {
        self.set_path(conn);
        Ok(())
    }
}

impl Drop for SyncFixture {
    fn drop(&mut self) {
        if let Ok(mut conn) = PgConnection::establish(&self.url) {
            let _ = conn.batch_execute(&format!("DROP SCHEMA \"{}\" CASCADE", self.schema));
        }
    }
}

/// Commit a concurrent write after the first matching query, before the next read.
pub(crate) fn after_read(
    reader: &mut PgConnection,
    mut writer: PgConnection,
    table: &'static str,
    operation: impl FnOnce(&mut PgConnection) + Send + 'static,
) -> JoinHandle<()> {
    let (start, started) = mpsc::channel();
    let (committed, finished) = mpsc::channel();
    let job = std::thread::spawn(move || {
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        operation(&mut writer);
        committed.send(()).unwrap();
    });
    let mut armed = true;
    reader.set_instrumentation(move |event: InstrumentationEvent<'_>| {
        if let InstrumentationEvent::FinishQuery { query, .. } = event {
            if armed {
                let sql = query.to_string();
                if sql.starts_with("SELECT") && sql.contains(table) {
                    armed = false;
                    start.send(()).unwrap();
                    finished.recv_timeout(Duration::from_secs(5)).unwrap();
                }
            }
        }
    });
    job
}

pub fn wait_for_blocked_writer(conn: &mut PgConnection, pid: i32) {
    use diesel::sql_types::{Bool, Integer};
    use std::time::Instant;

    #[derive(QueryableByName)]
    struct Blocked {
        #[diesel(sql_type = Bool)]
        value: bool,
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let blocked =
            diesel::sql_query("SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS value")
                .bind::<Integer, _>(pid)
                .get_result::<Blocked>(conn)
                .unwrap()
                .value;
        if blocked {
            return;
        }
        assert!(Instant::now() < deadline, "writer did not wait for commit");
        std::thread::sleep(Duration::from_millis(1));
    }
}

pub fn backend_pid(conn: &mut PgConnection) -> i32 {
    diesel::select(diesel::dsl::sql::<diesel::sql_types::Integer>(
        "pg_backend_pid()",
    ))
    .get_result(conn)
    .unwrap()
}

#[test]
fn list_sync_receipt_waits_for_pending_visibility_grant_and_notifies_peer() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut grant = fixture.connect();
    grant
        .batch_execute(
            "BEGIN;
         INSERT INTO groups(id,name,kind,dm_uid1,dm_uid2) VALUES (1,'dm','dm',1,2);
         INSERT INTO group_membership(chat_id,uid) VALUES (1,1),(1,2);
         COMMIT;
         BEGIN;
         INSERT INTO friendships(uid1,uid2,initiated_by) VALUES (1,2,1);
         SELECT * FROM finalize_sync_pending();",
        )
        .unwrap();

    let mut receipt = fixture.connect();
    let pid = backend_pid(&mut receipt);
    let writer = std::thread::spawn(move || {
        receipt.batch_execute(
            "UPDATE group_membership SET last_read_receipt_message_id=42 WHERE chat_id=1 AND uid=1;"
        ).unwrap();
    });
    wait_for_blocked_writer(&mut grant, pid);
    grant.batch_execute("COMMIT").unwrap();
    writer.join().unwrap();
    grant
        .batch_execute(
            "DO $$ BEGIN
             IF NOT EXISTS (SELECT FROM list_sync_personal WHERE uid=2 AND chat_id=1
                            AND seq=2 AND full_seq=1)
             THEN RAISE EXCEPTION 'newly authorized peer missed a receipt'; END IF;
         END $$;",
        )
        .unwrap();
}

#[test]
fn list_sync_writers_lock_only_their_accounts_and_rollback_releases_the_revision() {
    use diesel::sql_types::BigInt;

    #[derive(QueryableByName)]
    struct Head {
        #[diesel(sql_type = BigInt)]
        value: i64,
    }
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut first = fixture.connect();
    first
        .batch_execute(
            "BEGIN;
         INSERT INTO groups(id,name) VALUES (1,'private'),(2,'other');
         INSERT INTO group_membership(chat_id,uid) VALUES (1,1),(1,2),(2,1);
         COMMIT;
         BEGIN;
         UPDATE group_membership SET archived=true WHERE chat_id=1 AND uid=1;
         SET CONSTRAINTS list_sync_flush,message_sync_flush IMMEDIATE;",
        )
        .unwrap();
    let mut second = fixture.connect();
    // User 1 holds its revision lock. User 2 must still be able to commit
    // a change to the same chat, without waiting for that lock.
    second
        .batch_execute(
            "UPDATE group_membership SET last_read_message_id=42 WHERE chat_id=1 AND uid=2;",
        )
        .unwrap();
    let pid = backend_pid(&mut second);
    let writer = std::thread::spawn(move || {
        second.batch_execute(
            "BEGIN; UPDATE group_membership SET last_read_message_id=42 WHERE chat_id=2 AND uid=1;"
        ).unwrap();
        second.batch_execute("COMMIT").unwrap();
    });
    wait_for_blocked_writer(&mut first, pid);
    first.batch_execute("ROLLBACK").unwrap();
    writer.join().unwrap();
    let head = diesel::sql_query("SELECT head AS value FROM list_sync_meta")
        .get_result::<Head>(&mut first)
        .unwrap()
        .value;
    assert_eq!(head, 1);
    let first_stamp =
        diesel::sql_query("SELECT seq AS value FROM list_sync_personal WHERE uid=1 AND chat_id=1")
            .get_result::<Head>(&mut first)
            .unwrap()
            .value;
    let second_stamp = diesel::sql_query("SELECT seq AS value FROM list_sync_personal WHERE uid=2")
        .get_result::<Head>(&mut first)
        .unwrap()
        .value;
    assert_eq!((first_stamp, second_stamp), (1, 2));
    let after_rollback =
        diesel::sql_query("SELECT seq AS value FROM list_sync_personal WHERE uid=1 AND chat_id=2")
            .get_result::<Head>(&mut first)
            .unwrap()
            .value;
    assert_eq!(after_rollback, 2);
}
