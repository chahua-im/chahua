use super::*;
use crate::{
    features::{
        authorization::ChatMember,
        identity::authentication::Principal,
        inbox::dto::conversations::{ConversationRef, ReadChange},
        messages::dto::{CreateMessageBody, ForwardMessageBody},
    },
    schema::{group_membership, list_sync_account, thread_user_states},
    services::{events::ServerWsMessage, ws_registry::ConnectionCapabilities},
};
use diesel::connection::SimpleConnection;

fn reply(text: &str) -> CreateMessageBody {
    CreateMessageBody {
        message: Some(text.into()),
        message_type: MessageType::Text,
        sticker_id: None,
        client_generated_id: Uuid::new_v4().to_string(),
        reply_to_id: None,
        spoilered_attachment_ids: None,
        attachment_ids: Vec::new(),
        metadata: None,
    }
}

fn seed(conn: &mut PgConnection) {
    conn.batch_execute("INSERT INTO groups(id,name) VALUES (-91400,'forward source'),(-91500,'forward target');
        INSERT INTO group_membership(chat_id,uid) VALUES (-91400,1),(-91500,1);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,is_published,reply_to_id)
        VALUES (-91403,-91400,2,'text','reply before','panel-reply',NOW(),true,NULL),
            (-91402,-91400,2,'text','before','panel-source',NOW(),true,-91403),
            (-91401,-91400,2,'text','second','panel-second',NOW(),true,NULL),
            (-91501,-91500,2,'text','thread root','panel-thread',NOW(),true,NULL);
        INSERT INTO attachments(id,uploader_uid,file_name,kind,external_reference,size,created_at)
        VALUES (-91410,2,'photo.png','image/png','forward-test-photo',20,NOW());
        INSERT INTO message_attachments(message_id,attachment_id,position) VALUES (-91402,-91410,0);
        UPDATE messages SET has_attachments=true, reply_root_id=-91403 WHERE id=-91402;").unwrap();
}

fn request(ids: &[i64], operation: &str) -> MessagesSendForwardParams {
    MessagesSendForwardParams {
        target: ForwardTarget {
            chat_id: -91500,
            thread_id: Some(-91501),
            client_generated_id: operation.into(),
        },
        source_chat_id: -91400,
        message_ids: ids.to_vec(),
        confirmed_placeholders: Default::default(),
    }
}

#[tokio::test]
async fn database_forward_comments_stop_at_an_intervening_unread_reply() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    seed(&mut conn);
    conn.batch_execute("INSERT INTO group_membership(chat_id,uid) VALUES (-91500,2)")
        .unwrap();

    let (connection, mut events) = services.ws_registry.register_with_capabilities(
        1,
        "forward-read-observer".into(),
        ConnectionCapabilities {
            message_sync: false,
            unread_sync: true,
        },
    );
    let cursor_and_receipt = |conn: &mut PgConnection| {
        thread_user_states::table
            .find((-91500, -91501, 1))
            .select((
                thread_user_states::last_read_message_id,
                thread_user_states::last_read_receipt_message_id,
            ))
            .first::<(Option<i64>, Option<i64>)>(conn)
            .unwrap()
    };
    let personal_head = |conn: &mut PgConnection| {
        list_sync_account::table
            .find(1)
            .select(list_sync_account::head)
            .first::<i64>(conn)
            .unwrap()
    };
    let operation = Uuid::new_v4().to_string();
    let forward = || request(&[-91402], &operation);
    let sent = services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), forward(), &services.metrics)
        .await
        .unwrap();
    assert_eq!(
        cursor_and_receipt(&mut conn),
        (Some(sent.message_id), Some(sent.message_id))
    );
    let mut saw_message = false;
    let mut read_events = 0;
    while let Ok(event) = events.try_recv() {
        match event.as_ref() {
            ServerWsMessage::Message(message) if message.id == sent.message_id => {
                saw_message = true;
            }
            ServerWsMessage::ConversationReadStateChanged(payload) => {
                let ReadChange::Advanced {
                    conversation,
                    progress,
                } = &payload.change
                else {
                    panic!("expected sender read advancement");
                };
                assert!(saw_message, "publish the message before its read progress");
                assert_eq!(
                    *conversation,
                    ConversationRef {
                        chat_id: -91500,
                        thread_id: Some(-91501),
                    }
                );
                assert_eq!(progress.last_read_message_id, Some(sent.message_id));
                assert!(progress.caught_up);
                assert_eq!(progress.personal_revision, personal_head(&mut conn));
                read_events += 1;
            }
            _ => {}
        }
    }
    assert_eq!(read_events, 1);

    let comment = services
        .messages
        .send_in_thread(
            &Actor::for_test(1),
            -91500,
            -91501,
            reply("Caught-up comment"),
            false,
            &mut conn,
            &services.metrics,
        )
        .await
        .unwrap();
    let last_read = (Some(comment.id), Some(comment.id));
    assert_eq!(cursor_and_receipt(&mut conn), last_read);
    let head_before_unread = personal_head(&mut conn);
    while events.try_recv().is_ok() {}

    services
        .messages
        .send_in_thread(
            &Actor::for_test(2),
            -91500,
            -91501,
            reply("Intervening unread reply"),
            true,
            &mut conn,
            &services.metrics,
        )
        .await
        .unwrap();
    services
        .messages
        .send_in_thread(
            &Actor::for_test(1),
            -91500,
            -91501,
            reply("Separate comment"),
            false,
            &mut conn,
            &services.metrics,
        )
        .await
        .unwrap();
    let bundle = request(&[-91402, -91401], &Uuid::new_v4().to_string());
    services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), bundle, &services.metrics)
        .await
        .unwrap();
    let replayed = services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), forward(), &services.metrics)
        .await
        .unwrap();
    assert_eq!(replayed.message_id, sent.message_id);
    assert!(replayed.message.is_none());
    assert_eq!(cursor_and_receipt(&mut conn), last_read);
    assert_eq!(personal_head(&mut conn), head_before_unread);
    while let Ok(event) = events.try_recv() {
        assert!(!matches!(
            event.as_ref(),
            ServerWsMessage::ConversationReadStateChanged(_)
        ));
    }
    services
        .ws_registry
        .remove_connection(1, connection.conn_id);
}

#[tokio::test]
async fn database_legacy_forward_preserves_main_unread_but_an_ordinary_sticker_advances() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    seed(&mut conn);
    conn.batch_execute(
        "UPDATE group_membership SET last_read_message_id=-91501,
             last_read_receipt_message_id=-91501 WHERE chat_id=-91500 AND uid=1;
         INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at,is_published)
             VALUES (91502,-91500,2,'text','Unseen message','forward-main-unseen',NOW(),true);
         INSERT INTO media(id,content_type,storage_key,size,created_at,file_name,purpose)
             VALUES (-91503,'image/webp','stickers/forward-read-test.webp',10,NOW(),'sticker.webp','sticker');
         INSERT INTO stickers(id,media_id,emoji,created_at) VALUES (-91504,-91503,'😀',NOW())",
    )
    .unwrap();

    let cursor_and_receipt = |conn: &mut PgConnection| {
        group_membership::table
            .find((-91500, 1))
            .select((
                group_membership::last_read_message_id,
                group_membership::last_read_receipt_message_id,
            ))
            .first::<(Option<i64>, Option<i64>)>(conn)
            .unwrap()
    };
    services
        .messages
        .forward_one(
            &Actor::for_test(1),
            -91500,
            -91402,
            ForwardMessageBody {
                source_chat_id: -91400,
                client_generated_id: Uuid::new_v4().to_string(),
                thread_id: None,
                allow_placeholders: false,
            },
            &mut conn,
            &services.metrics,
        )
        .await
        .unwrap();
    assert_eq!(cursor_and_receipt(&mut conn), (Some(-91501), Some(-91501)));

    let sticker = services
        .messages
        .send(
            Principal::User(Actor::for_test(1)),
            -91500,
            CreateMessageBody {
                message: None,
                message_type: MessageType::Sticker,
                sticker_id: Some(-91504),
                ..reply("")
            },
            true,
            &mut conn,
            &services.metrics,
        )
        .await
        .unwrap();
    assert_eq!(
        cursor_and_receipt(&mut conn),
        (Some(sticker.id), Some(sticker.id))
    );
}

#[tokio::test]
async fn database_send_captures_current_content_and_replays_after_recall() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    seed(&mut conn);
    let actor = Actor::for_test(1);
    let member = ChatMember::authorize(&mut conn, &actor, -91400).unwrap();
    let sources = load_topic_sources(&mut conn, &member, -91403).unwrap();
    let ids: Vec<_> = sources.iter().map(|m| m.id).collect();
    assert_eq!(ids, [-91403, -91402]);
    assert_eq!(sources[1].message.as_deref(), Some("before"));
    conn.batch_execute(
        "UPDATE messages SET message='after' WHERE id=-91402;
        UPDATE messages SET reply_to_id=-91401 WHERE id=-91403;
        UPDATE messages SET message='external at send' WHERE id=-91401;
        INSERT INTO group_membership(chat_id,uid) VALUES (-91500,3)",
    )
    .unwrap();

    let single = request(&[-91402], &Uuid::new_v4().to_string());
    let message = services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), single, &services.metrics)
        .await
        .unwrap()
        .message
        .unwrap();
    assert_eq!(message.message.as_deref(), Some("after"));
    assert_eq!(message.attachments.len(), 1);
    assert_eq!(message.reply_root_id, Some(-91501));

    let operation = Uuid::new_v4().to_string();
    let merged = || request(&ids, &operation);
    let sent = services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), merged(), &services.metrics)
        .await
        .unwrap();
    let preview = sent.message.unwrap().forwarded_preview.unwrap();
    assert_eq!(preview.messages[1].message.as_deref(), Some("after"));

    conn.batch_execute(
        "UPDATE messages SET deleted_at=NOW(),message=NULL WHERE id IN (-91401,-91402)",
    )
    .unwrap();
    let records = services
        .messages
        .list_forwarded_messages(&Actor::for_test(3), -91500, sent.message_id, &mut conn)
        .unwrap();
    use crate::features::messages::dto::ForwardedReplyResponse;
    assert!(
        matches!(&records.messages[0].reply, Some(ForwardedReplyResponse::External { preview: Some(quote) }) if quote.message.as_deref() == Some("external at send"))
    );
    assert!(matches!(
        &records.messages[1].reply,
        Some(ForwardedReplyResponse::Internal {
            original_message_id: -91403,
            ..
        })
    ));
    let fresh = request(&ids, &Uuid::new_v4().to_string());
    assert!(matches!(
        services
            .messages
            .send_forward(&mut conn, &Actor::for_test(1), fresh, &services.metrics)
            .await,
        Err(AppError::Gone(_))
    ));
    diesel::update(messages::table.find(sent.message_id))
        .set(messages::created_at.eq(chrono::Utc::now() - chrono::Duration::days(1)))
        .execute(&mut conn)
        .unwrap();
    assert!(matches!(
        services
            .messages
            .send_forward(&mut conn, &Actor::for_test(2), merged(), &services.metrics)
            .await,
        Err(AppError::Conflict(_))
    ));
    let replay = services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), merged(), &services.metrics)
        .await
        .unwrap();
    assert_eq!(replay.message_id, sent.message_id);
    assert!(replay.message.is_none());
    let target_count = messages::table.filter(messages::chat_id.eq(-91500)).count();
    assert_eq!(target_count.get_result::<i64>(&mut conn).unwrap(), 3); // root + two forwards
}

#[tokio::test]
async fn database_single_forward_keeps_invitation_quotes_as_static_placeholders() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    seed(&mut conn);
    conn.batch_execute(
        "UPDATE messages SET message_type='invite',message='fixture-code' WHERE id=-91403;",
    )
    .unwrap();

    let params = request(&[-91402], &Uuid::new_v4().to_string());
    let sent = services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), params, &services.metrics)
        .await
        .unwrap();
    let placeholder = ForwardPlaceholder::GroupInvite.as_str();
    let assert_placeholder = |message: crate::features::messages::dto::MessageResponse| {
        let quote = message.forwarded_from.unwrap().original_reply_to.unwrap();
        assert_eq!(quote.message_type, MessageType::Placeholder);
        assert_eq!(quote.message.as_deref(), Some(placeholder));
        assert!(!quote.is_deleted);
    };
    assert_placeholder(sent.message.unwrap());
    let mut stored = messages::table
        .find(sent.message_id)
        .select(Message::as_select())
        .first::<Message>(&mut conn)
        .unwrap();
    let quote = stored
        .metadata
        .as_mut()
        .unwrap()
        .pointer_mut("/forward/origin/originalReplyTo")
        .unwrap();
    assert_eq!(quote["message"], placeholder);
    assert_eq!(
        quote["messageType"],
        serde_json::json!(MessageType::Placeholder)
    );

    // Previously stored invitation previews still resolve to placeholders after recall.
    quote["messageType"] = serde_json::json!(MessageType::Invite);
    quote["message"] = serde_json::json!("fixture-code");
    conn.batch_execute("UPDATE messages SET deleted_at=NOW(),message=NULL WHERE id=-91403;")
        .unwrap();
    let mut hydrated = crate::features::messages::core::attach_metadata(
        &mut conn,
        vec![stored],
        &services.messages.media,
        &services.messages.avatars,
        1,
    )
    .await
    .unwrap();
    assert_placeholder(hydrated.pop().unwrap());
}

#[tokio::test]
async fn database_send_rechecks_source_membership_after_topic_selection() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    seed(&mut conn);
    let actor = Actor::for_test(1);
    let member = ChatMember::authorize(&mut conn, &actor, -91400).unwrap();
    let sources = load_topic_sources(&mut conn, &member, -91403).unwrap();
    let selected = || request(&[sources[0].id], &Uuid::new_v4().to_string());
    let same_chat = || {
        let mut params = selected();
        params.target.chat_id = params.source_chat_id;
        params.target.thread_id = Some(sources[0].id);
        params
    };
    let posted = services
        .messages
        .send_forward(
            &mut conn,
            &Actor::for_test(1),
            same_chat(),
            &services.metrics,
        )
        .await
        .unwrap();
    assert_eq!(posted.message.unwrap().reply_root_id, Some(sources[0].id));
    conn.batch_execute("DELETE FROM group_membership WHERE chat_id=-91400 AND uid=1")
        .unwrap();
    assert!(matches!(
        ChatMember::authorize(&mut conn, &Actor::for_test(1), -91400),
        Err(AppError::Forbidden(_))
    ));
    for params in [selected(), same_chat()] {
        assert!(matches!(
            services
                .messages
                .send_forward(&mut conn, &Actor::for_test(1), params, &services.metrics)
                .await,
            Err(AppError::Gone("Forward source chat unavailable"))
        ));
    }
}

#[tokio::test]
async fn database_placeholder_consent_uses_the_audio_state_at_send() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    seed(&mut conn);
    conn.batch_execute(
        "INSERT INTO forwarded_bundles (id,created_by_uid,item_count,payload,preview,child_bundle_ids,created_at)
         VALUES (-91610,1,2,'[]','[]',ARRAY[-91611]::bigint[],NOW());
        UPDATE messages SET message_type='forwarded',forwarded_bundle_id=-91610 WHERE id=-91403;
        UPDATE messages SET message_type='audio',transcode_status='pending' WHERE id=-91402;
        UPDATE messages SET message_type='invite',message='private-code' WHERE id=-91401;",
    )
    .unwrap();
    let operation = Uuid::new_v4().to_string();
    let ids = [-91403, -91402, -91401];
    let mut partial = request(&ids, &operation);
    partial
        .confirmed_placeholders
        .insert(-91403, ForwardPlaceholder::NestedForward);
    let Err(AppError::ForwardPlaceholderRequired(consent)) = services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), partial, &services.metrics)
        .await
    else {
        panic!("confirming the nested card must not authorize replacing the audio");
    };
    assert_eq!(
        consent.by_message,
        [
            (-91403, ForwardPlaceholder::NestedForward),
            (-91402, ForwardPlaceholder::PendingAudio),
        ]
        .into()
    );
    let mut confirmed = request(&ids, &operation);
    confirmed.confirmed_placeholders = consent.by_message;
    conn.batch_execute("UPDATE messages SET transcode_status='done' WHERE id=-91402;")
        .unwrap();
    let posted = services
        .messages
        .send_forward(&mut conn, &Actor::for_test(1), confirmed, &services.metrics)
        .await
        .unwrap()
        .message
        .unwrap();
    let preview = posted.forwarded_preview.unwrap();
    assert_eq!(
        preview.messages[0].message.as_deref(),
        Some("nestedForward")
    );
    assert_eq!(preview.messages[1].message_type, MessageType::Audio);
    assert_eq!(preview.messages[2].message.as_deref(), Some("groupInvite"));
    let bundle = crate::features::messages::core::load_forwarded_bundle(
        &mut conn,
        posted.forwarded_bundle_id.unwrap(),
    )
    .unwrap();
    assert!(!bundle.payload.to_string().contains("private-code"));
}

#[tokio::test]
async fn database_failed_insert_rolls_back_bundle_and_allows_retry() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let mut conn = services.db.get().unwrap();
    seed(&mut conn);
    let operation = Uuid::new_v4().to_string();
    let ids = [-91402, -91401];
    let bundle_count = |conn: &mut PgConnection| {
        forwarded_bundles::table
            .count()
            .get_result::<i64>(conn)
            .unwrap()
    };
    let before = bundle_count(&mut conn);
    conn.batch_execute("CREATE FUNCTION pg_temp.reject_forward() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'reject forward'; END $$;
        CREATE TRIGGER reject_forward BEFORE INSERT ON pg_temp.messages FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_forward();").unwrap();
    assert!(services
        .messages
        .send_forward(
            &mut conn,
            &Actor::for_test(1),
            request(&ids, &operation),
            &services.metrics
        )
        .await
        .is_err());
    assert_eq!(bundle_count(&mut conn), before);
    assert!(find_sent_forward(&mut conn, &operation).unwrap().is_none());
    conn.batch_execute("DROP TRIGGER reject_forward ON pg_temp.messages;")
        .unwrap();
    let retry = services
        .messages
        .send_forward(
            &mut conn,
            &Actor::for_test(1),
            request(&ids, &operation),
            &services.metrics,
        )
        .await
        .unwrap();
    assert!(retry.message.is_some());
    assert_eq!(bundle_count(&mut conn), before + 1);
}
