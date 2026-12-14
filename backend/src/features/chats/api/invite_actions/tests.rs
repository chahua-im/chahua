use super::*;
use diesel::connection::SimpleConnection;

#[test]
fn create_allows_membership_requirements_and_review_for_generic() {
    let valid = serde_json::from_value::<CreateInviteBody>(json!({
        "chatId": "10", "inviteType": "generic", "requirement": {"type": "chatMembership", "chatId": "20"},
        "requiresApproval": true,
    }))
    .unwrap();
    assert!(policy::validate_create_body(&valid).is_ok());
    assert!(serde_json::from_value::<CreateInviteBody>(json!({
        "chatId": "10", "inviteType": "generic", "requiredUserGroupIds": [7, 9],
    }))
    .is_err());

    let direct = serde_json::from_value::<CreateInviteBody>(json!({
        "chatId": "10", "inviteType": "targeted", "targetUid": 42,
    }))
    .unwrap();
    assert!(policy::validate_create_body(&direct).is_ok());
    assert!(policy::validate_create_body(&CreateInviteBody {
        requires_approval: true,
        ..direct
    })
    .is_err());
}

#[test]
fn create_validates_forum_requirements_as_a_single_rule() {
    for (requirement, valid) in [
        (json!({"type": "minimumReadAccess", "minimum": 0}), true),
        (json!({"type": "minimumReadAccess", "minimum": 10}), true),
        (json!({"type": "minimumReadAccess", "minimum": 11}), false),
        (json!({"type": "medals", "medalIds": [65535]}), true),
        (json!({"type": "medals", "medalIds": [65536]}), false),
        (json!({"type": "medals", "medalIds": [4, 17]}), true),
        (json!({"type": "medals", "medalIds": []}), false),
        (json!({"type": "medals", "medalIds": [0]}), false),
    ] {
        let body = serde_json::from_value::<CreateInviteBody>(json!({
            "chatId": "10", "inviteType": "generic", "requirement": requirement,
        }))
        .unwrap();
        assert_eq!(policy::validate_create_body(&body).is_ok(), valid);
    }
}

#[test]
fn combinations_require_two_or_three_distinct_leaf_conditions() {
    let chat = json!({"type": "chatMembership", "chatId": "20"});
    let access = json!({"type": "minimumReadAccess", "minimum": 5});
    let medals = json!({"type": "medals", "medalIds": [4, 17]});
    for kind in ["allOf", "anyOf"] {
        for (rules, valid) in [
            (json!([chat, access]), true),
            (json!([chat, access, medals]), true),
            (json!([]), false),
            (json!([chat]), false),
            (
                json!([chat, {"type":"chatMembership", "chatId":"21"}]),
                false,
            ),
            (json!([chat, access, medals, medals]), false),
            (
                json!([medals, {"type":"minimumReadAccess","minimum":11}]),
                false,
            ),
            (
                json!([chat, {"type":"anyOf","rules":[access, medals]}]),
                false,
            ),
        ] {
            let body = serde_json::from_value::<CreateInviteBody>(json!({
                "chatId": "10", "inviteType": "generic", "requiresApproval": true,
                "requirement": {"type": kind, "rules": rules},
            }))
            .unwrap();
            assert_eq!(
                policy::validate_create_body(&body).is_ok(),
                valid,
                "{kind} {rules}"
            );
        }
    }
}

#[test]
fn preview_availability_is_independent_of_join_permission() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE invites (LIKE public.invites INCLUDING ALL);
         CREATE TEMP TABLE group_membership (LIKE public.group_membership INCLUDING ALL);
         INSERT INTO invites (id, code, chat_id, invite_type, created_at, target_uid, eligibility_rule)
         VALUES (1, 'expired1', 10, 'generic', NOW(), NULL, NULL),
                (2, 'revoked1', 10, 'generic', NOW(), NULL, NULL),
                (3, 'used0001', 10, 'targeted', NOW(), 9, NULL),
                (4, 'targeted', 10, 'targeted', NOW(), 9, NULL),
                (5, 'members1', 10, 'generic', NOW(), NULL,
                    '{\"version\":1,\"rule\":{\"type\":\"chatMembership\",\"chatId\":\"20\"}}'),
                (6, 'active01', 10, 'generic', NOW(), NULL, NULL);
         UPDATE invites SET expires_at = NOW() - INTERVAL '1 day' WHERE id = 1;
         UPDATE invites SET revoked_at = NOW() WHERE id = 2;
         UPDATE invites SET used_at = NOW() WHERE id = 3;
         INSERT INTO group_membership (chat_id, uid, role, joined_at)
         VALUES (10, 7, 'member', NOW()), (20, 8, 'member', NOW());",
    )
    .unwrap();

    use crate::transport::rpc::error::{RpcError, RpcErrorCode};
    for uid in [7, 8, 9] {
        for (code, expected) in [
            ("missing1", RpcErrorCode::NotFound),
            ("expired1", RpcErrorCode::Gone),
            ("revoked1", RpcErrorCode::Gone),
            ("", RpcErrorCode::BadRequest),
        ] {
            let error = match load_preview_invite(&mut conn, uid, code) {
                Err(error) => error,
                Ok(_) => panic!("unexpected preview for {code}, uid {uid}"),
            };
            assert_eq!(RpcError::from(error).code, expected, "{code}, uid {uid}");
        }
    }
    for (code, uid, expected) in [
        ("active01", 7, PreviewEligibility::AlreadyMember),
        ("active01", 8, PreviewEligibility::Eligible),
        ("active01", 9, PreviewEligibility::Eligible),
        ("targeted", 7, PreviewEligibility::AlreadyMember),
        ("targeted", 8, PreviewEligibility::NotInvited),
        ("targeted", 9, PreviewEligibility::Eligible),
        ("members1", 7, PreviewEligibility::AlreadyMember),
        ("members1", 8, PreviewEligibility::Eligible),
        ("members1", 9, PreviewEligibility::NotInvited),
        ("used0001", 7, PreviewEligibility::AlreadyMember),
        ("used0001", 8, PreviewEligibility::NotInvited),
        ("used0001", 9, PreviewEligibility::Used),
    ] {
        let (invite, eligibility) = load_preview_invite(&mut conn, uid, code).unwrap();
        assert_eq!(invite.code, code);
        assert_eq!(eligibility, expected, "{code}, uid {uid}");
    }
}

#[test]
fn invite_cursor_preserves_time_and_id_and_rejects_bad_input() {
    let time: DateTime<Utc> = "2026-11-05T12:00:00.123456Z".parse().unwrap();
    let cursor = format!("{}|{}", time.to_rfc3339(), i64::MAX);
    assert_eq!(parse_invite_cursor(&cursor).unwrap(), (time, i64::MAX));
    for value in [
        "",
        "abc|2",
        "2026-11-05T00:00:00Z|x",
        "2026-11-05T00:00:00Z|1|2",
    ] {
        assert!(parse_invite_cursor(value).is_err());
    }
}

#[test]
fn active_filter_keeps_old_invites_and_unfiltered_pagination_stays_compatible() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE invites (LIKE public.invites INCLUDING ALL);
         INSERT INTO invites (id, code, chat_id, invite_type, creator_uid, created_at, expires_at)
         SELECT n, 'code' || lpad(n::text, 8, '0'), 10, 'generic', 1,
                '2020-01-01'::timestamptz, '2021-01-01'::timestamptz
         FROM generate_series(2, 122) n;
         INSERT INTO invites (id, code, chat_id, invite_type, creator_uid, created_at)
         VALUES (1, 'old-valid', 10, 'generic', 1, '2019-01-01'),
                (123, 'otheruser', 10, 'generic', 2, '2020-01-01');
         UPDATE invites SET expires_at = NULL, revoked_at = NOW() WHERE id = 122;
         UPDATE invites SET expires_at = NULL, used_at = NOW(), invite_type = 'targeted', target_uid = 1 WHERE id = 121;"
    ).unwrap();
    let active = load_invite_page(
        &Actor::for_test(1),
        ListInvitesQuery {
            group_id: None,
            limit: Some(30),
            active_only: Some(true),
            after: None,
        },
        &mut conn,
    )
    .unwrap();
    assert_eq!(
        active.invites.iter().map(|row| row.id).collect::<Vec<_>>(),
        vec![1]
    );
    assert!(active.next_cursor.is_none());
    // Avoid depending on identity-provider fixtures for the used targeted record.
    conn.batch_execute(
        "UPDATE invites SET invite_type = 'generic', target_uid = NULL WHERE id = 121",
    )
    .unwrap();
    let mut ids = Vec::new();
    let mut after = None;
    loop {
        let page = load_invite_page(
            &Actor::for_test(1),
            ListInvitesQuery {
                group_id: None,
                limit: Some(30),
                active_only: None,
                after,
            },
            &mut conn,
        )
        .unwrap();
        ids.extend(page.invites.iter().map(|row| row.id));
        after = page.next_cursor;
        if after.is_none() {
            break;
        }
    }
    assert_eq!(ids, (1..=122).rev().collect::<Vec<_>>());
}

#[tokio::test(flavor = "multi_thread")]
async fn invite_cards_use_one_query_and_ignore_personal_eligibility() {
    use diesel::connection::InstrumentationEvent;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    conn.batch_execute(
        "INSERT INTO media (id,storage_key,content_type,size,file_name,purpose,created_at)
         VALUES (9876783000,'cards/icon.png','image/png',1,'icon.png','avatar',now());
         INSERT INTO groups (id,name,description,avatar_image_id)
         VALUES (9876783000,'Card','Description',9876783000);
         INSERT INTO invites (id,code,chat_id,invite_type,target_uid,used_at)
         VALUES (9876783000,'cardused',9876783000,'targeted',9,now());",
    )
    .unwrap();
    let queries = Arc::new(AtomicUsize::new(0));
    let recorded = queries.clone();
    conn.set_instrumentation(move |event: InstrumentationEvent<'_>| {
        if matches!(event, InstrumentationEvent::StartQuery { .. }) {
            recorded.fetch_add(1, Ordering::Relaxed);
        }
    });
    let card = services.chats.invite_card(&mut conn, " cardused ").unwrap();
    assert_eq!(queries.load(Ordering::Relaxed), 1);
    assert_eq!(card.description.as_deref(), Some("Description"));
    assert!(card.avatar.unwrap().ends_with("/cards/icon.png"));
    conn.batch_execute("UPDATE media SET deleted_at = now() WHERE id = 9876783000")
        .unwrap();
    assert!(services
        .chats
        .invite_card(&mut conn, "cardused")
        .unwrap()
        .avatar
        .is_none());
    for patch in [
        "expires_at = now()",
        "expires_at = NULL, revoked_at = now()",
    ] {
        conn.batch_execute(&format!("UPDATE invites SET {patch} WHERE id = 9876783000"))
            .unwrap();
        assert!(matches!(
            services.chats.invite_card(&mut conn, "cardused"),
            Err(AppError::Gone(_))
        ));
    }
    assert!(matches!(
        services.chats.invite_card(&mut conn, "missingcode"),
        Err(AppError::NotFound(_))
    ));
}
