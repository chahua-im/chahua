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
    // Unknown conditions must not silently create an unrestricted invitation.
    assert!(serde_json::from_value::<CreateInviteBody>(json!({
        "chatId": "10", "inviteType": "generic", "requirements": [],
    }))
    .is_err());
    for kind in ["generic", "membership"] {
        assert!(serde_json::from_value::<CreateInviteBody>(json!({
            "chatId": "10", "inviteType": kind, "requiredChatId": "20",
        }))
        .is_err());
    }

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
fn forum_requirements_validate_read_access_and_medal_bounds() {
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
        assert_eq!(
            policy::validate_create_body(&body).is_ok(),
            valid,
            "{requirement}"
        );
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
            (json!([chat]), false),
            (
                json!([chat, {"type":"chatMembership", "chatId":"21"}]),
                false,
            ),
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
async fn invite_cards_and_previews_separate_visibility_from_join_permission() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    conn.batch_execute(
        r#"INSERT INTO media (id,storage_key,content_type,size,file_name,purpose,created_at)
         VALUES (9876783100,'cards/icon.png','image/png',1,'icon.png','avatar',now());
         INSERT INTO groups (id, name, description, avatar_image_id)
         VALUES (9876783100, 'Destination', 'Description', 9876783100), (9876783101, 'Source', NULL, NULL);
         INSERT INTO invites (id, code, chat_id, invite_type, target_uid, eligibility_rule)
         VALUES (9876783101, 'expired1', 9876783100, 'generic', NULL, NULL),
                (9876783102, 'revoked1', 9876783100, 'generic', NULL, NULL),
                (9876783103, 'used0001', 9876783100, 'targeted', 9, NULL),
                (9876783104, 'targeted', 9876783100, 'targeted', 9, NULL),
                (9876783105, 'members1', 9876783100, 'generic', NULL,
                    '{"version":1,"rule":{"type":"chatMembership","chatId":"9876783101"}}'),
                (9876783106, 'active01', 9876783100, 'generic', NULL, NULL);
         UPDATE invites SET expires_at = NOW() - INTERVAL '1 day' WHERE id = 9876783101;
         UPDATE invites SET revoked_at = NOW() WHERE id = 9876783102;
         UPDATE invites SET used_at = NOW() WHERE id = 9876783103;
         INSERT INTO group_membership (chat_id, uid, role, joined_at)
         VALUES (9876783100, 7, 'member', NOW()), (9876783101, 8, 'member', NOW());"#,
    )
    .unwrap();

    check_public_card(&services.chats, &mut conn);
    let mut preview = |uid, code: &str| {
        services.chats.preview_invite(
            &mut conn,
            &Actor::for_test(uid),
            GetInviteByCodeQuery {
                invite_code: code.into(),
            },
        )
    };
    assert!(matches!(preview(8, ""), Err(AppError::BadRequest(_))));
    assert!(matches!(preview(8, "missing1"), Err(AppError::NotFound(_))));
    assert!(matches!(preview(7, "expired1"), Err(AppError::Gone(_))));
    assert!(matches!(preview(8, "revoked1"), Err(AppError::Gone(_))));

    for (code, uid, can_join) in [
        ("active01", 8, true),
        ("targeted", 8, false),
        ("targeted", 9, true),
        ("members1", 8, true),
        ("members1", 9, false),
        ("used0001", 9, false),
    ] {
        let result = preview(uid, code).unwrap();
        assert_eq!(result.can_join, can_join, "{code}, uid {uid}");
        assert!(!result.already_member && !result.can_apply);
        assert!(result.invite.target_uid.is_none_or(|target| target == uid));
    }
    let member = preview(7, "used0001").unwrap();
    assert!(member.already_member && !member.can_join);
}

fn check_public_card(chats: &ChatsApi, conn: &mut PgConnection) {
    use diesel::connection::InstrumentationEvent;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let queries = Arc::new(AtomicUsize::new(0));
    let recorded = queries.clone();
    conn.set_instrumentation(move |event: InstrumentationEvent<'_>| {
        if matches!(event, InstrumentationEvent::StartQuery { .. }) {
            recorded.fetch_add(1, Ordering::Relaxed);
        }
    });
    let card = chats.invite_card(conn, " used0001 ").unwrap();
    assert_eq!(queries.load(Ordering::Relaxed), 1);
    assert_eq!(card.description.as_deref(), Some("Description"));
    assert!(card.avatar.unwrap().ends_with("/cards/icon.png"));
    conn.batch_execute("UPDATE media SET deleted_at = now() WHERE id = 9876783100")
        .unwrap();
    assert!(chats
        .invite_card(conn, "used0001")
        .unwrap()
        .avatar
        .is_none());
    for code in ["expired1", "revoked1"] {
        assert!(matches!(
            chats.invite_card(conn, code),
            Err(AppError::Gone(_))
        ));
    }
    assert!(matches!(
        chats.invite_card(conn, "missing1"),
        Err(AppError::NotFound(_))
    ));
}
