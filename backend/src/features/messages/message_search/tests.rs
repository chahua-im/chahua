use chrono::{TimeZone, Utc};

use std::sync::Arc;
use std::time::Duration;

use crate::models::{Message, MessageType, TranscodeStatus};

use super::{
    filter_authoritative_hits_with_counts, normalize_search_text, orphan_ids, plan_index_writes,
    project_message_document, reindex_rows_per_second, MessageSearchConfig, MessageSearchDocument,
    MessageSearchError, MessageSearchFilter, MessageSearchMetrics, MessageSearchService,
    SearchHitCandidate, ThreadScope, UpsertBatch, RANKING_RULES, SETUP_TASK_WAIT_TIMEOUT,
    TASK_WAIT_TIMEOUT,
};

fn message(id: i64, text: Option<&str>) -> Message {
    Message {
        system_kind: None,
        forwarded_from_message_id: None,
        id,
        message: text.map(str::to_owned),
        metadata: None,
        message_type: MessageType::Text,
        reply_to_id: None,
        reply_root_id: None,
        client_generated_id: format!("client-{id}"),
        sender_uid: 7,
        chat_id: 10,
        created_at: Utc
            .timestamp_millis_opt(1_700_000_000_000 + id)
            .single()
            .unwrap(),
        updated_at: None,
        deleted_at: None,
        has_attachments: false,
        has_thread: false,
        has_reactions: false,
        sticker_id: None,
        is_published: true,
        transcode_status: TranscodeStatus::None,
        forwarded_bundle_id: None,
    }
}

#[test]
fn reindex_speed_decays_by_elapsed_time_not_batch_count() {
    let initial = reindex_rows_per_second(None, 200, Duration::from_secs(2));
    assert_eq!(initial, 100.0);
    let after_minute = reindex_rows_per_second(Some(initial), 3000, Duration::from_secs(60));
    assert!((after_minute - 75.0).abs() < 1e-10);

    let halfway = reindex_rows_per_second(Some(initial), 1500, Duration::from_secs(30));
    let after_two_batches = reindex_rows_per_second(Some(halfway), 1500, Duration::from_secs(30));
    assert!((after_two_batches - after_minute).abs() < 1e-10);
    assert_eq!(
        reindex_rows_per_second(Some(initial), 10, Duration::ZERO),
        initial,
    );
}

#[test]
fn upsert_batches_use_exact_encoded_bytes_and_preserve_documents() {
    let document =
        |id| project_message_document(&message(id, Some(r#"quote=" slash=\ 你好"#))).unwrap();
    let limit = (serde_json::to_vec(&document(1)).unwrap().len() + 1) * 2;
    let mut batch = UpsertBatch::default();
    assert!(batch.push(document(1), 1000, limit).unwrap().is_none());
    assert!(batch.push(document(2), 1000, limit).unwrap().is_none());
    let full = batch.push(document(3), 1000, limit).unwrap().unwrap();
    assert_eq!(full.body.len(), limit);

    let decode = |body: Vec<u8>| {
        serde_json::Deserializer::from_slice(&body)
            .into_iter::<MessageSearchDocument>()
            .map(|doc| doc.unwrap().id)
            .collect::<Vec<_>>()
    };
    let oversized = project_message_document(&message(4, Some(&"x".repeat(limit)))).unwrap();
    assert!(matches!(
        batch.push(oversized, 1000, limit),
        Err(MessageSearchError::DocumentTooLarge { id, .. }) if id == "4"
    ));
    assert!(batch.push(document(5), 1000, limit).unwrap().is_none());
    assert_eq!(decode(full.body), ["1", "2"]);
    assert_eq!(decode(batch.body), ["3", "5"]);
}

#[tokio::test]
async fn rejected_upsert_does_not_stop_later_upserts_or_deletes() {
    use axum::{http::StatusCode, response::IntoResponse, routing::post, Json, Router};
    use serde_json::json;

    let router =
        Router::new()
            .route(
                "/indexes/messages_test/documents",
                post(|body: String| async move {
                    let docs: Vec<_> = body
                        .lines()
                        .map(|line| {
                            serde_json::from_str::<MessageSearchDocument>(line)
                                .unwrap()
                                .id
                        })
                        .collect();
                    if docs.first().is_some_and(|id| id == "1") {
                        assert_eq!(
                            docs,
                            (1..=1000).map(|id| id.to_string()).collect::<Vec<_>>()
                        );
                        StatusCode::PAYLOAD_TOO_LARGE.into_response()
                    } else {
                        assert_eq!(docs, ["1001"]);
                        (StatusCode::ACCEPTED, Json(json!({
                    "taskUid": 21, "indexUid": "messages_test", "status": "enqueued",
                    "type": "documentAdditionOrUpdate", "enqueuedAt": "2026-01-01T00:00:00Z"
                }))).into_response()
                    }
                }),
            )
            .route(
                "/indexes/messages_test/documents/delete-batch",
                post(|Json(ids): Json<Vec<String>>| async move {
                    assert_eq!(ids, ["1002"]);
                    (
                        StatusCode::ACCEPTED,
                        Json(json!({
                            "taskUid": 22, "indexUid": "messages_test", "status": "enqueued",
                            "type": "documentDeletion", "enqueuedAt": "2026-01-01T00:00:00Z"
                        })),
                    )
                }),
            );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let service = MessageSearchService::new(
        MessageSearchConfig {
            meili_url: format!("http://{}", listener.local_addr().unwrap()),
            meili_master_key: "test-key".into(),
            index_uid: "messages_test".into(),
        },
        Arc::new(MessageSearchMetrics::new(&prometheus::Registry::new())),
    )
    .unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let documents = (1..=1001)
        .map(|id| project_message_document(&message(id, Some("hello"))).unwrap())
        .collect();
    let writes = service
        .submit_writes(documents, vec![1002], 1000, super::REINDEX_TIMEOUT)
        .await;
    server.abort();

    assert!(matches!(&writes[0].task, Err(MessageSearchError::Meili(_))));
    assert_eq!(writes[1].task.as_ref().unwrap().get_task_uid(), 21);
    assert_eq!(writes[2].task.as_ref().unwrap().get_task_uid(), 22);
}

#[test]
fn index_write_plan_uses_current_rows_and_deletes_recalled_or_missing_messages() {
    let visible = message(1, Some("visible"));
    let mut recalled = message(2, Some("recalled"));
    recalled.deleted_at = Some(recalled.created_at);
    let mut edited = message(3, Some("edited text"));
    let updated_at = edited.created_at + chrono::TimeDelta::seconds(1);
    edited.updated_at = Some(updated_at);

    let (documents, deletes) = plan_index_writes(&[1, 2, 3, 4], vec![edited, recalled, visible]);
    assert_eq!(
        documents
            .iter()
            .map(|doc| doc.id.as_str())
            .collect::<Vec<_>>(),
        ["1", "3"]
    );
    assert_eq!(documents[1].text, "edited text");
    assert_eq!(documents[1].version, updated_at.timestamp_micros());
    assert_eq!(deletes, [2, 4]);
}

#[test]
fn orphan_discovery_keeps_only_missing_ids_inside_the_batch() {
    assert_eq!(
        orphan_ids(
            10,
            20,
            &[11, 15].into_iter().collect(),
            vec![9, 10, 11, 12, 20, 21]
        ),
        [12, 20]
    );
}

#[test]
fn normalization_strips_mentions_and_preserves_cjk_text() {
    assert_eq!(
        normalize_search_text(" @[uid:7] 你好，世界 \n  hello\t@[uid:8] "),
        Some("你好，世界 hello".to_string())
    );
}

#[test]
fn normalization_accepts_one_character_but_not_blank_or_mention_only_text() {
    assert_eq!(normalize_search_text(" 你 ").as_deref(), Some("你"));
    assert_eq!(normalize_search_text(" \t "), None);
    assert_eq!(normalize_search_text("@[uid:7]"), None);
}

#[test]
fn ranking_rules_support_newest_sort_and_relevance_recency_tiebreaker() {
    assert_eq!(RANKING_RULES.first().copied(), Some("sort"));
    assert_eq!(RANKING_RULES.last().copied(), Some("createdAtMillis:desc"));
    assert!(RANKING_RULES.contains(&"words"));
    assert!(RANKING_RULES.contains(&"attributeRank"));
    assert!(RANKING_RULES.contains(&"wordPosition"));
}

#[test]
fn setup_task_timeout_is_longer_than_live_index_timeout() {
    assert!(SETUP_TASK_WAIT_TIMEOUT > TASK_WAIT_TIMEOUT);
}

#[test]
fn service_starts_not_ready_until_index_setup_completes() {
    let service = MessageSearchService::new(
        MessageSearchConfig {
            meili_url: "http://localhost:7700".to_string(),
            meili_master_key: "master-key".to_string(),
            index_uid: "messages_test".to_string(),
        },
        Arc::new(MessageSearchMetrics::new(&prometheus::Registry::new())),
    )
    .unwrap();

    assert!(!service.is_setup_ready());
    service.mark_setup_ready();
    assert!(service.is_setup_ready());
}

#[test]
fn settings_update_skips_matching_settings_and_replaces_legacy_filters() {
    use meilisearch_sdk::settings::Settings;
    let desired = super::settings_update(Settings::default()).unwrap();
    assert!(super::settings_update(desired.clone()).is_none());
    let legacy = desired.with_filterable_attributes(["messageId", "replyRootId"]);
    let patch = serde_json::to_value(super::settings_update(legacy).unwrap()).unwrap();
    assert_eq!(
        patch,
        serde_json::json!({
            "filterableAttributes": [
                {"attributePatterns": ["chatId", "senderUid", "hasAttachment", "hasLink", "timelineScopes"],
                 "features": {"facetSearch": false, "filter": {"equality": true, "comparison": false}}},
                {"attributePatterns": ["createdAtMillis"],
                 "features": {"facetSearch": false, "filter": {"equality": false, "comparison": true}}}
            ]
        })
    );
}

#[test]
fn timeline_scopes_preserve_roots_in_the_main_timeline() {
    let id = 104550883917824000;
    let mut root = message(1, Some("root"));
    root.id = id;
    assert_eq!(
        project_message_document(&root).unwrap().timeline_scopes,
        ["main"]
    );
    root.has_thread = true;
    let mut reply = message(2, Some("reply"));
    reply.reply_root_id = Some(id);
    assert_eq!(
        project_message_document(&root).unwrap().timeline_scopes,
        ["main", "104550883917824000"]
    );
    assert_eq!(
        project_message_document(&reply).unwrap().timeline_scopes,
        ["104550883917824000"]
    );
}

#[test]
fn live_reply_indexing_refreshes_the_root_scope_after_publish_and_recall() {
    use diesel::{connection::SimpleConnection, Connection, PgConnection};
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
        let root = 9876762301_i64;
        let reply = 9876762302;
        conn.batch_execute(
            "INSERT INTO groups (id, name) VALUES (9876762300, 'search scope test');
             INSERT INTO messages (id, chat_id, sender_uid, message_type, message, client_generated_id, created_at, reply_root_id, has_thread)
             VALUES (9876762301, 9876762300, 1, 'text', 'root', 'index-scope-root', now(), NULL, true),
                    (9876762302, 9876762300, 1, 'text', 'reply', 'index-scope-reply', now(), 9876762301, false);",
        )?;
        let (docs, deleted) = super::plan_live_index_writes(conn, vec![reply])?;
        assert!(deleted.is_empty());
        assert_eq!(docs[0].timeline_scopes, ["9876762301"]);
        assert_eq!(docs[1].timeline_scopes, ["main", "9876762301"]);

        conn.batch_execute(
            "UPDATE messages SET deleted_at = now() WHERE id = 9876762302;
             UPDATE messages SET has_thread = false WHERE id = 9876762301;",
        )?;
        let (docs, deleted) = super::plan_live_index_writes(conn, vec![reply])?;
        assert_eq!(deleted, [reply]);
        assert_eq!(docs[0].id, root.to_string());
        assert_eq!(docs[0].timeline_scopes, ["main"]);
        Ok(())
    });
}

#[test]
fn projection_indexes_visible_text_files_and_audio() {
    let visible = message(1, Some("hello 你好"));
    assert_eq!(
        project_message_document(&visible).unwrap().text,
        "hello 你好"
    );

    let mut deleted = message(2, Some("deleted"));
    deleted.deleted_at = Some(Utc::now());
    assert!(project_message_document(&deleted).is_none());

    let mut file = message(3, None);
    file.message_type = MessageType::File;
    file.has_attachments = true;
    let document = project_message_document(&file).unwrap();
    assert_eq!(document.text, "");
    assert!(document.has_attachment);

    let mut audio = message(4, None);
    audio.message_type = MessageType::Audio;
    assert!(project_message_document(&audio).is_some());
    audio.is_published = false;
    assert!(project_message_document(&audio).is_none());

    for kind in [
        MessageType::Sticker,
        MessageType::System,
        MessageType::Forwarded,
        MessageType::Invite,
        MessageType::Placeholder,
    ] {
        let mut excluded = message(5, Some("not indexed"));
        excluded.message_type = kind;
        assert!(project_message_document(&excluded).is_none());
    }

    for (text, expected) in [
        ("see https://example.com/a", true),
        ("http://example.com", false),
        ("plain", false),
    ] {
        assert_eq!(
            project_message_document(&message(5, Some(text)))
                .unwrap()
                .has_link,
            expected
        );
    }
    assert_eq!(
        project_message_document(&message(5, Some("@[uid:7]")))
            .unwrap()
            .text,
        ""
    );
    let mut broadcast = message(6, Some("@[all]"));
    assert_eq!(project_message_document(&broadcast).unwrap().text, "@[all]");
    broadcast.metadata = Some(serde_json::json!({"mentionsEveryone": true}));
    assert_eq!(project_message_document(&broadcast).unwrap().text, "");
    broadcast.message = Some("通知 @[all] @[uid:7] 示例 `@[all]`".into());
    assert_eq!(
        project_message_document(&broadcast).unwrap().text,
        "通知 示例 `@[all]`"
    );
}

#[test]
fn authoritative_filter_preserves_candidate_order_and_drops_stale_rows() {
    let fresh = message(1, Some("fresh"));
    let wrong_chat = message(2, Some("wrong chat"));
    let mut deleted = message(3, Some("deleted"));
    let edited = {
        let mut msg = message(4, Some("edited"));
        msg.updated_at = Some(
            Utc.timestamp_millis_opt(1_700_000_100_000)
                .single()
                .unwrap(),
        );
        msg
    };
    deleted.deleted_at = Some(Utc::now());

    let rows = vec![fresh.clone(), wrong_chat, deleted, edited.clone()];
    let candidates = vec![
        SearchHitCandidate {
            message_id: edited.id,
            version: 1,
        },
        SearchHitCandidate {
            message_id: fresh.id,
            version: project_message_document(&fresh).unwrap().version,
        },
        SearchHitCandidate {
            message_id: 2,
            version: 1,
        },
        SearchHitCandidate {
            message_id: 3,
            version: 1,
        },
    ];

    let filter = MessageSearchFilter {
        chat_ids: vec![10],
        ..Default::default()
    };
    let filtered = filter_authoritative_hits_with_counts(&filter, &candidates, rows).messages;

    assert_eq!(
        filtered
            .iter()
            .map(|message| message.id)
            .collect::<Vec<_>>(),
        vec![1]
    );
}

#[test]
fn authoritative_filter_counts_drop_reasons() {
    let fresh = message(1, Some("fresh"));
    let mut wrong_chat = message(2, Some("wrong chat"));
    wrong_chat.chat_id = 11;
    let mut deleted = message(3, Some("deleted"));
    deleted.deleted_at = Some(Utc::now());
    let edited = {
        let mut msg = message(4, Some("edited"));
        msg.updated_at = Some(
            Utc.timestamp_millis_opt(1_700_000_100_000)
                .single()
                .unwrap(),
        );
        msg
    };

    let rows = vec![fresh.clone(), wrong_chat.clone(), deleted, edited.clone()];
    let candidates = vec![
        SearchHitCandidate {
            message_id: 99,
            version: 1,
        },
        SearchHitCandidate {
            message_id: wrong_chat.id,
            version: project_message_document(&wrong_chat).unwrap().version,
        },
        SearchHitCandidate {
            message_id: 3,
            version: 1,
        },
        SearchHitCandidate {
            message_id: edited.id,
            version: 1,
        },
        SearchHitCandidate {
            message_id: fresh.id,
            version: project_message_document(&fresh).unwrap().version,
        },
    ];

    let filter = MessageSearchFilter {
        chat_ids: vec![10],
        ..Default::default()
    };
    let result = filter_authoritative_hits_with_counts(&filter, &candidates, rows);

    assert_eq!(
        result
            .messages
            .iter()
            .map(|message| message.id)
            .collect::<Vec<_>>(),
        vec![fresh.id]
    );
    assert_eq!(result.drops.missing_db_row, 1);
    assert_eq!(result.drops.wrong_chat, 1);
    assert_eq!(result.drops.not_searchable, 1);
    assert_eq!(result.drops.stale_version, 1);
}

#[test]
fn filter_expression_combines_every_field_and_thread_scope() {
    let mut filter = MessageSearchFilter {
        chat_ids: vec![10, 11],
        thread: ThreadScope::Thread(20),
        sender_uid: Some(7),
        created_from_millis: Some(1000),
        created_before_millis: Some(2000),
        has_attachment: true,
        has_link: true,
    };
    assert_eq!(
        filter.meili_expression(),
        concat!(
            r#"chatId IN ["10", "11"] AND timelineScopes = "20""#,
            " AND senderUid = 7 AND createdAtMillis >= 1000 AND createdAtMillis < 2000",
            " AND hasAttachment = true AND hasLink = true",
        )
    );
    filter.thread = ThreadScope::MainTimeline;
    assert_eq!(
        filter.meili_expression(),
        concat!(
            r#"chatId IN ["10", "11"] AND timelineScopes = "main""#,
            " AND senderUid = 7 AND createdAtMillis >= 1000 AND createdAtMillis < 2000",
            " AND hasAttachment = true AND hasLink = true",
        )
    );
}

#[test]
fn authoritative_filter_checks_chat_link_and_main_timeline_against_current_rows() {
    let candidate = |row: &Message| SearchHitCandidate {
        message_id: row.id,
        version: row.created_at.timestamp_micros(),
    };
    let mut root = message(1, Some("https://example.com/"));
    root.has_thread = true;
    let mut no_link = message(2, Some("plain"));
    no_link.chat_id = 11;
    let mut wrong_chat = message(3, Some("https://example.com/"));
    wrong_chat.chat_id = 12;
    let mut reply = message(4, Some("https://example.com/"));
    reply.reply_root_id = Some(root.id);

    let filter = MessageSearchFilter {
        chat_ids: vec![10, 11],
        has_link: true,
        ..Default::default()
    };
    let candidates = [
        candidate(&root),
        candidate(&no_link),
        candidate(&wrong_chat),
    ];
    let result = filter_authoritative_hits_with_counts(
        &filter,
        &candidates,
        vec![root.clone(), no_link, wrong_chat],
    );
    assert_eq!(result.drops.wrong_chat, 1);
    assert_eq!(result.drops.filter_mismatch, 1);
    assert_eq!(
        result.messages.iter().map(|row| row.id).collect::<Vec<_>>(),
        [root.id]
    );

    let filter = MessageSearchFilter {
        thread: ThreadScope::MainTimeline,
        ..filter
    };
    let candidates = [candidate(&reply), candidate(&root)];
    let result = filter_authoritative_hits_with_counts(&filter, &candidates, vec![root, reply]);
    assert_eq!(result.drops.filter_mismatch, 1);
    assert_eq!(
        result.messages.iter().map(|row| row.id).collect::<Vec<_>>(),
        [1]
    );
}
