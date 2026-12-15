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
fn automatic_acceptance_preserves_history_and_reuses_the_dm() {
    use super::*;
    use diesel::connection::SimpleConnection;
    use FriendAddVerificationMode as Mode;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, AppError, _>(|conn| {
        let (a, b) = (16702191, 16702192);
        conn.batch_execute(
            "INSERT INTO discuz.common_member (uid, username, loginname, groupid)
             VALUES (16702191, 'fm16702191', 'fm16702191', 1),
                    (16702192, 'fm16702192', 'fm16702192', 1);",
        )?;
        assert_eq!(get_friend_settings(conn, b)?, (Mode::RequireApproval, None));
        assert!(matches!(
            create_request(conn, a, b, None, 16702191, 16702191)?,
            RequestOutcome::Pending(_)
        ));
        upsert_friend_settings(conn, b, Mode::AutoAccept, None)?;
        assert_eq!(count_pending_incoming_requests(conn, b)?, 1);
        assert!(matches!(
            create_request(conn, a, b, None, 16702192, 16702192),
            Err(AppError::Conflict(_))
        ));
        resolve_friend_request(conn, b, 16702191, None)?;

        block_user(conn, b, a)?;
        assert!(matches!(
            create_request(conn, a, b, None, 16702193, 16702193),
            Err(AppError::Forbidden(_))
        ));
        unblock_user(conn, b, a)?;
        for id in [16702194, 16702195] {
            let RequestOutcome::Accepted { request, dm } =
                create_request(conn, a, b, Some("ignored".into()), id, id)?
            else {
                panic!("expected immediate friendship");
            };
            assert_eq!(dm, (16702194, GroupKind::Dm));
            assert_eq!(request.status, FriendRequestStatus::Accepted);
            assert_eq!(request.decided_at, Some(request.created_at));
            assert_eq!((request.message, request.question), (None, None));
            assert!(are_mutual_friends(conn, a, b)?);
            assert_eq!(count_pending_incoming_requests(conn, b)?, 0);
            assert!(matches!(
                create_request(conn, b, a, None, 16702196, 16702196),
                Err(AppError::Conflict(_))
            ));
            assert!(remove_friendship(conn, a, b)?);
        }
        assert_eq!(list_friend_request_history(conn, b, Some(true))?.len(), 3);
        upsert_friend_settings(conn, b, Mode::RequireApproval, None)?;
        assert!(matches!(
            create_request(conn, a, b, None, 16702197, 16702197)?,
            RequestOutcome::Pending(_)
        ));
        let RequestOutcome::Accepted { request, dm } =
            create_request(conn, b, a, None, 16702198, 16702198)?
        else {
            panic!("expected reciprocal acceptance");
        };
        assert_eq!(request.id, 16702197);
        assert_eq!(dm.0, 16702194);
        Ok(())
    });
}
