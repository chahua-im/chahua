use super::*;

#[test]
fn subscribe_defaults_missing_provider_to_web_push() {
    let parsed: SubscribeBody = serde_json::from_str(
        r#"{"endpoint":"https://example.com/push","keys":{"p256dh":"abc","auth":"def"}}"#,
    )
    .expect("parse web push body");

    assert_eq!(parsed.provider, ApiPushProvider::WebPush);
}

#[test]
fn subscribe_validates_apns_payload() {
    let body: SubscribeBody = serde_json::from_str(
        r#"{"provider":"apns","deviceToken":"token-123","environment":"sandbox"}"#,
    )
    .expect("parse APNs body");

    let validated = body.validate().expect("validate APNs body");
    assert_eq!(validated.provider, PushProvider::Apns);
    assert_eq!(validated.device_token.as_deref(), Some("token-123"));
    assert_eq!(validated.apns_environment, Some(PushEnvironment::Sandbox));
}

#[test]
fn subscribe_rejects_missing_web_keys() {
    let body: SubscribeBody = serde_json::from_str(r#"{"endpoint":"https://example.com/push"}"#)
        .expect("parse malformed body");

    assert!(matches!(
        body.validate(),
        Err(AppError::BadRequest("keys are required for web push"))
    ));
}

#[test]
fn apns_transfer_and_client_replacement_preserve_other_subscriptions() {
    use diesel::connection::SimpleConnection;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE push_subscriptions (LIKE public.push_subscriptions INCLUDING ALL)",
    )
    .unwrap();

    let apns = |id, user_id, client: &str, token: &str, environment| NewPushSubscription {
        id,
        user_id,
        provider: PushProvider::Apns,
        endpoint: None,
        device_token: Some(token.into()),
        apns_environment: Some(environment),
        provider_data: serde_json::json!({}),
        created_at: Utc::now().naive_utc(),
        client_id: Some(client.into()),
        delivery_failure_count: 0,
        last_delivery_error: None,
        last_delivery_error_at: None,
    };
    let web = NewPushSubscription {
        id: 1,
        user_id: 10,
        provider: PushProvider::WebPush,
        endpoint: Some("https://push.example.invalid/device".into()),
        device_token: None,
        apns_environment: None,
        provider_data: serde_json::json!({"p256dh": "key", "auth": "secret"}),
        created_at: Utc::now().naive_utc(),
        client_id: Some("client-a".into()),
        delivery_failure_count: 0,
        last_delivery_error: None,
        last_delivery_error_at: None,
    };
    save_subscription(&mut conn, &web).unwrap();
    save_subscription(
        &mut conn,
        &apns(2, 10, "client-a", "shared", PushEnvironment::Sandbox),
    )
    .unwrap();
    save_subscription(
        &mut conn,
        &apns(3, 10, "client-a", "production", PushEnvironment::Production),
    )
    .unwrap();
    save_subscription(
        &mut conn,
        &apns(4, 20, "client-b", "shared", PushEnvironment::Sandbox),
    )
    .unwrap();
    save_subscription(
        &mut conn,
        &apns(5, 10, "client-a", "old", PushEnvironment::Sandbox),
    )
    .unwrap();
    save_subscription(
        &mut conn,
        &apns(6, 10, "client-a", "new", PushEnvironment::Sandbox),
    )
    .unwrap();

    let rows = push_subscriptions::table
        .select((
            push_subscriptions::id,
            push_subscriptions::user_id,
            push_subscriptions::client_id,
            push_subscriptions::provider,
            push_subscriptions::device_token,
            push_subscriptions::apns_environment,
        ))
        .order(push_subscriptions::id)
        .load::<(
            i64,
            i32,
            Option<String>,
            PushProvider,
            Option<String>,
            Option<PushEnvironment>,
        )>(&mut conn)
        .unwrap();
    assert_eq!(
        rows,
        vec![
            (
                1,
                10,
                Some("client-a".into()),
                PushProvider::WebPush,
                None,
                None
            ),
            (
                2,
                20,
                Some("client-b".into()),
                PushProvider::Apns,
                Some("shared".into()),
                Some(PushEnvironment::Sandbox)
            ),
            (
                3,
                10,
                Some("client-a".into()),
                PushProvider::Apns,
                Some("production".into()),
                Some(PushEnvironment::Production)
            ),
            (
                6,
                10,
                Some("client-a".into()),
                PushProvider::Apns,
                Some("new".into()),
                Some(PushEnvironment::Sandbox)
            ),
        ]
    );
}

#[tokio::test]
async fn web_subscriptions_are_scoped_to_the_verified_user_and_client() {
    use crate::features::identity::auth_token::VerifiedSession;
    use crate::features::notifications::dto::push::SubscribeKeys;
    use crate::transport::rpc::test_support;

    let Some(services) = test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    let user_a = 2_000_000_001;
    let user_b = 2_000_000_002;
    diesel::delete(
        push_subscriptions::table.filter(push_subscriptions::user_id.eq_any([user_a, user_b])),
    )
    .execute(&mut conn)
    .unwrap();

    let a_first = VerifiedSession::for_test(user_a, "push-same-client");
    let a_second = VerifiedSession::for_test(user_a, "push-other-client");
    let b_first = VerifiedSession::for_test(user_b, "push-same-client");
    let body = |endpoint: &str| SubscribeBody {
        provider: ApiPushProvider::WebPush,
        endpoint: Some(endpoint.into()),
        keys: Some(SubscribeKeys {
            p256dh: "key".into(),
            auth: "secret".into(),
        }),
        device_token: None,
        environment: None,
    };
    let shared_endpoint = "https://push.example.invalid/shared";
    let other_endpoint = "https://push.example.invalid/other";
    for (session, endpoint) in [
        (&a_first, shared_endpoint),
        (&b_first, shared_endpoint),
        (&a_second, other_endpoint),
    ] {
        services
            .notifications
            .subscribe(&mut conn, session, body(endpoint))
            .await
            .unwrap();
    }

    let status = |conn: &mut PgConnection, session: &VerifiedSession, endpoint: &str| {
        services
            .notifications
            .subscription_status(
                conn,
                session,
                SubscriptionStatusQuery {
                    provider: ApiPushProvider::WebPush,
                    endpoint: Some(endpoint.into()),
                    device_token: None,
                    environment: None,
                },
            )
            .unwrap()
    };

    assert_eq!(
        status(&mut conn, &a_first, shared_endpoint).has_matching_subscription,
        Some(true)
    );
    services
        .notifications
        .unsubscribe(
            &mut conn,
            &a_first,
            UnsubscribeBody {
                provider: ApiPushProvider::WebPush,
                endpoint: Some(shared_endpoint.into()),
                device_token: None,
                environment: None,
            },
        )
        .unwrap();

    assert!(!status(&mut conn, &a_first, shared_endpoint).has_active_subscription);
    assert_eq!(
        status(&mut conn, &b_first, shared_endpoint).has_matching_subscription,
        Some(true)
    );
    assert_eq!(
        status(&mut conn, &a_second, other_endpoint).has_matching_subscription,
        Some(true)
    );
}
