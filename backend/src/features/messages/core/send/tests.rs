use std::collections::HashSet;

use chrono::Utc;

use super::PreparedMessageSend;
use crate::{
    errors::AppError,
    features::media::{
        attachments::dto::AttachmentState, storage::test_media_store as media_store,
    },
    models::{GroupKind, Message, MessageType, TranscodeStatus},
};

#[test]
fn database_upload_selection_rejects_foreign_and_linked_attachments() {
    use diesel::{connection::SimpleConnection, Connection};

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = diesel::PgConnection::establish(&url).unwrap();
    conn.test_transaction::<(), AppError, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO groups(id, name) VALUES (-87400, 'attachment-selection');
             INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id, created_at)
             VALUES (-87401, -87400, 1, 'text', 'attachment-selection-one', NOW()),
                    (-87402, -87400, 1, 'text', 'attachment-selection-two', NOW());
             INSERT INTO attachments(id, uploader_uid, kind, external_reference, size, created_at, file_name)
             VALUES (-87410, 1, 'image/png', 'one', 1, NOW(), 'one'),
                    (-87411, 1, 'image/png', 'two', 1, NOW(), 'two'),
                    (-87412, 2, 'image/png', 'foreign', 1, NOW(), 'foreign');"
        )?;
        assert!(matches!(super::associate_uploads(conn, -87401, 1, &[-87412], &[]), Err(AppError::BadRequest(_))));
        let rows = super::associate_uploads(conn, -87401, 1, &[-87411, -87410], &[-87410])?;
        assert_eq!(rows.iter().map(|row| row.id).collect::<Vec<_>>(), [-87411, -87410]);
        assert_eq!(super::load_message_attachment_links(conn, -87401)?, [(-87411,false), (-87410,true)]);
        assert!(matches!(super::associate_uploads(conn, -87402, 1, &[-87410], &[]), Err(AppError::BadRequest(_))));
        super::insert_attachment_links(conn, -87402, &[-87411, -87410], &[])?;
        conn.batch_execute("DELETE FROM message_attachments WHERE message_id = -87401")?;
        super::insert_attachment_links(conn, -87401, &[-87410, -87411], &[])?;
        assert_eq!(super::load_message_attachment_links(conn, -87401)?, [(-87410,false), (-87411,false)]);
        assert_eq!(super::load_message_attachment_links(conn, -87402)?, [(-87411,false), (-87410,false)]);
        conn.batch_execute("UPDATE attachments SET deleted_at = NOW(), width = 320, height = 240 WHERE id = -87410")?;
        let rows = crate::features::media::attachments::snapshots::load_attachment_responses(
            conn, &media_store("https://media.example"), [-87410, -87411, -87410, -87999],
        )?;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[&-87410].state, AttachmentState::Unavailable);
        assert_eq!((rows[&-87410].width, rows[&-87410].height), (Some(320), Some(240)));
        assert!(!rows.contains_key(&-87999));
        Ok(())
    });
}

#[test]
fn attachment_snapshot_loader_propagates_database_errors() {
    use diesel::{connection::SimpleConnection, Connection};

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = diesel::PgConnection::establish(&url).unwrap();
    conn.batch_execute("CREATE TEMP TABLE attachments (id bigint PRIMARY KEY)")
        .unwrap();
    assert!(
        crate::features::media::attachments::snapshots::load_attachment_responses(
            &mut conn,
            &media_store("https://media.example"),
            [1],
        )
        .is_err()
    );
}

#[test]
fn idempotent_message_payload_accepts_identical_top_level_message() {
    let existing = test_message();
    let prepared = test_prepared_message();

    assert!(super::validate_idempotent_message_payload(
        &existing,
        &prepared,
        Some("hello"),
        &[(10, false), (11, false)]
    )
    .is_ok());
}

#[test]
fn idempotent_system_message_payload_compares_event_identity() {
    use crate::models::SystemMessageKind;
    let existing = Message {
        message_type: MessageType::System,
        system_kind: Some(SystemMessageKind::MemberJoined),
        ..test_message()
    };
    let mut prepared = PreparedMessageSend {
        message_type: MessageType::System,
        system_kind: existing.system_kind,
        ..test_prepared_message()
    };
    assert!(super::validate_idempotent_message_payload(
        &existing,
        &prepared,
        Some("hello"),
        &[(10, false), (11, false)]
    )
    .is_ok());
    prepared.system_kind = Some(SystemMessageKind::MemberLeft);
    assert!(super::validate_idempotent_message_payload(
        &existing,
        &prepared,
        Some("hello"),
        &[(10, false), (11, false)]
    )
    .is_err());
}

#[test]
fn idempotent_message_payload_ignores_enriched_metadata() {
    let mut existing = test_message();
    existing.metadata = Some(serde_json::json!({"linkPreviews": []}));
    let prepared = test_prepared_message();

    assert!(super::validate_idempotent_message_payload(
        &existing,
        &prepared,
        Some("hello"),
        &[(10, false), (11, false)]
    )
    .is_ok());
}

#[test]
fn idempotent_message_payload_rejects_different_text() {
    let existing = test_message();
    let prepared = PreparedMessageSend {
        message: Some("different".to_string()),
        ..test_prepared_message()
    };

    assert!(matches!(
        super::validate_idempotent_message_payload(
            &existing,
            &prepared,
            Some("different"),
            &[(10, false), (11, false)]
        ),
        Err(super::AppError::Conflict(_))
    ));
}

#[test]
fn idempotent_message_payload_rejects_different_thread_context() {
    let existing = Message {
        reply_root_id: Some(99),
        ..test_message()
    };
    let prepared = test_prepared_message();

    assert!(matches!(
        super::validate_idempotent_message_payload(
            &existing,
            &prepared,
            Some("hello"),
            &[(10, false), (11, false)]
        ),
        Err(super::AppError::Conflict(_))
    ));
}

#[test]
fn idempotent_message_payload_rejects_different_attachment_set() {
    let existing = test_message();
    let prepared = test_prepared_message();

    assert!(matches!(
        super::validate_idempotent_message_payload(
            &existing,
            &prepared,
            Some("hello"),
            &[(10, false), (12, false)]
        ),
        Err(super::AppError::Conflict(_))
    ));
}

#[test]
fn idempotent_message_payload_rejects_different_masks() {
    assert!(matches!(
        super::validate_idempotent_message_payload(
            &test_message(),
            &test_prepared_message(),
            Some("hello"),
            &[(10, true), (11, false)]
        ),
        Err(AppError::Conflict(_))
    ));
}

#[test]
fn idempotent_message_payload_rejects_different_attachment_order() {
    let existing = test_message();
    let prepared = test_prepared_message();

    assert!(matches!(
        super::validate_idempotent_message_payload(
            &existing,
            &prepared,
            Some("hello"),
            &[(11, false), (10, false)]
        ),
        Err(super::AppError::Conflict(_))
    ));
}

#[test]
fn idempotent_message_payload_accepts_audio_with_original_attachment_id() {
    let existing = Message {
        message_type: MessageType::Audio,
        message: Some(String::new()),
        has_attachments: true,
        transcode_status: TranscodeStatus::Done,
        ..test_message()
    };
    let prepared = PreparedMessageSend {
        message_type: MessageType::Audio,
        message: Some(String::new()),
        attachments: super::PreparedAttachments::Uploads {
            ids: vec![55],
            spoilered_ids: vec![],
        },
        publish_immediately: false,
        ..test_prepared_message()
    };

    assert!(super::validate_idempotent_message_payload(
        &existing,
        &prepared,
        Some(""),
        &[(55, false)]
    )
    .is_ok());
}

#[test]
fn outbox_conflict_scope_excludes_other_senders_and_private_records() {
    let mut existing = test_message();
    assert!(super::has_conflict_scope(&existing, 7, 42, None));
    assert!(!super::has_conflict_scope(&existing, 8, 42, None));
    assert!(!super::has_conflict_scope(&existing, 7, 43, None));
    assert!(!super::has_conflict_scope(&existing, 7, 42, Some(1)));
    existing.is_published = false;
    assert!(!super::has_conflict_scope(&existing, 7, 42, None));
    existing.is_published = true;
    existing.message_type = MessageType::System;
    assert!(!super::has_conflict_scope(&existing, 7, 42, None));
}

fn test_message() -> Message {
    Message {
        system_kind: None,
        forwarded_from_message_id: None,
        id: 1,
        message: Some("hello".to_string()),
        metadata: None,
        message_type: MessageType::Text,
        reply_to_id: Some(5),
        reply_root_id: None,
        client_generated_id: "client-1".to_string(),
        sender_uid: 7,
        chat_id: 42,
        created_at: Utc::now(),
        updated_at: None,
        deleted_at: None,
        has_attachments: true,
        has_thread: false,
        has_reactions: false,
        sticker_id: None,
        is_published: true,
        transcode_status: TranscodeStatus::None,
        forwarded_bundle_id: None,
    }
}

fn test_prepared_message() -> PreparedMessageSend {
    PreparedMessageSend {
        system_kind: None,
        forwarded_from_message_id: None,
        chat_id: 42,
        chat_kind: GroupKind::Group,
        forwarded_bundle_id: None,
        forwarded_preview: None,
        forward_origin: None,
        sender_uid: 7,
        message: Some("hello".to_string()),
        metadata: None,
        message_type: MessageType::Text,
        sticker_id: None,
        reply_to_id: Some(5),
        reply_root_id: None,
        client_generated_id: "client-1".to_string(),
        attachments: super::PreparedAttachments::Uploads {
            ids: vec![10, 11],
            spoilered_ids: vec![],
        },
        publish_immediately: true,
    }
}

#[tokio::test]
async fn database_all_mention_keeps_one_recipient_snapshot_on_retry_and_edit() {
    use super::super::{
        authorize_message_send, send_client_message, write_prepared_message, SendMessageOutcome,
        SendPreparedMessageDeps,
    };
    use crate::{
        features::{
            media::link_previews::LinkPreviewService,
            messages::{
                dto::{forward::ForwardTarget, UpdateMessageBody},
                operations::MessageEditor,
                single_forwarding::{capture_single_forward, SingleForwardDeps},
            },
        },
        schema::message_mentions as mm,
        services::{events::ServerWsMessage, ws_registry::ConnectionRegistry},
    };
    use diesel::{
        connection::{InstrumentationEvent, SimpleConnection},
        prelude::*,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let pool = crate::state::DbPool::builder()
        .max_size(1)
        .build(diesel::r2d2::ConnectionManager::new(url))
        .unwrap();
    let mut conn = pool.get().unwrap();
    conn.begin_test_transaction().unwrap();
    conn.batch_execute(
        "INSERT INTO groups (id, name) VALUES (-87490, 'all mention');
        INSERT INTO groups (id, name, kind, dm_uid1, dm_uid2) VALUES (-87492, '', 'dm', 9, 1900087490);
        INSERT INTO friendships (uid1, uid2, initiated_by) VALUES (9, 1900087490, 9);
        INSERT INTO group_membership (chat_id, uid, role) VALUES
            (-87490, 7, 'admin'), (-87490, 8, 'member'), (-87490, 9, 'member'),
            (-87492, 9, 'member'), (-87492, 1900087490, 'admin');
        INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at)
            VALUES (-87491, 'text', 'ordinary-reply-target', 8, -87490, NOW());",
    )
    .unwrap();
    let generator = Arc::new(crate::utils::ids::new_generator(0));
    let media = media_store("https://media.example");
    let metrics = Arc::new(crate::metrics::Metrics::new());
    let avatars = Arc::new(crate::features::identity::avatars::AvatarService::new(
        None,
        metrics.avatars.clone(),
    ));
    let registry = Arc::new(ConnectionRegistry::new(metrics.ws.clone()));
    let publisher = crate::features::messages::previews::PreviewPublisher::new(
        pool.clone(),
        media.clone(),
        avatars.clone(),
        registry.clone(),
    );
    let previews = LinkPreviewService::start(media.clone(), publisher, Default::default());
    let send_authorized = async |conn: &mut PgConnection, mut prepared: PreparedMessageSend| {
        let target = authorize_message_send(
            conn,
            prepared.chat_id,
            prepared.reply_root_id,
            prepared.sender_uid,
            &[],
        )
        .unwrap();
        prepared.chat_kind = target.kind;
        send_client_message(
            conn,
            SendPreparedMessageDeps {
                id_gen: &generator,
                media: &media,
                avatars: &avatars,
                metrics: &metrics,
            },
            &target,
            prepared,
        )
        .await
        .unwrap()
    };
    let send = PreparedMessageSend {
        chat_id: -87490,
        message: Some("@[all] @[uid:8] `@[all]` @[all]".into()),
        reply_to_id: Some(-87491),
        attachments: Default::default(),
        client_generated_id: "all-mention-send".into(),
        ..test_prepared_message()
    };
    let role_reads = Arc::new(AtomicUsize::new(0));
    let count = role_reads.clone();
    conn.set_instrumentation(move |event: InstrumentationEvent<'_>| {
        if matches!(event, InstrumentationEvent::StartQuery { query, .. }
            if query.to_string().contains(r#""group_membership"."role""#))
        {
            count.fetch_add(1, Ordering::Relaxed);
        }
    });
    let SendMessageOutcome::Created(sent) = send_authorized(&mut conn, send.clone()).await else {
        panic!("first send was a duplicate")
    };
    assert_eq!(role_reads.load(Ordering::Relaxed), 1);
    let recipients = HashSet::from([8, 9]);
    let job = sent.side_effects.push_job.unwrap();
    assert_eq!(job.mentioned_uids, recipients);
    assert!(job.body_preview.unwrap().ends_with("`@[all]` @Everyone"));
    assert_eq!(job.message_preview.all_mention_offsets.len(), 2);
    assert!(sent.response.metadata.as_ref().unwrap().mentions_everyone);
    assert_eq!(sent.side_effects.notifications.len(), 2);
    assert_eq!(sent.response.mentions.len(), 1);
    let message = sent.inserted_message;
    conn.batch_execute(
        "INSERT INTO group_membership (chat_id, uid) VALUES (-87490, 10);
        UPDATE group_membership SET role = 'member' WHERE chat_id = -87490 AND uid = 7",
    )
    .unwrap();
    let SendMessageOutcome::Duplicate(retry) = send_authorized(&mut conn, send.clone()).await
    else {
        panic!("retry created a second message")
    };
    assert!(retry.metadata.as_ref().unwrap().mentions_everyone);
    let rows = |conn: &mut PgConnection| {
        mm::table
            .filter(mm::message_id.eq(message.id))
            .select(mm::mentioned_uid)
            .order(mm::mentioned_uid.asc())
            .load::<i32>(conn)
            .unwrap()
    };
    let edit = async |conn: &mut PgConnection, message: &Message, text: &str| {
        let actor = crate::features::authorization::Actor::for_test(message.sender_uid);
        let member =
            crate::features::authorization::ChatMember::authorize(conn, &actor, message.chat_id)
                .unwrap();
        MessageEditor {
            media: &media,
            avatars: &avatars,
            ws_registry: &registry,
            message_search: &None,
            link_previews: &previews,
            restricted_user_group_ids: &[],
        }
        .edit(
            &member,
            message.id,
            UpdateMessageBody {
                message: text.to_owned(),
                spoilered_attachment_ids: None,
                attachment_ids: vec![],
                metadata: None,
            },
            conn,
        )
        .await
        .unwrap()
    };
    let retained = edit(&mut conn, &message, "still @[all]").await;
    assert!(retained.metadata.unwrap().mentions_everyone);
    assert_eq!(rows(&mut conn), vec![8, 9]);
    let unread = crate::features::inbox::unread::UnreadService::new();
    for (uid, expected) in [
        (7, vec![]),
        (8, vec![message.id]),
        (9, vec![message.id]),
        (10, vec![]),
    ] {
        assert_eq!(
            unread
                .list_chat_unread_mentions(&mut conn, uid, send.chat_id, None, None, 10)
                .unwrap(),
            expected
        );
    }
    assert!(unread
        .list_chat_unread_mentions(&mut conn, 8, send.chat_id, Some(message.id), None, 10)
        .unwrap()
        .is_empty());
    let forward = async |conn: &mut PgConnection, uid| {
        let original = crate::schema::messages::table
            .find(message.id)
            .first(conn)
            .unwrap();
        capture_single_forward(
            conn,
            SingleForwardDeps {
                media: &media,
                avatars: &avatars,
            },
            uid,
            &ForwardTarget {
                chat_id: send.chat_id,
                thread_id: None,
                client_generated_id: uuid::Uuid::new_v4().to_string(),
            },
            GroupKind::Group,
            &original,
            false,
        )
        .await
        .unwrap()
    };
    let forwarded = forward(&mut conn, 8).await;
    let SendMessageOutcome::Created(copy) =
        write_prepared_message(&mut conn, &generator, &media, &avatars, forwarded, None)
            .await
            .unwrap()
    else {
        panic!("first forward was a duplicate")
    };
    assert!(copy.side_effects.notifications.is_empty());
    assert!(copy.response.metadata.as_ref().unwrap().mentions_everyone);
    assert!(copy
        .side_effects
        .push_job
        .unwrap()
        .mentioned_uids
        .is_empty());
    let listeners = [9, 10].map(|uid| registry.register(uid, "edit-test".into()).1);
    edit(
        &mut conn,
        &message,
        "@[all] @[uid:7] @[uid:9] @[uid:10] @[uid:11]",
    )
    .await;
    assert_eq!(rows(&mut conn), vec![8, 9, 10]);
    let notifications = listeners.map(|mut events| {
        std::iter::from_fn(|| events.try_recv().ok())
            .filter(|event| matches!(event.as_ref(), ServerWsMessage::Notification(_)))
            .count()
    });
    assert_eq!(notifications, [0, 1]);
    edit(&mut conn, &message, "still @[all]").await;
    assert_eq!(rows(&mut conn), vec![8, 9]);
    let removed = edit(&mut conn, &message, "only @[uid:8]").await;
    assert!(!removed.metadata.is_some_and(|m| m.mentions_everyone));
    assert_eq!(rows(&mut conn), vec![8]);
    let plain = edit(&mut conn, &message, "@[all]").await;
    assert!(!plain.metadata.is_some_and(|m| m.mentions_everyone));
    assert_eq!(plain.message.as_deref(), Some("@[all]"));
    let remaining = mm::table
        .filter(mm::message_id.eq(message.id))
        .select((mm::mentioned_uid, mm::kind))
        .load::<(i32, crate::models::MentionKind)>(&mut conn)
        .unwrap();
    assert_eq!(remaining, vec![(8, crate::models::MentionKind::Reply)]);
    conn.batch_execute(
        "UPDATE group_membership SET role = 'admin' WHERE chat_id = -87490 AND uid = 7",
    )
    .unwrap();
    let forwarded = forward(&mut conn, 7).await;
    let SendMessageOutcome::Created(copy) = send_authorized(&mut conn, forwarded).await else {
        panic!("expected a new forward")
    };
    assert_eq!(copy.response.message.as_deref(), Some("@[all]"));
    assert!(!copy.response.metadata.is_some_and(|m| m.mentions_everyone));
    assert!(copy
        .side_effects
        .push_job
        .unwrap()
        .mentioned_uids
        .is_empty());
    for (uid, chat_id, root) in [
        (8, send.chat_id, None),
        (1_900_087_490, -87492, None),
        (7, send.chat_id, Some(message.id)),
    ] {
        let literal = PreparedMessageSend {
            sender_uid: uid,
            chat_id,
            reply_root_id: root,
            reply_to_id: None,
            message: Some("@[all] @[uid:9]".into()),
            client_generated_id: uuid::Uuid::new_v4().to_string(),
            ..send.clone()
        };
        let SendMessageOutcome::Created(saved) = send_authorized(&mut conn, literal).await else {
            panic!("expected a new ordinary message")
        };
        assert_eq!(saved.response.message.as_deref(), Some("@[all] @[uid:9]"));
        assert!(!saved.response.metadata.is_some_and(|m| m.mentions_everyone));
        let job = saved.side_effects.push_job.unwrap();
        assert_eq!(job.mentioned_uids, HashSet::from([9]));
        assert!(job.body_preview.unwrap().starts_with("@[all] "));
        assert!(job.message_preview.all_mention_offsets.is_empty());
        let edited = edit(
            &mut conn,
            &saved.inserted_message,
            "updated @[all] @[uid:9]",
        )
        .await;
        assert!(!edited.metadata.is_some_and(|m| m.mentions_everyone));
    }

    let personal = edit(&mut conn, &message, "only @[uid:8] `@[all]`").await;
    assert!(!personal.metadata.is_some_and(|m| m.mentions_everyone));
    assert_eq!(rows(&mut conn), vec![8]);
    let mut listeners = [7, 8, 9, 10].map(|uid| registry.register(uid, "new-broadcast".into()).1);
    let mut count_notifications = || {
        listeners.each_mut().map(|events| {
            std::iter::from_fn(|| events.try_recv().ok())
                .filter(|event| matches!(event.as_ref(), ServerWsMessage::Notification(_)))
                .count()
        })
    };
    let added = edit(&mut conn, &message, "@[all] @[all] @[uid:8]").await;
    assert!(added.metadata.unwrap().mentions_everyone);
    assert_eq!(rows(&mut conn), vec![8, 9, 10]);
    assert_eq!(count_notifications(), [0, 0, 1, 1]);

    conn.batch_execute("INSERT INTO group_membership (chat_id, uid) VALUES (-87490, 12)")
        .unwrap();
    edit(&mut conn, &message, "still @[all]").await;
    assert_eq!(rows(&mut conn), vec![8, 9, 10]);
    assert_eq!(count_notifications(), [0; 4]);
    edit(&mut conn, &message, "@[all] @[uid:12]").await;
    assert_eq!(rows(&mut conn), vec![8, 9, 10, 12]);
    let removed = edit(&mut conn, &message, "only @[uid:8] @[uid:12]").await;
    assert!(!removed.metadata.is_some_and(|m| m.mentions_everyone));
    assert_eq!(rows(&mut conn), vec![8, 12]);
    assert_eq!(count_notifications(), [0; 4]);
}

#[tokio::test]
async fn database_message_text_limit_preserves_history_but_requires_shorter_edits_and_forwards() {
    use crate::{
        constants::MAX_MESSAGE_TEXT_BYTES,
        features::{
            authorization::{Actor, ChatMember},
            media::link_previews::LinkPreviewService,
            messages::{
                dto::UpdateMessageBody, operations::MessageEditor, previews::PreviewPublisher,
            },
        },
        schema::messages,
        services::ws_registry::ConnectionRegistry,
    };
    use diesel::{connection::SimpleConnection, prelude::*};
    use std::sync::Arc;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let pool = crate::state::DbPool::builder()
        .max_size(1)
        .build(diesel::r2d2::ConnectionManager::new(url))
        .unwrap();
    let mut conn = pool.get().unwrap();
    conn.begin_test_transaction().unwrap();
    conn.batch_execute(
        "INSERT INTO groups (id, name) VALUES (-87500, 'historical text');
         INSERT INTO group_membership (chat_id, uid, role) VALUES (-87500, 7, 'admin');
         INSERT INTO messages(id, message_type, client_generated_id, sender_uid, chat_id, created_at, message)
         VALUES (-87501, 'text', 'historical-text', 7, -87500, now(), repeat('x', 65538));
         UPDATE messages SET has_reactions = true WHERE id = -87501;"
    ).unwrap();
    let media = media_store("https://media.example");
    let metrics = crate::metrics::Metrics::new();
    let avatars = Arc::new(crate::features::identity::avatars::AvatarService::new(
        None,
        metrics.avatars,
    ));
    let registry = Arc::new(ConnectionRegistry::new(metrics.ws));
    let publisher = PreviewPublisher::new(
        pool.clone(),
        media.clone(),
        avatars.clone(),
        registry.clone(),
    );
    let previews = LinkPreviewService::start(media.clone(), publisher, Default::default());
    let editor = MessageEditor {
        media: &media,
        avatars: &avatars,
        ws_registry: &registry,
        link_previews: &previews,
        restricted_user_group_ids: &[],
        message_search: &None,
    };
    let actor = Actor::for_test(7);
    let member = ChatMember::authorize(&mut conn, &actor, -87500).unwrap();
    let edit = |size| UpdateMessageBody {
        message: "x".repeat(size),
        spoilered_attachment_ids: None,
        attachment_ids: vec![],
        metadata: None,
    };
    assert!(matches!(
        editor
            .edit(&member, -87501, edit(MAX_MESSAGE_TEXT_BYTES + 1), &mut conn)
            .await,
        Err(AppError::MessageTooLarge)
    ));
    let original = messages::table
        .find(-87501_i64)
        .select(messages::message)
        .first::<Option<String>>(&mut conn)
        .unwrap()
        .unwrap();
    assert_eq!(original.len(), MAX_MESSAGE_TEXT_BYTES + 2);
    let copy = PreparedMessageSend {
        chat_id: -87500,
        forwarded_from_message_id: Some(-87501),
        message: Some(original),
        attachments: Default::default(),
        reply_to_id: None,
        ..test_prepared_message()
    };
    assert!(matches!(
        super::write_prepared_message(
            &mut conn,
            &crate::utils::ids::new_generator(0),
            &media,
            &avatars,
            copy,
            None
        )
        .await,
        Err(AppError::MessageTooLarge)
    ));
    let response = editor
        .edit(&member, -87501, edit(MAX_MESSAGE_TEXT_BYTES), &mut conn)
        .await
        .unwrap();
    assert_eq!(response.message.unwrap().len(), MAX_MESSAGE_TEXT_BYTES);
}

#[tokio::test]
async fn system_messages_never_replace_the_ordinary_preview_even_after_recalls() {
    use crate::{
        features::{
            identity::avatars::AvatarService, messages::message_deletion::delete_selection,
        },
        models::SystemMessageKind,
        schema::groups,
    };
    use diesel::{connection::SimpleConnection, prelude::*};
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.begin_test_transaction().unwrap();
    conn.batch_execute(
        "INSERT INTO groups(id, name) VALUES (-87505, 'system preview');
        INSERT INTO group_membership(chat_id, uid) VALUES (-87505, 7);",
    )
    .unwrap();
    let id_gen = crate::utils::ids::new_generator(0);
    let media = media_store("https://media.example");
    let avatars = AvatarService::new(None, crate::metrics::Metrics::new().avatars);
    let append =
        async |conn: &mut PgConnection, key: &str, system_kind: Option<SystemMessageKind>| {
            let prepared = PreparedMessageSend {
                chat_id: -87505,
                message_type: if system_kind.is_some() {
                    MessageType::System
                } else {
                    MessageType::Text
                },
                system_kind,
                reply_to_id: None,
                client_generated_id: key.into(),
                attachments: Default::default(),
                ..test_prepared_message()
            };
            let super::SendMessageOutcome::Created(result) =
                super::write_prepared_message(conn, &id_gen, &media, &avatars, prepared, None)
                    .await
                    .unwrap()
            else {
                panic!("expected a new message")
            };
            result.inserted_message
        };
    let first = append(&mut conn, "order-first", None).await;
    let last = append(&mut conn, "order-last", None).await;
    let summary = |conn: &mut PgConnection| {
        groups::table
            .find(-87505_i64)
            .select((groups::last_message_id, groups::last_message_at))
            .first::<(Option<i64>, Option<chrono::DateTime<Utc>>)>(conn)
            .unwrap()
    };
    append(
        &mut conn,
        "order-membership",
        Some(SystemMessageKind::MemberLeft),
    )
    .await;
    assert_eq!(summary(&mut conn), (Some(last.id), Some(last.created_at)));
    append(
        &mut conn,
        "order-pin",
        Some(SystemMessageKind::MessagePinned),
    )
    .await;
    assert_eq!(summary(&mut conn), (Some(last.id), Some(last.created_at)));
    delete_selection(&mut conn, -87505, 7, false, &[last.id]).unwrap();
    assert_eq!(summary(&mut conn), (Some(first.id), Some(first.created_at)));
    delete_selection(&mut conn, -87505, 7, false, &[first.id]).unwrap();
    assert_eq!(summary(&mut conn), (None, None));
}
