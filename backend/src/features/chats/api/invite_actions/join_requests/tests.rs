use diesel::connection::SimpleConnection;

use super::super::{delete_invite, is_member, redeem_membership};
use super::*;
use crate::schema::group_membership;

struct Fixture {
    url: String,
    schema: String,
    conn: PgConnection,
}

impl Fixture {
    fn new() -> Option<Self> {
        let url = std::env::var("WETTY_TEST_DATABASE_URL").ok()?;
        let schema = format!("invite_test_{}", uuid::Uuid::new_v4().simple());
        let conn = PgConnection::establish(&url).unwrap();
        let mut fixture = Self { url, schema, conn };
        fixture.conn.batch_execute(&format!(
            "CREATE SCHEMA {schema}; SET search_path = {schema}, public;
             CREATE TABLE groups (LIKE public.groups INCLUDING ALL);
             CREATE TABLE group_membership (LIKE public.group_membership INCLUDING ALL);
             CREATE TABLE invites (LIKE public.invites INCLUDING ALL);
             CREATE TABLE invite_join_requests (LIKE public.invite_join_requests INCLUDING ALL);
             INSERT INTO groups (id, name) VALUES (10, 'Destination'), (20, 'Source');
             INSERT INTO group_membership (chat_id, uid, role)
             VALUES (10, 1, 'admin'), (10, 2, 'admin'), (20, 3, 'member');
             INSERT INTO invites (id, code, chat_id, invite_type, eligibility_rule, requires_approval)
             VALUES (1, 'review-chat', 10, 'generic',
                        '{{\"version\":1,\"rule\":{{\"type\":\"chatMembership\",\"chatId\":\"20\"}}}}', TRUE),
                    (2, 'review-any', 10, 'generic', NULL, TRUE),
                    (3, 'review-alt', 10, 'generic', NULL, TRUE),
                    (4, 'group-link', 10, 'generic',
                        '{{\"version\":1,\"rule\":{{\"type\":\"chatMembership\",\"chatId\":\"20\"}}}}', FALSE),
                    (5, 'publiclink', 10, 'generic', NULL, FALSE);
             INSERT INTO invites (id, code, chat_id, invite_type, target_uid)
             VALUES (6, 'target-user', 10, 'targeted', 3);",
            schema = fixture.schema,
        )).unwrap();
        Some(fixture)
    }

    fn connect(&self) -> PgConnection {
        let mut conn = PgConnection::establish(&self.url).unwrap();
        conn.batch_execute(&format!("SET search_path = {}, public", self.schema))
            .unwrap();
        conn
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.conn
            .batch_execute(&format!("DROP SCHEMA IF EXISTS {} CASCADE", self.schema))
            .unwrap();
    }
}

#[test]
fn pending_is_shared_across_active_links_but_history_is_link_specific() {
    use InviteJoinRequestStatus::{Cancelled, Pending, Rejected};
    let Some(mut fixture) = Fixture::new() else {
        return;
    };
    let conn = &mut fixture.conn;
    submit_request(conn, 4, "review-any", 90, None).unwrap();
    assert_eq!(
        preview_request_status(conn, 10, 3, 4, true).unwrap(),
        Some(Pending)
    );
    assert_eq!(preview_request_status(conn, 10, 3, 4, false).unwrap(), None);
    resolve_request(
        conn,
        &Actor::for_test(1),
        90,
        InviteJoinRequestDecision::Reject,
    )
    .unwrap();
    assert_eq!(preview_request_status(conn, 10, 3, 4, true).unwrap(), None);
    submit_request(conn, 4, "review-alt", 91, None).unwrap();
    assert_eq!(
        preview_request_status(conn, 10, 2, 4, true).unwrap(),
        Some(Pending)
    );
    assert_eq!(
        preview_request_status(conn, 10, 2, 4, false).unwrap(),
        Some(Rejected)
    );
    delete_invite(&Actor::for_test(1), 3, conn).unwrap();
    assert_eq!(
        preview_request_status(conn, 10, 2, 4, true).unwrap(),
        Some(Rejected)
    );
    assert_eq!(
        preview_request_status(conn, 10, 3, 4, false).unwrap(),
        Some(Cancelled)
    );
}

#[test]
fn unsupported_and_invalid_stored_rules_cannot_admit_members() {
    let Some(mut fixture) = Fixture::new() else {
        return;
    };
    let conn = &mut fixture.conn;
    submit_request(conn, 3, "review-chat", 130, None).unwrap();
    conn.batch_execute(
        "UPDATE invites SET eligibility_rule = '{\"version\":2,\"rule\":{\"type\":\"chatMembership\",\"chatId\":\"20\"}}' WHERE id = 1;
         UPDATE invites SET eligibility_rule = '{\"version\":1,\"rule\":{\"type\":\"allOf\",\"rules\":[]}}' WHERE id = 3;
         UPDATE invites SET eligibility_rule = '{\"version\":1,\"rule\":{\"type\":\"userGroup\",\"groupIds\":[7]}}' WHERE id = 5;",
    ).unwrap();
    assert!(matches!(
        resolve_request(
            conn,
            &Actor::for_test(1),
            130,
            InviteJoinRequestDecision::Approve
        ),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        submit_request(conn, 4, "review-alt", 131, None),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        redeem_membership(conn, 3, "publiclink"),
        Err(AppError::Forbidden(_))
    ));
    assert!(!is_member(conn, 10, 3).unwrap());
}

#[test]
fn forum_requirements_check_current_read_access_and_medals() {
    use super::super::{invite_requirements, load_preview_invite, PreviewEligibility};

    let Some(mut fixture) = Fixture::new() else {
        return;
    };
    let conn = &mut fixture.conn;
    crate::metrics::queries::attach_connection_discuz_schema(conn, fixture.schema.as_str());
    conn.batch_execute(
        r#"CREATE TABLE common_member (uid integer PRIMARY KEY, groupid integer);
        CREATE TABLE common_usergroup (groupid integer PRIMARY KEY, grouptitle varchar(255) NOT NULL);
        CREATE TABLE usergroup_extra (LIKE public.usergroup_extra INCLUDING ALL);
        INSERT INTO usergroup_extra (groupid, chat_group_color, chat_group_color_dark)
        VALUES (101, '#2673DD', '#8CB9FF');
        INSERT INTO common_usergroup VALUES (101, 'Authors'), (102, 'Members'), (103, 'Unknown'), (104, 'Admins');
        CREATE TABLE common_usergroup_field (groupid integer PRIMARY KEY, readaccess integer NOT NULL);
        CREATE TABLE common_member_field_forum (uid integer PRIMARY KEY, medals text NOT NULL);
        CREATE TABLE forum_medal (medalid integer PRIMARY KEY, name varchar(50) NOT NULL,
                            available integer NOT NULL, displayorder integer NOT NULL);
        INSERT INTO common_member VALUES (3, 101), (4, 102), (5, 103);
        INSERT INTO common_usergroup_field VALUES (101, 5), (102, 4), (104, 255), (105, 0);
        INSERT INTO common_member_field_forum VALUES (3, '17'), (4, E'\t14\t17|1'), (5, '17');
        INSERT INTO forum_medal VALUES (4, 'Author', 1, 2), (14, 'Popular', 0, 0),
                                       (17, 'Translator', 1, 1), (65535, 'Artist', 1, 1);
        INSERT INTO invites (id, code, chat_id, invite_type, eligibility_rule, requires_approval)
        VALUES (7, 'readlevel', 10, 'generic',
                '{"version":1,"rule":{"type":"minimumReadAccess","minimum":5}}', FALSE),
               (8, 'medalreview', 10, 'generic',
                '{"version":1,"rule":{"type":"medals","medalIds":[4,17]}}', TRUE),
               (9, 'medalsany', 10, 'generic',
                '{"version":1,"rule":{"type":"medals","medalIds":[4,14]}}', FALSE),
               (10, 'combined', 10, 'generic',
                '{"version":1,"rule":{"type":"allOf","rules":[{"type":"chatMembership","chatId":"20"},{"type":"minimumReadAccess","minimum":5},{"type":"medals","medalIds":[4,17]}]}}', TRUE),
               (11, 'eitherlink', 10, 'generic',
                '{"version":1,"rule":{"type":"anyOf","rules":[{"type":"chatMembership","chatId":"20"},{"type":"minimumReadAccess","minimum":5},{"type":"medals","medalIds":[4,17]}]}}', FALSE);"#,
    )
    .unwrap();

    for (code, uid, eligibility) in [
        ("readlevel", 3, PreviewEligibility::Eligible),
        ("readlevel", 4, PreviewEligibility::NotInvited),
        ("readlevel", 5, PreviewEligibility::NotInvited),
        ("medalreview", 3, PreviewEligibility::RequiresApproval),
        ("medalreview", 4, PreviewEligibility::NotInvited),
        ("medalsany", 4, PreviewEligibility::Eligible),
        ("medalsany", 5, PreviewEligibility::NotInvited),
        ("combined", 3, PreviewEligibility::RequiresApproval),
        ("combined", 5, PreviewEligibility::NotInvited),
        ("eitherlink", 5, PreviewEligibility::Eligible),
        ("eitherlink", 4, PreviewEligibility::NotInvited),
    ] {
        assert_eq!(load_preview_invite(conn, uid, code).unwrap().1, eligibility);
    }
    let groups = invite_requirements::read_access_groups(conn).unwrap();
    assert_eq!(groups[0].chat_group_color, None);
    assert_eq!(groups[1].chat_group_color.as_deref(), Some("#2673DD"));
    assert_eq!(groups[1].chat_group_color_dark.as_deref(), Some("#8CB9FF"));
    assert_eq!(
        groups
            .iter()
            .map(|g| (g.id, g.name.as_str(), g.read_access))
            .collect::<Vec<_>>(),
        [
            (102, "Members", 4),
            (101, "Authors", 5),
            (104, "Admins", 255)
        ]
    );
    let medals = invite_requirements::medal_catalog(conn).unwrap();
    assert_eq!(
        medals.iter().map(|m| m.id).collect::<Vec<_>>(),
        [17, 65535, 4]
    );
    assert_eq!(medals[0].name, "Translator");
    assert!(invite_requirements::medals_available(conn, &[65535]).unwrap());
    assert!(!invite_requirements::medals_available(conn, &[4, 14]).unwrap());
    assert!(invite_requirements::medals_available(conn, &[4, 17]).unwrap());
    assert!(!invite_requirements::medals_available(conn, &[4, 18]).unwrap());
    for (code, direct_group) in [("combined", Some(20)), ("eitherlink", None)] {
        let (invite, _) = load_preview_invite(conn, 3, code).unwrap();
        let response = crate::features::chats::invites::invite_to_response(invite).unwrap();
        assert_eq!(response.required_chat_id, direct_group);
        assert_eq!(response.requirement.unwrap().membership_chat(), Some(20));
    }
    submit_request(conn, 3, "combined", 135, None).unwrap();
    conn.batch_execute(r"UPDATE common_member_field_forum SET medals = E'14\t17|1' WHERE uid = 3")
        .unwrap();
    assert!(matches!(
        resolve_request(
            conn,
            &Actor::for_test(1),
            135,
            InviteJoinRequestDecision::Approve
        ),
        Err(AppError::Forbidden(_))
    ));
    assert!(!is_member(conn, 10, 3).unwrap());
    redeem_membership(conn, 4, "medalsany").unwrap();
    assert!(is_member(conn, 10, 4).unwrap());
}

#[test]
fn review_requires_current_eligibility_and_admin_but_survives_expiry() {
    let Some(mut fixture) = Fixture::new() else {
        return;
    };
    let conn = &mut fixture.conn;
    assert!(matches!(
        redeem_membership(conn, 3, "review-chat"),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        submit_request(conn, 4, "review-chat", 100, None),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        submit_request(conn, 4, "publiclink", 102, None),
        Err(AppError::BadRequest(_))
    ));

    let request = submit_request(conn, 3, "review-chat", 103, None).unwrap();
    let repeated = submit_request(conn, 3, "review-alt", 104, None).unwrap();
    assert_eq!((request.id, repeated.id, repeated.invite_id), (103, 103, 1));
    assert!(matches!(
        resolve_request(
            conn,
            &Actor::for_test(3),
            103,
            InviteJoinRequestDecision::Approve
        ),
        Err(AppError::Forbidden(_))
    ));
    assert!(ChatsApi::my_join_request(
        &Actor::for_test(4),
        MyInviteJoinRequestQuery { chat_id: 10 },
        conn
    )
    .unwrap()
    .request
    .is_none());
    assert!(!is_member(conn, 10, 3).unwrap());

    conn.batch_execute(
        "DELETE FROM group_membership WHERE chat_id = 20 AND uid = 3;
         UPDATE invites SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = 1;",
    )
    .unwrap();
    assert!(matches!(
        submit_request(conn, 3, "review-chat", 105, None),
        Err(AppError::Gone(_))
    ));
    assert!(matches!(
        resolve_request(
            conn,
            &Actor::for_test(1),
            103,
            InviteJoinRequestDecision::Approve
        ),
        Err(AppError::Forbidden(_))
    ));
    assert_eq!(
        latest_request(conn, 10, 3).unwrap().unwrap().status,
        InviteJoinRequestStatus::Pending
    );
    conn.batch_execute("INSERT INTO group_membership (chat_id, uid) VALUES (20, 3)")
        .unwrap();
    let (resolved, joined) = resolve_request(
        conn,
        &Actor::for_test(1),
        103,
        InviteJoinRequestDecision::Approve,
    )
    .unwrap();
    assert_eq!(
        (resolved.status, resolved.reviewer_uid, joined),
        (
            InviteJoinRequestStatus::Approved,
            Some(1),
            ReviewChange::Approved(GroupKind::Group)
        )
    );
    assert!(is_member(conn, 10, 3).unwrap());

    conn.batch_execute(
        "UPDATE invites SET expires_at = NULL WHERE id = 1;
         INSERT INTO group_membership (chat_id, uid) VALUES (20, 4);",
    )
    .unwrap();
    submit_request(conn, 4, "review-chat", 106, None).unwrap();
    diesel::delete(group_membership::table.find((20_i64, 4)))
        .execute(conn)
        .unwrap();
    assert!(matches!(
        resolve_request(
            conn,
            &Actor::for_test(2),
            106,
            InviteJoinRequestDecision::Approve
        ),
        Err(AppError::Forbidden(_))
    ));
    let (rejected, joined) = resolve_request(
        conn,
        &Actor::for_test(2),
        106,
        InviteJoinRequestDecision::Reject,
    )
    .unwrap();
    assert_eq!(
        (rejected.status, joined),
        (InviteJoinRequestStatus::Rejected, ReviewChange::Rejected)
    );
    assert_eq!(
        resolve_request(
            conn,
            &Actor::for_test(2),
            106,
            InviteJoinRequestDecision::Reject
        )
        .unwrap()
        .1,
        ReviewChange::Unchanged
    );
    assert!(!is_member(conn, 10, 4).unwrap());
}

#[test]
fn revocation_and_direct_join_resolve_only_the_affected_pending_requests() {
    let Some(mut fixture) = Fixture::new() else {
        return;
    };
    let conn = &mut fixture.conn;
    submit_request(conn, 3, "review-any", 110, None).unwrap();
    submit_request(conn, 4, "review-alt", 111, None).unwrap();
    let mut query = ListInviteJoinRequestsQuery {
        chat_id: 10,
        limit: Some(1),
        after: None,
    };
    let first = list_pending_join_requests(
        &Actor::for_test(1),
        ListInviteJoinRequestsQuery {
            after: None,
            ..query
        },
        conn,
    )
    .unwrap();
    assert_eq!(first.requests[0].id, 111);
    query.after = first.next_cursor;
    let second = list_pending_join_requests(&Actor::for_test(1), query, conn).unwrap();
    assert_eq!(second.requests[0].id, 110);
    assert!(second.next_cursor.is_none());
    delete_invite(&Actor::for_test(1), 3, conn).unwrap();
    assert_eq!(
        latest_request(conn, 10, 4).unwrap().unwrap().status,
        InviteJoinRequestStatus::Cancelled
    );
    assert!(matches!(
        resolve_request(
            conn,
            &Actor::for_test(1),
            111,
            InviteJoinRequestDecision::Approve
        ),
        Err(AppError::Conflict(_))
    ));
    assert!(matches!(
        redeem_membership(conn, 4, "target-user"),
        Err(AppError::Forbidden(_))
    ));
    redeem_membership(conn, 3, "target-user").unwrap();
    assert_eq!(
        latest_request(conn, 10, 3).unwrap().unwrap().status,
        InviteJoinRequestStatus::Joined
    );
    diesel::delete(group_membership::table.find((10_i64, 3)))
        .execute(conn)
        .unwrap();
    assert!(matches!(
        redeem_membership(conn, 3, "target-user"),
        Err(AppError::Conflict(_))
    ));
    redeem_membership(conn, 3, "group-link").unwrap();
    redeem_membership(conn, 4, "publiclink").unwrap();
}

#[test]
fn concurrent_submissions_reviews_and_revocation_preserve_membership_consistency() {
    let Some(mut fixture) = Fixture::new() else {
        return;
    };
    let (mut left, mut right) = (fixture.connect(), fixture.connect());
    let (first, second) = std::thread::scope(|scope| {
        let first = scope.spawn(|| submit_request(&mut left, 3, "review-any", 120, None).unwrap());
        let second = submit_request(&mut right, 3, "review-alt", 121, None).unwrap();
        (first.join().unwrap(), second)
    });
    assert_eq!(first.id, second.id);

    let approvals = std::thread::scope(|scope| {
        let first_result = scope.spawn(|| {
            resolve_request(
                &mut left,
                &Actor::for_test(1),
                first.id,
                InviteJoinRequestDecision::Approve,
            )
            .unwrap()
        });
        let second_result = resolve_request(
            &mut right,
            &Actor::for_test(2),
            first.id,
            InviteJoinRequestDecision::Approve,
        )
        .unwrap();
        [first_result.join().unwrap(), second_result]
    });
    assert_eq!(
        approvals
            .iter()
            .filter(|(_, change)| matches!(change, ReviewChange::Approved(_)))
            .count(),
        1
    );
    assert_eq!(approvals[0].0.reviewer_uid, approvals[1].0.reviewer_uid);

    let request = submit_request(&mut fixture.conn, 4, "review-alt", 122, None).unwrap();
    let approval = std::thread::scope(|scope| {
        let revocation = scope.spawn(|| delete_invite(&Actor::for_test(1), 3, &mut left).unwrap());
        let approval = resolve_request(
            &mut right,
            &Actor::for_test(2),
            request.id,
            InviteJoinRequestDecision::Approve,
        );
        revocation.join().unwrap();
        approval
    });
    let final_request = latest_request(&mut fixture.conn, 10, 4).unwrap().unwrap();
    if approval.is_ok() {
        assert_eq!(final_request.status, InviteJoinRequestStatus::Approved);
        assert!(is_member(&mut fixture.conn, 10, 4).unwrap());
    } else {
        assert_eq!(final_request.status, InviteJoinRequestStatus::Cancelled);
        assert!(!is_member(&mut fixture.conn, 10, 4).unwrap());
    }
}

#[test]
fn different_applicants_share_the_chat_but_keep_a_stable_read_boundary() {
    let Some(mut fixture) = Fixture::new() else {
        return;
    };
    let mut other = fixture.connect();
    let conn = &mut fixture.conn;
    conn.batch_execute(
        "INSERT INTO groups (id, name, last_message_id) VALUES (9876850331, 'Burst', 100);
         INSERT INTO invites (id, code, chat_id, invite_type, requires_approval)
         VALUES (20, 'burst-join', 9876850331, 'generic', FALSE),
                (21, 'burst-apply', 9876850331, 'generic', TRUE);",
    )
    .unwrap();
    other.batch_execute("SET lock_timeout = '500ms'").unwrap();
    conn.transaction::<_, AppError, _>(|conn| {
        redeem_membership(conn, 3, "burst-join")?;
        // All three transactions would block here under an exclusive chat lock.
        submit_request(&mut other, 4, "burst-apply", 201, None)?;
        redeem_membership(&mut other, 5, "burst-join")?;
        super::super::lock_chat(&mut other, 9876850331, false)?;
        let error = other
            .batch_execute("UPDATE groups SET last_message_id=101 WHERE id=9876850331")
            .unwrap_err();
        assert!(error.to_string().contains("lock timeout"));
        Ok(())
    })
    .unwrap();
    other
        .batch_execute("UPDATE groups SET last_message_id=101 WHERE id=9876850331")
        .unwrap();
    redeem_membership(&mut other, 6, "burst-join").unwrap();
    let cursors = group_membership::table
        .filter(group_membership::chat_id.eq(9876850331_i64))
        .order(group_membership::uid)
        .select((
            group_membership::uid,
            group_membership::last_read_message_id,
        ))
        .load::<(i32, Option<i64>)>(conn)
        .unwrap();
    assert_eq!(cursors, [(3, Some(100)), (5, Some(100)), (6, Some(101))]);
}

#[test]
fn concurrent_apply_and_redeem_never_leave_a_member_pending() {
    let Some(mut fixture) = Fixture::new() else {
        return;
    };
    let mut other = fixture.connect();
    std::thread::scope(|scope| {
        let application = scope.spawn(|| submit_request(&mut other, 3, "review-any", 202, None));
        redeem_membership(&mut fixture.conn, 3, "target-user").unwrap();
        match application.join().unwrap() {
            Ok(_) => assert_eq!(
                latest_request(&mut fixture.conn, 10, 3)
                    .unwrap()
                    .unwrap()
                    .status,
                InviteJoinRequestStatus::Joined
            ),
            Err(AppError::Conflict(_)) => {
                assert!(latest_request(&mut fixture.conn, 10, 3).unwrap().is_none())
            }
            _ => panic!("unexpected application result"),
        }
    });
}
