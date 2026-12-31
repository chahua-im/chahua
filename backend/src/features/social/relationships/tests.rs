use super::{
    canonical_pair, directional_presence_overrides, friend_presence_override_from_db,
    friend_presence_override_to_db, merge_request_history,
};
use crate::models::{FriendPresenceOverride, FriendRequest, FriendRequestStatus};
use chrono::{DateTime, Utc};

fn request_history_entry(
    id: i64,
    created_at_seconds: i64,
    status: FriendRequestStatus,
) -> FriendRequest {
    FriendRequest {
        id,
        from_uid: 1,
        to_uid: 2,
        status,
        created_at: DateTime::<Utc>::from_timestamp(created_at_seconds, 0).unwrap(),
        decided_at: None,
        message: None,
        question: None,
    }
}

#[test]
fn merge_request_history_orders_all_statuses_with_id_tiebreak() {
    let incoming = vec![
        request_history_entry(10, 100, FriendRequestStatus::Pending),
        request_history_entry(30, 300, FriendRequestStatus::Accepted),
    ];
    let outgoing = vec![
        request_history_entry(20, 200, FriendRequestStatus::Rejected),
        request_history_entry(40, 300, FriendRequestStatus::Pending),
    ];

    let merged = merge_request_history(incoming, outgoing);

    assert_eq!(
        merged
            .into_iter()
            .map(|request| request.id)
            .collect::<Vec<_>>(),
        vec![40, 30, 20, 10],
    );
}

#[test]
fn canonical_pair_orders_low_high() {
    assert_eq!(canonical_pair(5, 3), (3, 5));
    assert_eq!(canonical_pair(3, 5), (3, 5));
    assert_eq!(canonical_pair(-1, 9), (-1, 9));
}

#[test]
fn presence_overrides_follow_both_canonical_friendship_directions() {
    assert_eq!(
        directional_presence_overrides(true, Some(true), Some(false)),
        (Some(true), Some(false))
    );
    assert_eq!(
        directional_presence_overrides(false, Some(true), Some(false)),
        (Some(false), Some(true))
    );
}

#[test]
fn presence_override_enum_round_trips_through_nullable_storage() {
    for (override_value, stored) in [
        (FriendPresenceOverride::Inherit, None),
        (FriendPresenceOverride::Share, Some(true)),
        (FriendPresenceOverride::Hide, Some(false)),
    ] {
        assert_eq!(friend_presence_override_to_db(override_value), stored);
        assert_eq!(friend_presence_override_from_db(stored), override_value);
    }
}

#[test]
fn request_lookup_respects_participants_and_selected_history() {
    use diesel::{connection::SimpleConnection, Connection, PgConnection};

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.begin_test_transaction().unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE friend_requests (LIKE public.friend_requests INCLUDING ALL) ON COMMIT DROP;
         INSERT INTO friend_requests(id, from_uid, to_uid, status)
         VALUES (11, 1, 2, 'pending'), (12, 3, 2, 'archived');",
    )
    .unwrap();
    let mut visible = |uid, id, archived| {
        let rows = super::list_friend_request_history(&mut conn, uid, archived, Some(id)).unwrap();
        assert!(rows.len() <= 1);
        rows.first().is_some_and(|row| row.id == id)
    };
    assert!(visible(2, 11, None));
    assert!(visible(2, 11, Some(false)));
    assert!(!visible(2, 11, Some(true)));
    assert!(visible(1, 11, Some(true)));
    assert!(!visible(1, 11, Some(false)));
    assert!(visible(2, 12, Some(true)));
    assert!(!visible(2, 12, Some(false)));
    assert!(!visible(3, 11, None));
    assert!(!visible(1, 12, Some(true)));
}

#[test]
fn reestablishing_a_friendship_moves_both_members_without_replacing_the_dm() {
    use crate::schema::{group_membership, groups};
    use diesel::{connection::SimpleConnection, prelude::*};
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, crate::errors::AppError, _>(|conn| {
        conn.batch_execute("INSERT INTO discuz.common_member(uid, username, loginname)
            VALUES (16665941, 'first-dm', 'first-dm'), (16665942, 'second-dm', 'second-dm');")?;
        let first = DateTime::<Utc>::from_timestamp(1_700_000_000, 0).unwrap();
        let later = first + chrono::Duration::days(7);
        let dm = super::establish_friendship(conn, 987665941, 16665941, 16665942, first)?;
        conn.batch_execute("UPDATE group_membership SET archived=true, mute_override=true, last_read_message_id=100
            WHERE chat_id=987665941 AND uid=16665941;")?;
        assert!(super::remove_friendship(conn, 16665942, 16665941)?);
        assert_eq!(dm, super::establish_friendship(conn, 987665942, 16665942, 16665941, later)?);
        // A redundant acceptance must not move the same DM again.
        assert_eq!(dm, super::establish_friendship(conn, 987665943, 16665941, 16665942, later + chrono::Duration::days(1))?);
        assert_eq!(groups::table.find(dm.0).select(groups::created_at).first::<DateTime<Utc>>(conn)?, first);
        let rows = group_membership::table.filter(group_membership::chat_id.eq(dm.0))
            .order(group_membership::uid)
            .select((group_membership::joined_at, group_membership::archived, group_membership::mute_override, group_membership::last_read_message_id))
            .load::<(DateTime<Utc>,bool,Option<bool>,Option<i64>)>(conn)?;
        assert_eq!(rows, [(later,true,Some(true),Some(100)),(later,false,None,None)]);
        Ok(())
    });
}
