use super::*;
use crate::models::{ForwardPlaceholder, TranscodeStatus};
use crate::utils::ids::{self, IdGen};
use chrono::Utc;

fn test_id_gen() -> &'static IdGen {
    static GENERATOR: std::sync::LazyLock<IdGen> =
        std::sync::LazyLock::new(|| ids::new_generator(0));
    &GENERATOR
}

fn test_writer() -> MessageWriter {
    let metrics = std::sync::Arc::new(crate::infra::metrics::Metrics::new());
    MessageWriter::new(
        std::sync::Arc::new(ids::new_generator(0)),
        crate::infra::media::test_media_store("https://media.example"),
        std::sync::Arc::new(AvatarService::new(None, metrics.avatars.clone())),
        metrics,
    )
}

fn message(id: i64) -> Message {
    Message {
        system_kind: None,
        id,
        message: Some("hello @[uid:9]".into()),
        metadata: None,
        message_type: MessageType::Text,
        reply_to_id: None,
        reply_root_id: None,
        client_generated_id: format!("single-forward-{id}"),
        sender_uid: 7,
        chat_id: 42,
        created_at: Utc::now(),
        updated_at: None,
        deleted_at: None,
        has_attachments: false,
        has_thread: false,
        has_reactions: false,
        sticker_id: None,
        is_published: true,
        transcode_status: TranscodeStatus::None,
        forwarded_bundle_id: None,
        forwarded_from_message_id: None,
    }
}

#[test]
fn only_unfinished_audio_requires_placeholder_consent() {
    let mut source = message(42);
    for (kind, status, pending) in [
        (MessageType::Text, TranscodeStatus::None, false),
        (MessageType::Audio, TranscodeStatus::None, true),
        (MessageType::Audio, TranscodeStatus::Pending, true),
        (MessageType::Audio, TranscodeStatus::Done, false),
        (MessageType::Audio, TranscodeStatus::Failed, false),
    ] {
        source.message_type = kind;
        source.transcode_status = status;
        let reason = ForwardPlaceholder::PendingAudio;
        assert_eq!(
            source_placeholder(&source, true).unwrap(),
            pending.then_some(reason)
        );
        assert_eq!(source_placeholder(&source, false).is_err(), pending);
    }
}

#[test]
fn rejects_system_messages_and_single_invites() {
    let mut source = message(42);
    for kind in [MessageType::System, MessageType::Invite] {
        source.message_type = kind;
        assert!(matches!(
            source_placeholder(&source, true),
            Err(AppError::BadRequest(_))
        ));
    }
}

#[test]
fn retry_matches_sender_destination_origin_and_bundle() {
    let mut existing = message(100);
    existing.forwarded_from_message_id = Some(1);
    existing.forwarded_bundle_id = Some(90);
    existing.reply_root_id = Some(80);
    assert!(validate_retry(&existing, 7, 42, Some(80), 1, Some(90)).is_ok());
    for (uid, chat, thread, origin, bundle) in [
        (8, 42, Some(80), 1, Some(90)),
        (7, 43, Some(80), 1, Some(90)),
        (7, 42, None, 1, Some(90)),
        (7, 42, Some(80), 2, Some(90)),
        (7, 42, Some(80), 1, Some(91)),
    ] {
        assert!(matches!(
            validate_retry(&existing, uid, chat, thread, origin, bundle),
            Err(AppError::Conflict(_))
        ));
    }
}

#[test]
fn attribution_preserves_root_author_and_complete_nested_reply_preview() {
    let mut original = message(1);
    original.sender_uid = 8;
    original.reply_to_id = Some(2);
    let mut reply = message(2);
    reply.forwarded_from_message_id = Some(3);
    let mut reply_origin = message(3);
    reply_origin.sender_uid = 9;
    let mut forwarded = message(100);
    forwarded.forwarded_from_message_id = Some(1);
    let mut origins = ForwardOrigins {
        originals: HashMap::from([(1, original), (3, reply_origin)]),
        replies: HashMap::from([(2, reply)]),
        ..Default::default()
    };
    let profiles = [7, 8, 9]
        .into_iter()
        .map(|uid| {
            (
                uid,
                UserProfile {
                    username: Some(format!("user-{uid}")),
                    gender: 0,
                    user_group: None,
                },
            )
        })
        .collect();
    let avatars = HashMap::new();
    let emojis = HashMap::from([(50, "🙂".into())]);
    let attachments = HashMap::from([(
        2,
        vec![Attachment {
            id: 20,
            uploader_uid: Some(7),
            file_name: "image.png".into(),
            kind: "image/png".into(),
            external_reference: "image".into(),
            size: 10,
            created_at: Utc::now(),
            deleted_at: None,
            width: Some(10),
            height: Some(10),
        }],
    )]);
    let info = origins
        .info_for(&forwarded, &avatars, &profiles, &emojis, &attachments)
        .unwrap();
    assert_eq!(info.sender.uid, 8);
    assert_eq!(info.original_message_id, 1);
    let preview = info.original_reply_to.as_ref().unwrap();
    assert_eq!(preview.forwarded_from_name.as_deref(), Some("user-9"));
    assert_eq!(preview.attachments[0].kind, "image/png");
    assert_eq!(preview.mentions[0].username.as_deref(), Some("user-9"));

    assert!(origins.can_jump_to_original_reply(&forwarded, &info));
    forwarded.chat_id = 43;
    assert!(!origins.can_jump_to_original_reply(&forwarded, &info));
    forwarded.chat_id = 42;
    let reply = origins.replies.get_mut(&2).unwrap();
    reply.message_type = MessageType::Sticker;
    reply.sticker_id = Some(50);
    let info = origins
        .info_for(&forwarded, &avatars, &profiles, &emojis, &attachments)
        .unwrap();
    let preview = info.original_reply_to.as_ref().unwrap();
    assert_eq!(
        preview
            .sticker
            .as_ref()
            .map(|sticker| sticker.emoji.as_str()),
        Some("🙂")
    );
    assert!(preview.forwarded_from_name.is_none());

    origins.replies.get_mut(&2).unwrap().deleted_at = Some(Utc::now());
    assert!(!preview.is_deleted);
    assert!(!origins.can_jump_to_original_reply(&forwarded, &info));
    let info = origins
        .info_for(&forwarded, &avatars, &profiles, &emojis, &attachments)
        .unwrap();
    let preview = info.original_reply_to.unwrap();
    assert!(preview.is_deleted);
    assert!(preview.message.is_none());
    assert!(preview.attachments.is_empty());
    assert!(preview.mentions.is_empty());
    assert!(preview.sticker.is_none());

    origins.replies.get_mut(&2).unwrap().reply_root_id = Some(50);
    assert!(origins
        .info_for(&forwarded, &avatars, &profiles, &emojis, &attachments)
        .unwrap()
        .original_reply_to
        .is_none());

    // Removing the original content does not remove attribution on copies.
    origins.originals.get_mut(&1).unwrap().deleted_at = Some(Utc::now());
    assert!(origins
        .info_for(&forwarded, &avatars, &profiles, &emojis, &attachments)
        .is_some());
    forwarded.message_type = MessageType::Sticker;
    assert!(origins
        .info_for(&forwarded, &avatars, &profiles, &emojis, &attachments)
        .is_none());
    forwarded.message_type = MessageType::Text;
    forwarded.deleted_at = Some(Utc::now());
    assert!(origins
        .info_for(&forwarded, &avatars, &profiles, &emojis, &attachments)
        .is_none());
}

#[test]
fn request_accepts_string_ids_and_optional_thread() {
    let mut json = serde_json::json!({"sourceChatId": "42", "clientGeneratedId": "retry"});
    let body: ForwardMessageBody = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(body.source_chat_id, 42);
    assert_eq!(body.thread_id, None);
    json["threadId"] = "80".into();
    let body: ForwardMessageBody = serde_json::from_value(json).unwrap();
    assert_eq!(body.thread_id, Some(80));
}

/// Run against a migrated disposable database. Dropping the connection
/// rolls back the fixture, including when an assertion fails.
#[tokio::test]
async fn database_attachment_copy_and_retry_require_live_source_access() {
    use diesel::connection::SimpleConnection;
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).expect("connect to test database");
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id, name) VALUES (-76000, 'single-forward-test');
         INSERT INTO group_membership(chat_id, uid) VALUES (-76000, 76000);
         INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                              client_generated_id, created_at, has_attachments)
         VALUES (-76001, -76000, 76001, 'file', NULL, 'single-forward-source-test', NOW(), true);
         INSERT INTO attachments(id, uploader_uid, kind, external_reference, size,
                                 created_at, file_name, deleted_at)
         VALUES (-76002, 76001, 'application/pdf', 'last', 2, NOW(), 'last.pdf', NULL),
                (-76003, 76001, 'application/pdf', 'first', 1, NOW(), 'first.pdf', NULL),
                (-76004, 76001, 'application/pdf', 'deleted', 3, NOW(), 'deleted.pdf', NOW());
         INSERT INTO message_attachments(message_id, attachment_id, position)
         VALUES (-76001, -76003, 0), (-76001, -76004, 1), (-76001, -76002, 2);",
    )
    .unwrap();
    let writer = test_writer();
    let body = ForwardMessageBody {
        allow_placeholders: false,
        source_chat_id: -76000,
        client_generated_id: "single-forward-retry-test".into(),
        thread_id: None,
    };
    assert!(matches!(
        writer
            .prepare_single_forward(&mut conn, 76000, -76000, GroupKind::Group, -76001, &body,)
            .await,
        Err(AppError::BadRequest(
            "Messages with unavailable attachments cannot be forwarded"
        ))
    ));
    let source = messages::table
        .find(-76001_i64)
        .select(Message::as_select())
        .first::<Message>(&mut conn)
        .unwrap();
    assert!(matches!(
        crate::features::messages::capture_forwarded_bundle_items(
            &mut conn,
            crate::features::messages::forwarding::bundles::ForwardSources {
                selected: vec![source],
                external_replies: Vec::new(),
            },
            |_, _| true,
        ),
        Err(AppError::BadRequest(
            "Messages with unavailable attachments cannot be forwarded"
        ))
    ));
    // Removing a tombstone from the source permits forwarding the remaining
    // available attachments, without resurrecting the removed upload.
    conn.batch_execute(
        "DELETE FROM message_attachments WHERE attachment_id=-76004 AND message_id=-76001;",
    )
    .unwrap();
    let PreparedSingleForward::New(prepared) = writer
        .prepare_single_forward(&mut conn, 76000, -76000, GroupKind::Group, -76001, &body)
        .await
        .unwrap()
    else {
        panic!("first attempt must prepare a new copy")
    };
    let copies = prepared.attachments.forward_references();
    assert_eq!(copies.len(), 2);
    assert_eq!(
        copies
            .iter()
            .map(|a| a.external_reference.as_str())
            .collect::<Vec<_>>(),
        ["first", "last"]
    );
    assert_eq!(
        copies.iter().map(|a| a.id).collect::<Vec<_>>(),
        [-76003, -76002]
    );
    assert!(copies.iter().all(|a| a.uploader_uid == Some(76001)));

    // Simulate the committed send, then retry the same operation.
    conn.batch_execute(
        "INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                              created_at, forwarded_from_message_id)
         VALUES (-76005, -76000, 76000, 'file', 'single-forward-retry-test', NOW(), -76001);
         INSERT INTO message_attachments(message_id, attachment_id, position)
         VALUES (-76005, -76003, 0), (-76005, -76002, 1);",
    )
    .unwrap();
    let before = attachments::table
        .filter(attachments::uploader_uid.eq(Some(76000)))
        .count()
        .get_result::<i64>(&mut conn)
        .unwrap();
    let PreparedSingleForward::Existing(existing) = writer
        .prepare_single_forward(&mut conn, 76000, -76000, GroupKind::Group, -76001, &body)
        .await
        .unwrap()
    else {
        panic!("retry must reuse the existing message")
    };
    assert_eq!(existing.id, -76005);
    assert_eq!(
        attachments::table
            .filter(attachments::uploader_uid.eq(Some(76000)))
            .count()
            .get_result::<i64>(&mut conn)
            .unwrap(),
        before
    );
    conn.batch_execute("UPDATE messages SET deleted_at=NOW() WHERE id=-76001;")
        .unwrap();
    assert!(matches!(
        writer
            .prepare_single_forward(&mut conn, 76000, -76000, GroupKind::Group, -76001, &body,)
            .await,
        Err(AppError::NotFound(_))
    ));
    conn.batch_execute(
        "UPDATE messages SET deleted_at=NULL WHERE id=-76001;
                        DELETE FROM group_membership WHERE chat_id=-76000;",
    )
    .unwrap();
    assert!(matches!(
        writer
            .prepare_single_forward(&mut conn, 76000, -76000, GroupKind::Group, -76001, &body,)
            .await,
        Err(AppError::Forbidden(_))
    ));
    let target = messages::table
        .find(-76001_i64)
        .select(crate::features::messages::deletion::DeletionTarget::as_select())
        .first::<crate::features::messages::deletion::DeletionTarget>(&mut conn)
        .unwrap();
    crate::features::messages::deletion::soft_delete_batch(&mut conn, &[target]).unwrap();
    let remaining = message_attachments::table
        .filter(message_attachments::message_id.eq(-76005_i64))
        .order(message_attachments::position.asc())
        .select(message_attachments::attachment_id)
        .load::<i64>(&mut conn)
        .unwrap();
    assert_eq!(remaining, [-76003, -76002]);
    assert_eq!(
        message_attachments::table
            .filter(message_attachments::message_id.eq(-76001_i64))
            .count()
            .get_result::<i64>(&mut conn)
            .unwrap(),
        0
    );
    assert_eq!(
        attachments::table
            .filter(attachments::id.eq_any([-76003_i64, -76002]))
            .filter(attachments::deleted_at.is_null())
            .count()
            .get_result::<i64>(&mut conn)
            .unwrap(),
        2
    );
    conn.batch_execute("ROLLBACK").unwrap();
}

#[tokio::test]
async fn database_single_forward_reuses_flat_and_nested_bundles() {
    use crate::db::schema::forwarded_bundles;
    use crate::dto::messages::ForwardMessagesBody;
    use crate::features::messages::forwarding::bundles::prepare_forward_message;
    use crate::features::messages::{
        load_chat_forwarded_bundle_id, load_target_forwarded_bundle_from_root,
    };
    use diesel::connection::SimpleConnection;

    fn persist(conn: &mut PgConnection, id: i64, prepared: &PreparedMessageSend) {
        diesel::insert_into(messages::table)
            .values((
                messages::id.eq(id),
                messages::chat_id.eq(prepared.chat_id),
                messages::sender_uid.eq(prepared.sender_uid),
                messages::message.eq(&prepared.message),
                messages::message_type.eq(&prepared.message_type),
                messages::client_generated_id.eq(&prepared.client_generated_id),
                messages::created_at.eq(Utc::now()),
                messages::reply_root_id.eq(prepared.reply_root_id),
                messages::forwarded_bundle_id.eq(prepared.forwarded_bundle_id),
                messages::forwarded_from_message_id.eq(prepared.forwarded_from_message_id),
            ))
            .execute(conn)
            .unwrap();
    }

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).expect("connect to test database");
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id, name) VALUES (-76200, 'bundle-source'), (-76210, 'bundle-destination');
         INSERT INTO group_membership(chat_id, uid) VALUES (-76200, 76200), (-76210, 76200);
         INSERT INTO messages(id, chat_id, sender_uid, message_type, message, client_generated_id, created_at)
         VALUES (-76201, -76200, 76201, 'text', 'first', 'bundle-first', NOW()),
                (-76202, -76200, 76201, 'text', 'second', 'bundle-second', NOW()),
                (-76211, -76210, 76200, 'text', 'thread root', 'bundle-thread', NOW());",
    ).unwrap();
    let id_gen = test_id_gen();
    let writer = test_writer();
    let mut flat_bundle_id = None;
    for (source_id, selection) in [
        (-76203, vec![-76201, -76202]),
        (-76204, vec![-76203, -76201]),
    ] {
        let merged = prepare_forward_message(
            &mut conn,
            id_gen,
            76200,
            -76200,
            GroupKind::Group,
            &ForwardMessagesBody {
                allow_placeholders: false,
                source_chat_id: -76200,
                message_ids: selection,
                client_generated_id: format!("bundle-merged-{source_id}"),
                thread_id: None,
            },
        )
        .await
        .unwrap();
        persist(&mut conn, source_id, &merged);
        let bundle_id = merged.forwarded_bundle_id.unwrap();
        let count_before = forwarded_bundles::table
            .count()
            .get_result::<i64>(&mut conn)
            .unwrap();
        let body = ForwardMessageBody {
            allow_placeholders: false,
            source_chat_id: -76200,
            client_generated_id: format!("bundle-single-{source_id}"),
            thread_id: Some(-76211),
        };
        let PreparedSingleForward::New(prepared) = writer
            .prepare_single_forward(&mut conn, 76200, -76210, GroupKind::Group, source_id, &body)
            .await
            .unwrap()
        else {
            panic!("expected a new bundle copy")
        };
        assert_eq!(prepared.message_type, MessageType::Forwarded);
        assert_eq!(prepared.message, merged.message);
        assert_eq!(prepared.forwarded_bundle_id, Some(bundle_id));
        assert_eq!(prepared.forwarded_from_message_id, Some(source_id));
        assert_eq!(prepared.reply_root_id, Some(-76211));
        assert!(prepared.attachments.forward_references().is_empty());
        let copy_id = source_id - 10;
        persist(&mut conn, copy_id, &prepared);
        let PreparedSingleForward::Existing(existing) = writer
            .prepare_single_forward(&mut conn, 76200, -76210, GroupKind::Group, source_id, &body)
            .await
            .unwrap()
        else {
            panic!("retry must reuse the existing copy")
        };
        assert_eq!(existing.id, copy_id);
        // Deleting the source wrapper leaves the destination's bundle and
        // its child details accessible through destination membership.
        diesel::update(messages::table.find(source_id))
            .set(messages::deleted_at.eq(Utc::now()))
            .execute(&mut conn)
            .unwrap();
        let root = load_chat_forwarded_bundle_id(&mut conn, -76210, copy_id, 76200).unwrap();
        assert_eq!(root, bundle_id);
        let bundle = load_target_forwarded_bundle_from_root(&mut conn, root, root).unwrap();
        assert_eq!(bundle.item_count, 2);
        assert_eq!(bundle.preview.as_array().unwrap().len(), 2);
        if let Some(child) = flat_bundle_id {
            assert_eq!(bundle.child_bundle_ids, vec![child]);
            assert_eq!(
                load_target_forwarded_bundle_from_root(&mut conn, root, child)
                    .unwrap()
                    .id,
                child
            );
        } else {
            assert!(bundle.child_bundle_ids.is_empty());
            flat_bundle_id = Some(root);
        }
        assert!(load_chat_forwarded_bundle_id(&mut conn, -76210, copy_id, 76201).is_err());
        assert!(matches!(
            writer
                .prepare_single_forward(
                    &mut conn,
                    76200,
                    -76210,
                    GroupKind::Group,
                    source_id,
                    &body,
                )
                .await,
            Err(AppError::NotFound(_))
        ));
        // Re-forwarding a copy retains the root origin even after deletion,
        // and must not add a bundle or increase the nesting depth.
        let PreparedSingleForward::New(repeated) = writer
            .prepare_single_forward(
                &mut conn,
                76200,
                -76210,
                GroupKind::Group,
                copy_id,
                &ForwardMessageBody {
                    allow_placeholders: false,
                    source_chat_id: -76210,
                    client_generated_id: format!("bundle-repeat-{source_id}"),
                    thread_id: None,
                },
            )
            .await
            .unwrap()
        else {
            panic!("expected a repeated bundle copy")
        };
        assert_eq!(repeated.forwarded_bundle_id, Some(bundle_id));
        assert_eq!(repeated.forwarded_from_message_id, Some(source_id));
        assert_eq!(
            forwarded_bundles::table
                .count()
                .get_result::<i64>(&mut conn)
                .unwrap(),
            count_before
        );
        // Restore the flat wrapper so the next iteration can select it.
        diesel::update(messages::table.find(source_id))
            .set(messages::deleted_at.eq(None::<chrono::DateTime<Utc>>))
            .execute(&mut conn)
            .unwrap();
    }
    conn.batch_execute("ROLLBACK").unwrap();
}

#[tokio::test]
async fn database_forward_holds_source_lock_until_copy_transaction_ends() {
    use diesel::connection::SimpleConnection;
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    // Two connections need committed fixtures. Drop this after both
    // connections, so failed assertions release locks before cleanup.
    struct Fixture(String);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let mut conn = PgConnection::establish(&self.0).unwrap();
            conn.batch_execute(
                "BEGIN;
                 DELETE FROM message_attachments WHERE message_id = -76101;
                 DELETE FROM attachments WHERE id IN (-76102, -76103);
                 DELETE FROM messages WHERE chat_id = -76100;
                 DELETE FROM group_membership WHERE chat_id = -76100;
                 DELETE FROM groups WHERE id = -76100;
                 COMMIT;",
            )
            .unwrap();
        }
    }
    let _fixture = Fixture(url.clone());
    let mut conn = PgConnection::establish(&url).unwrap();
    let mut editor = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id, name) VALUES (-76100, 'forward-lock-test');
         INSERT INTO group_membership(chat_id, uid) VALUES (-76100, 76100);
         INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                              client_generated_id, created_at, has_attachments)
         VALUES (-76101, -76100, 76100, 'text', 'old caption', 'forward-lock-source', NOW(), true);
         INSERT INTO attachments(id, uploader_uid, kind, external_reference,
                                 size, created_at, file_name)
         VALUES (-76102, 76100, 'image/png', 'old.png', 1, NOW(), 'old.png'),
                (-76103, 76100, 'image/png', 'new.png', 1, NOW(), 'new.png');
         INSERT INTO message_attachments(message_id, attachment_id, position) VALUES (-76101, -76102, 0);
         COMMIT;
         BEGIN;",
    ).unwrap();
    let writer = test_writer();
    let body = ForwardMessageBody {
        allow_placeholders: false,
        source_chat_id: -76100,
        client_generated_id: "forward-lock-copy".into(),
        thread_id: None,
    };
    let PreparedSingleForward::New(prepared) = writer
        .prepare_single_forward(&mut conn, 76100, -76100, GroupKind::Group, -76101, &body)
        .await
        .unwrap()
    else {
        panic!("expected a new copy");
    };
    // A second forward can update its destination root while both hold the source.
    editor
        .batch_execute("BEGIN; SET LOCAL lock_timeout = '1s';")
        .unwrap();
    load_forward_sources(&mut editor, 76100, -76100, &[-76101]).unwrap();
    editor
        .batch_execute("UPDATE messages SET has_thread=true WHERE id=-76101; ROLLBACK;")
        .unwrap();
    // Match patch_message's lock-before-replacing-attachments protocol.
    let edit = "BEGIN;
                SET LOCAL lock_timeout = '100ms';
                SELECT id FROM messages WHERE id = -76101 FOR UPDATE;
                UPDATE messages SET message = 'new caption' WHERE id = -76101;
                DELETE FROM message_attachments WHERE message_id = -76101;
                INSERT INTO message_attachments(message_id, attachment_id, position) VALUES (-76101, -76103, 0);
                COMMIT;";
    let error = editor
        .batch_execute(edit)
        .expect_err("edit must wait for the source lock");
    assert!(error.to_string().contains("lock timeout"), "{error}");
    editor.batch_execute("ROLLBACK").unwrap();
    let copied_file = &prepared.attachments.forward_references()[0].file_name;
    assert_eq!(prepared.message.as_deref(), Some("old caption"));
    assert_eq!(copied_file, "old.png");
    conn.batch_execute("ROLLBACK").unwrap();

    // After the forwarding transaction ends, the edit succeeds and the
    // next copy sees the complete new version.
    editor.batch_execute(edit).unwrap();
    conn.batch_execute("BEGIN").unwrap();
    let PreparedSingleForward::New(prepared) = writer
        .prepare_single_forward(&mut conn, 76100, -76100, GroupKind::Group, -76101, &body)
        .await
        .unwrap()
    else {
        panic!("expected a new copy");
    };
    let copied_file = &prepared.attachments.forward_references()[0].file_name;
    assert_eq!(prepared.message.as_deref(), Some("new caption"));
    assert_eq!(copied_file, "new.png");
    conn.batch_execute("ROLLBACK").unwrap();

    conn.batch_execute(
        "INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id, created_at, reply_to_id)
         VALUES (-76099, -76100, 76100, 'text', 'forward-lock-reply', NOW(), -76101),
                (-76098, -76100, 76100, 'text', 'forward-lock-other', NOW(), NULL);",
    ).unwrap();
    std::thread::scope(|scope| {
        let forward = editor
            .transaction::<_, AppError, _>(|editor| {
                editor.batch_execute(
                    "SET LOCAL statement_timeout = '5s';
                SELECT id FROM messages WHERE id = -76101 FOR UPDATE;",
                )?;
                let forward = scope
                    .spawn(|| load_forward_sources(&mut conn, 76100, -76100, &[-76099, -76098]));
                // Resume the bulk recall only once the forward is waiting for its quote.
                editor.batch_execute(
                    "DO $$ BEGIN WHILE NOT EXISTS (
                SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
            ) LOOP PERFORM pg_sleep(0.01); END LOOP; END $$;",
                )?;
                crate::features::messages::deletion::delete_selection(
                    editor,
                    -76100,
                    76100,
                    false,
                    &[-76101, -76099],
                )?;
                Ok(forward)
            })
            .unwrap();
        let sources = forward.join().unwrap().unwrap();
        assert_eq!(
            sources.selected.iter().map(|m| m.id).collect::<Vec<_>>(),
            [-76098]
        );
        assert!(sources.external_replies.is_empty());
    });
}

#[test]
fn retry_matches_origin_and_destination_without_comparing_mutable_content() {
    let mut existing = message(100);
    existing.forwarded_from_message_id = Some(1);
    existing.reply_root_id = Some(80);
    existing.message = Some("copied before source edit".into());
    assert!(validate_retry(&existing, 7, 42, Some(80), 1, None).is_ok());
    for (uid, chat, thread, origin) in [
        (8, 42, Some(80), 1),
        (7, 43, Some(80), 1),
        (7, 42, None, 1),
        (7, 42, Some(81), 1),
        (7, 42, Some(80), 2),
    ] {
        assert!(matches!(
            validate_retry(&existing, uid, chat, thread, origin, None),
            Err(AppError::Conflict(_))
        ));
    }
    existing.forwarded_from_message_id = None;
    assert!(validate_retry(&existing, 7, 42, Some(80), 1, None).is_err());
}

#[test]
fn bundle_retry_requires_the_same_origin_bundle_and_destination() {
    let mut existing = message(100);
    existing.message_type = MessageType::Forwarded;
    existing.forwarded_from_message_id = Some(1);
    existing.forwarded_bundle_id = Some(90);
    existing.reply_root_id = Some(80);
    assert!(validate_retry(&existing, 7, 42, Some(80), 1, Some(90)).is_ok());
    for (uid, chat, thread, origin, bundle) in [
        (8, 42, Some(80), 1, Some(90)),
        (7, 43, Some(80), 1, Some(90)),
        (7, 42, None, 1, Some(90)),
        (7, 42, Some(80), 2, Some(90)),
        (7, 42, Some(80), 1, Some(91)),
        (7, 42, Some(80), 1, None),
    ] {
        assert!(matches!(
            validate_retry(&existing, uid, chat, thread, origin, bundle),
            Err(AppError::Conflict(_))
        ));
    }
    // A merged send using the same bundle is a different operation.
    existing.forwarded_from_message_id = None;
    assert!(validate_retry(&existing, 7, 42, Some(80), 1, Some(90)).is_err());
}

#[test]
fn rejects_non_forwardable_source_message_types() {
    let mut source = message(42);
    for kind in [MessageType::System, MessageType::Invite] {
        source.message_type = kind;
        assert!(source_placeholder(&source, false).is_err());
    }
}

#[test]
fn rejects_audio_whose_storage_object_may_still_be_replaced() {
    let mut source = message(42);
    source.message_type = MessageType::Audio;
    for status in [TranscodeStatus::None, TranscodeStatus::Pending] {
        source.transcode_status = status;
        assert!(matches!(
            source_placeholder(&source, false),
            Err(AppError::ForwardPlaceholderRequired(_))
        ));
    }
}

#[test]
fn allows_audio_with_a_final_transcode_outcome() {
    let mut source = message(42);
    source.message_type = MessageType::Audio;
    for status in [TranscodeStatus::Done, TranscodeStatus::Failed] {
        source.transcode_status = status;
        assert_eq!(source_placeholder(&source, false).unwrap(), None);
    }
}

#[test]
fn non_audio_sources_do_not_require_transcoding() {
    let mut source = message(42);
    for message_type in [
        MessageType::Text,
        MessageType::File,
        MessageType::Sticker,
        MessageType::Forwarded,
    ] {
        source.message_type = message_type;
        assert_eq!(source_placeholder(&source, false).unwrap(), None);
    }
}
