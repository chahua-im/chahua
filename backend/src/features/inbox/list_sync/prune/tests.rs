use super::*;
use crate::{schema::list_sync_account as account, services::sync_test_support::SyncFixture};
use diesel::{
    connection::SimpleConnection,
    sql_types::{BigInt, Bool},
};

#[derive(QueryableByName)]
struct Counts {
    #[diesel(sql_type = BigInt)]
    removed: i64,
    #[diesel(sql_type = BigInt)]
    live: i64,
    #[diesel(sql_type = BigInt)]
    floor: i64,
    #[diesel(sql_type = Bool)]
    account_kept: bool,
}

#[test]
fn list_sync_pruning_advances_only_to_deleted_removals_and_keeps_live_keys() {
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) VALUES (1,'removed'),(2,'live');
         INSERT INTO group_membership(chat_id,uid) VALUES (1,1),(2,1),(2,2);
         INSERT INTO user_extra(uid,first_seen_at,last_seen_at,mute_group_chats_by_default)
             VALUES (1,now(),now(),true);
         COMMIT;
         BEGIN; DELETE FROM group_membership WHERE chat_id=1; COMMIT;
         UPDATE list_sync_personal SET recorded_at='2026-01-01 00:00:00+00';
         UPDATE list_sync_personal SET removed=true WHERE chat_id=2 AND uid=1;",
    )
    .unwrap();
    let cutoff = DateTime::parse_from_rfc3339("2026-02-01T00:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    prune_before(&mut conn, cutoff).unwrap();
    let counts = diesel::sql_query(
        "SELECT (SELECT count(*) FROM list_sync_personal WHERE chat_id=1) AS removed,
                (SELECT count(*) FROM list_sync_personal WHERE chat_id=2 AND uid=1) AS live,
                retained_after AS floor,
                EXISTS(SELECT 1 FROM list_sync_account WHERE uid=2 AND retained_after=0) AS account_kept
         FROM list_sync_account WHERE uid=1",
    )
    .get_result::<Counts>(&mut conn)
    .unwrap();
    assert_eq!((counts.removed, counts.live, counts.floor), (0, 1, 2));
    assert!(counts.account_kept);
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) VALUES (3,'boundary');
         INSERT INTO group_membership(chat_id,uid) VALUES (3,1);
         COMMIT;
         BEGIN; DELETE FROM group_membership WHERE chat_id=3; COMMIT;
         UPDATE list_sync_personal SET recorded_at='2026-02-01 00:00:00+00' WHERE chat_id=3;",
    )
    .unwrap();
    prune_before(&mut conn, cutoff).unwrap();
    let floor = account::table
        .find(1)
        .select(account::retained_after)
        .first::<i64>(&mut conn)
        .unwrap();
    assert_eq!(floor, 2);
    prune_before(&mut conn, cutoff + TimeDelta::seconds(1)).unwrap();
    let floor = account::table
        .find(1)
        .select(account::retained_after)
        .first::<i64>(&mut conn)
        .unwrap();
    assert_eq!(floor, 4);
}
