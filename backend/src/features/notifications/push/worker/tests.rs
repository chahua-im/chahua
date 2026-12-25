use super::{counted_failure_persistence_action, CountedFailurePersistenceAction};
fn push_job(message_id: i64) -> super::PushJob {
    super::PushJob {
        chat_id: 1,
        sender_uid: 1,
        sender_username: "sender".into(),
        chat_name: "group".into(),
        message_preview: super::super::PushMessagePreview {
            all_mention_offsets: vec![],
            message: None,
            message_type: crate::models::MessageType::Text,
            sticker: None,
            attachments: vec![],
            is_deleted: false,
        },
        body_preview: None,
        message_id,
        thread_root_id: None,
        mentioned_uids: Default::default(),
        reply_target_uid: None,
    }
}

fn subscription(id: i64, uid: i32) -> super::PushSubscription {
    super::PushSubscription {
        id,
        user_id: uid,
        provider: super::PushProvider::WebPush,
        endpoint: Some(format!("https://example.test/{id}")),
        device_token: None,
        apns_environment: None,
        provider_data: serde_json::json!({}),
        created_at: chrono::DateTime::from_timestamp(0, 0).unwrap().naive_utc(),
        client_id: None,
        delivery_failure_count: 0,
        last_delivery_error: None,
        last_delivery_error_at: None,
    }
}

#[tokio::test]
async fn queued_jobs_are_drained_without_waiting_and_bounded_in_fifo_order() {
    use super::{receive_push_batch, PUSH_BATCH_SIZE};

    let (tx, mut rx) = tokio::sync::mpsc::channel(PUSH_BATCH_SIZE + 2);
    assert!(tx.try_send(push_job(0)).is_ok());
    let batch = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        receive_push_batch(&mut rx),
    )
    .await
    .expect("a partial batch must not wait to fill")
    .unwrap();
    assert_eq!(
        batch.iter().map(|job| job.message_id).collect::<Vec<_>>(),
        vec![0]
    );

    for id in 1..=(PUSH_BATCH_SIZE + 2) as i64 {
        assert!(tx.try_send(push_job(id)).is_ok());
    }
    drop(tx);
    let first = receive_push_batch(&mut rx).await.unwrap();
    let second = receive_push_batch(&mut rx).await.unwrap();
    assert_eq!(
        first.iter().map(|job| job.message_id).collect::<Vec<_>>(),
        (1..=PUSH_BATCH_SIZE as i64).collect::<Vec<_>>()
    );
    assert_eq!(
        second.iter().map(|job| job.message_id).collect::<Vec<_>>(),
        vec![PUSH_BATCH_SIZE as i64 + 1, PUSH_BATCH_SIZE as i64 + 2]
    );
    assert!(receive_push_batch(&mut rx).await.is_none());
}

#[test]
fn batch_badges_only_request_distinct_eligible_subscription_users() {
    use super::{batch_recipient_uids, BatchJob, PreparedPush};

    let batch = vec![
        BatchJob {
            job: push_job(1),
            prepared: Ok(Some(PreparedPush {
                subscriptions: vec![
                    subscription(1, 10),
                    subscription(2, 10),
                    subscription(3, 20),
                ],
                is_dm: false,
            })),
            preparation_time: std::time::Duration::ZERO,
        },
        BatchJob {
            job: push_job(2),
            prepared: Ok(None),
            preparation_time: std::time::Duration::ZERO,
        },
        BatchJob {
            job: push_job(3),
            prepared: Err("preparation failed".into()),
            preparation_time: std::time::Duration::ZERO,
        },
        BatchJob {
            job: push_job(4),
            prepared: Ok(Some(PreparedPush {
                subscriptions: vec![subscription(4, 20), subscription(5, 30)],
                is_dm: true,
            })),
            preparation_time: std::time::Duration::ZERO,
        },
    ];

    assert_eq!(batch_recipient_uids(&batch), vec![10, 20, 30]);
}

#[test]
fn later_jobs_use_persisted_failure_counts_and_skip_pruned_subscriptions() {
    use super::super::delivery::DeliveryFailureClass;
    use super::*;

    let metrics = super::super::metrics::PushMetrics::new(&prometheus::Registry::new());
    let sub = subscription(1, 10);
    let mut states = HashMap::new();
    for expected in [1, 2, 3] {
        let (previous, _) = delivery_state(&sub, &states).unwrap();
        let results = vec![DeliveryAttemptResult::Failure {
            failure: DeliveryFailure {
                subscription_id: sub.id,
                user_id: sub.user_id,
                provider: sub.provider,
                class: DeliveryFailureClass::ProviderRejected,
                reason: "rejected".into(),
                action: DeliveryFailureAction::Counted,
            },
            next_failure_count: previous + 1,
        }];
        let changes = collect_delivery_changes(&metrics, results);
        remember_delivery_changes(&mut states, &changes);
        if expected < 3 {
            assert_eq!(delivery_state(&sub, &states), Some((expected, true)));
        } else {
            assert_eq!(delivery_state(&sub, &states), None);
        }
    }

    let other = subscription(2, 20);
    states.insert(
        other.id,
        SubscriptionState::Active {
            failure_count: 2,
            has_failure: true,
        },
    );
    let changes = collect_delivery_changes(
        &metrics,
        vec![DeliveryAttemptResult::Success {
            subscription_id: other.id,
            should_reset_failure_state: true,
        }],
    );
    remember_delivery_changes(&mut states, &changes);
    assert_eq!(delivery_state(&other, &states), Some((0, false)));
}

#[test]
fn failed_delivery_cleanup_rolls_back_all_subscription_changes() {
    use super::super::delivery::DeliveryFailureClass;
    use super::*;
    use diesel::connection::SimpleConnection;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE push_subscriptions (id BIGINT PRIMARY KEY, delivery_failure_count INTEGER NOT NULL CHECK (delivery_failure_count <= 1), last_delivery_error TEXT, last_delivery_error_at TIMESTAMPTZ);
         INSERT INTO push_subscriptions VALUES (1, 1, 'old', now()), (2, 1, 'old', now());",
    ).unwrap();

    let changes = DeliveryChanges {
        reset_ids: vec![1],
        prune_ids: vec![],
        counted_failures: vec![(
            DeliveryFailure {
                subscription_id: 2,
                user_id: 7,
                provider: PushProvider::WebPush,
                class: DeliveryFailureClass::ProviderRejected,
                reason: "rejected".into(),
                action: DeliveryFailureAction::Counted,
            },
            2,
        )],
    };
    assert!(apply_delivery_changes(&mut conn, &changes).is_err());
    let rows = push_subscriptions::table
        .select((
            push_subscriptions::id,
            push_subscriptions::delivery_failure_count,
            push_subscriptions::last_delivery_error,
        ))
        .order(push_subscriptions::id)
        .load::<(i64, i32, Option<String>)>(&mut conn)
        .unwrap();
    assert_eq!(
        rows,
        vec![(1, 1, Some("old".into())), (2, 1, Some("old".into()))]
    );
}

#[test]
fn delivery_changes_only_require_a_connection_for_persistence() {
    use super::super::delivery::DeliveryFailureClass;
    use super::*;

    let metrics = super::super::metrics::PushMetrics::new(&prometheus::Registry::new());
    let success = DeliveryAttemptResult::Success {
        subscription_id: 1,
        should_reset_failure_state: false,
    };
    let ignored_failure = DeliveryAttemptResult::Failure {
        failure: DeliveryFailure {
            subscription_id: 2,
            user_id: 7,
            provider: PushProvider::WebPush,
            class: DeliveryFailureClass::BackendConfig,
            reason: "config".into(),
            action: DeliveryFailureAction::None,
        },
        next_failure_count: 1,
    };
    assert!(collect_delivery_changes(&metrics, vec![success, ignored_failure]).is_empty());
    assert!(!collect_delivery_changes(
        &metrics,
        vec![DeliveryAttemptResult::Success {
            subscription_id: 1,
            should_reset_failure_state: true,
        }],
    )
    .is_empty());
}

#[test]
fn database_delivery_cleanup_resets_records_and_prunes() {
    use super::super::delivery::DeliveryFailureClass;
    use super::*;
    use diesel::connection::SimpleConnection;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE push_subscriptions (id BIGINT PRIMARY KEY, delivery_failure_count INTEGER NOT NULL, last_delivery_error TEXT, last_delivery_error_at TIMESTAMPTZ);
         INSERT INTO push_subscriptions VALUES (1, 2, 'old', now()), (2, 0, NULL, NULL), (3, 2, 'old', now()), (4, 0, NULL, NULL);",
    ).unwrap();
    let failure = |id, action| DeliveryFailure {
        subscription_id: id,
        user_id: 7,
        provider: PushProvider::WebPush,
        class: DeliveryFailureClass::ProviderRejected,
        reason: "rejected".into(),
        action,
    };
    let metrics = super::super::metrics::PushMetrics::new(&prometheus::Registry::new());
    let changes = collect_delivery_changes(
        &metrics,
        vec![
            DeliveryAttemptResult::Success {
                subscription_id: 1,
                should_reset_failure_state: true,
            },
            DeliveryAttemptResult::Failure {
                failure: failure(2, DeliveryFailureAction::Counted),
                next_failure_count: 1,
            },
            DeliveryAttemptResult::Failure {
                failure: failure(3, DeliveryFailureAction::Counted),
                next_failure_count: 3,
            },
            DeliveryAttemptResult::Failure {
                failure: failure(4, DeliveryFailureAction::PruneImmediate),
                next_failure_count: 1,
            },
        ],
    );
    apply_delivery_changes(&mut conn, &changes).unwrap();
    let rows = push_subscriptions::table
        .select((
            push_subscriptions::id,
            push_subscriptions::delivery_failure_count,
            push_subscriptions::last_delivery_error,
            push_subscriptions::last_delivery_error_at,
        ))
        .order(push_subscriptions::id)
        .load::<(
            i64,
            i32,
            Option<String>,
            Option<chrono::DateTime<chrono::Utc>>,
        )>(&mut conn)
        .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0], (1, 0, None, None));
    assert_eq!(
        (rows[1].0, rows[1].1, rows[1].2.as_deref()),
        (2, 1, Some("rejected"))
    );
    assert!(rows[1].3.is_some());
}

#[test]
fn database_push_candidates_keep_preferences_and_thread_membership_boundaries() {
    use super::*;
    use diesel::connection::SimpleConnection;
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute("
        CREATE TEMP TABLE group_membership (chat_id BIGINT, uid INTEGER, muted_until TIMESTAMPTZ, mute_override BOOLEAN, archived BOOLEAN);
        CREATE TEMP TABLE thread_user_states (chat_id BIGINT, uid INTEGER, thread_root_id BIGINT, subscribed BOOLEAN, archived BOOLEAN, muted BOOLEAN NOT NULL DEFAULT FALSE);
        INSERT INTO group_membership VALUES (1,7,NULL,NULL,FALSE),(1,8,NULL,FALSE,FALSE),(1,9,NULL,TRUE,TRUE),(2,10,NULL,FALSE,FALSE);
        INSERT INTO thread_user_states VALUES (1,7,100,TRUE,FALSE),(1,8,100,FALSE,FALSE);
    ").unwrap();
    let mut job = PushJob {
        chat_id: 1,
        sender_uid: 1,
        sender_username: "sender".into(),
        chat_name: "group".into(),
        message_preview: super::super::PushMessagePreview {
            all_mention_offsets: vec![],
            message: None,
            message_type: crate::models::MessageType::Text,
            sticker: None,
            attachments: vec![],
            is_deleted: false,
        },
        body_preview: None,
        message_id: 101,
        thread_root_id: None,
        mentioned_uids: [8, 10].into(),
        reply_target_uid: None,
    };
    let candidates = load_recipient_candidates(&mut conn, &job).unwrap();
    assert_eq!(candidates.len(), 3);
    let settings = candidates
        .iter()
        .map(|c| (c.uid, c.notification_setting.mute_override))
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(settings[&7], None);
    assert_eq!(settings[&8], Some(false));
    assert_eq!(settings[&9], Some(true));
    job.thread_root_id = Some(100);
    let candidates = load_recipient_candidates(&mut conn, &job).unwrap();
    assert_eq!(candidates.len(), 2);
    assert_eq!(
        candidates.iter().find(|c| c.uid == 7).unwrap().thread_state,
        ThreadPushState::ActiveSubscription
    );
    assert_eq!(
        candidates.iter().find(|c| c.uid == 8).unwrap().thread_state,
        ThreadPushState::NoSubscription
    );
    assert!(candidates.iter().all(|c| c.uid != 10));
    for flags in ["muted=true", "muted=false, archived=true"] {
        conn.batch_execute(&format!(
            "UPDATE thread_user_states SET {flags} WHERE uid=7"
        ))
        .unwrap();
        let candidates = load_recipient_candidates(&mut conn, &job).unwrap();
        assert_eq!(
            candidates.iter().find(|c| c.uid == 7).unwrap().thread_state,
            ThreadPushState::MutedSubscription
        );
    }
}

#[test]
fn first_counted_delivery_failure_is_recorded() {
    assert_eq!(
        counted_failure_persistence_action(1),
        CountedFailurePersistenceAction::Record
    );
}

#[test]
fn second_counted_delivery_failure_is_recorded() {
    assert_eq!(
        counted_failure_persistence_action(2),
        CountedFailurePersistenceAction::Record
    );
}

#[test]
fn third_counted_delivery_failure_prunes_subscription() {
    assert_eq!(
        counted_failure_persistence_action(3),
        CountedFailurePersistenceAction::Prune
    );
}
