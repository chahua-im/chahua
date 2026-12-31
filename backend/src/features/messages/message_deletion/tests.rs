use super::*;
use crate::schema::{attachments, groups};

#[test]
fn system_messages_are_never_deletable() {
    assert!(matches!(
        validate_deletable_message_type(&MessageType::System),
        Err(AppError::BadRequest("Cannot delete system message"))
    ));
    for kind in [
        MessageType::Text,
        MessageType::Audio,
        MessageType::File,
        MessageType::Sticker,
        MessageType::Invite,
        MessageType::Forwarded,
        MessageType::Placeholder,
    ] {
        assert!(validate_deletable_message_type(&kind).is_ok());
    }
}

#[test]
fn database_system_message_selection_is_rejected_before_any_writes() {
    use diesel::connection::SimpleConnection;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<(), AppError, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO groups(id, name) VALUES (87300, 'system-recall');
             INSERT INTO messages(id, chat_id, sender_uid, message_type, system_kind,
                                  client_generated_id, created_at, reply_root_id, is_published)
             VALUES (87301, 87300, 1, 'text', NULL, 'system-recall-text', NOW(), NULL, true),
                    (87302, 87300, 1, 'system', 'member_joined', 'system-recall-member', NOW(), NULL, true),
                    (87303, 87300, 1, 'system', 'unknown', 'system-recall-unknown', NOW(), NULL, true),
                    (87304, 87300, 1, 'system', 'thread_message_pinned', 'system-recall-thread', NOW(), 87301, true);
             UPDATE groups SET last_message_id = 87304 WHERE id = 87300;
             INSERT INTO group_membership(chat_id, uid, last_read_message_id) VALUES (87300, 1, 87304);
             INSERT INTO message_mentions(message_id, mentioned_uid, chat_id) VALUES (87301, 2, 87300);
             INSERT INTO attachments(id, kind, external_reference, size, created_at)
             VALUES (87310, 'text/plain', 'system-recall-attachment', 1, NOW());
             INSERT INTO message_attachments(message_id, attachment_id, position)
             VALUES (87301, 87310, 0);",
        )?;
        for system_id in [87302, 87303, 87304] {
            for (uid, is_admin) in [(1, false), (2, true)] {
                for ids in [vec![system_id], vec![87301, system_id]] {
                    assert!(matches!(
                        delete_selection(conn, 87300, uid, is_admin, &ids),
                        Err(AppError::BadRequest("Cannot delete system message"))
                    ));
                }
            }
        }
        // The shared helper must also reject callers that skip entry-point validation.
        let targets = messages::table
            .filter(messages::chat_id.eq(87300))
            .order(messages::id.asc())
            .for_update()
            .select(DeletionTarget::as_select())
            .load(conn)?;
        assert!(matches!(
            soft_delete_batch(conn, 87300, &targets),
            Err(AppError::BadRequest("Cannot delete system message"))
        ));
        assert_eq!(messages::table.filter(messages::chat_id.eq(87300))
            .filter(messages::deleted_at.is_not_null()).count().get_result::<i64>(conn)?, 0);
        assert_eq!(groups::table.find(87300_i64).select(groups::last_message_id)
            .first::<Option<i64>>(conn)?, Some(87304));
        assert_eq!(group_membership::table.find((87300_i64, 1)).select(group_membership::last_read_message_id)
            .first::<Option<i64>>(conn)?, Some(87304));
        assert_eq!(message_mentions::table.filter(message_mentions::chat_id.eq(87300))
            .count().get_result::<i64>(conn)?, 1);
        assert!(crate::schema::attachments::table.find(87310_i64).select(crate::schema::attachments::deleted_at)
            .first::<Option<chrono::DateTime<Utc>>>(conn)?.is_none());
        Ok(())
    });
}

#[test]
fn selection_is_bounded_and_deduplicated() {
    assert!(validate_message_ids(vec![]).is_err());
    assert!(validate_message_ids(vec![1; 101]).is_err());
    assert!(validate_message_ids((1..=100).collect()).is_ok());
    assert_eq!(validate_message_ids(vec![3, 1, 3]).unwrap(), vec![1, 3]);
}

#[test]
fn mixed_recall_waits_for_chat_membership_before_locking_thread_cursor() {
    use crate::{
        features::inbox::dto::conversations::AdvanceReadRequest,
        features::inbox::unread::advance::advance_read,
        schema::thread_user_states,
        services::{
            sync_test_support::{backend_pid, wait_for_blocked_writer, SyncFixture},
            ws_registry::{ConnectionRegistry, WsMetrics},
        },
    };
    use diesel::connection::SimpleConnection;
    use std::sync::Arc;

    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut reader = fixture.connect();
    reader
        .batch_execute(
            "BEGIN;
         INSERT INTO groups(id,name) VALUES (10,'chat');
         INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,
                              reply_root_id,has_thread) VALUES
           (100,10,2,'text','root',now(),NULL,true),
           (101,10,2,'text','main',now(),NULL,false),
           (102,10,2,'text','recalled-reply',now(),100,false),
           (103,10,2,'text','surviving-reply',now(),100,false);
         INSERT INTO group_membership(chat_id,uid,last_read_message_id) VALUES (10,1,101);
         INSERT INTO thread_user_states(chat_id,thread_root_id,uid,last_read_message_id)
         VALUES (10,100,1,102);
         COMMIT;",
        )
        .unwrap();

    let mut deleter = fixture.connect();
    let pid = backend_pid(&mut deleter);
    let mut deletion = None;
    let progress = reader.transaction::<_, AppError, _>(|reader| {
        reader.batch_execute(
            "SELECT 1 FROM group_membership WHERE chat_id=10 AND uid=1 FOR NO KEY UPDATE;",
        )?;
        deletion = Some(std::thread::spawn(move || {
            delete_selection(&mut deleter, 10, 2, false, &[101, 102]).map(|_| ())
        }));
        wait_for_blocked_writer(reader, pid);
        let registry = Arc::new(ConnectionRegistry::new(Arc::new(WsMetrics::new(
            &prometheus::Registry::new(),
        ))));
        advance_read(
            1,
            AdvanceReadRequest {
                chat_id: 10,
                thread_id: Some(100),
                message_id: 103,
            },
            reader,
            &registry,
        )
    });
    deletion.unwrap().join().unwrap().unwrap();

    assert_eq!(progress.unwrap().last_read_message_id, Some(103));
    assert_eq!(
        thread_user_states::table
            .find((10_i64, 100_i64, 1))
            .select(thread_user_states::last_read_message_id)
            .first::<Option<i64>>(&mut reader)
            .unwrap(),
        Some(103)
    );
    assert_eq!(
        group_membership::table
            .find((10_i64, 1))
            .select(group_membership::last_read_message_id)
            .first::<Option<i64>>(&mut reader)
            .unwrap(),
        Some(100)
    );
}

#[test]
fn database_selection_is_atomic_and_reconciles_metadata() {
    use crate::schema::{thread_meta, thread_user_states};
    use diesel::connection::SimpleConnection;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<(), AppError, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO groups(id, name) VALUES (87100, 'bulk-recall'), (87200, 'other-chat');
             INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                                  client_generated_id, created_at, reply_root_id, has_thread, is_published)
             VALUES (87101, 87100, 1, 'text', 'previous', 'bulk-previous', NOW(), NULL, false, true),
                    (87102, 87100, 1, 'text', 'root', 'bulk-root', NOW(), NULL, true, true),
                    (87103, 87100, 1, 'text', 'reply', 'bulk-reply', NOW(), 87102, false, true),
                    (87104, 87100, 2, 'text', 'other reply', 'bulk-other-reply', NOW(), 87102, false, true),
                    (87105, 87100, 1, 'text', 'latest', 'bulk-latest', NOW(), NULL, false, true),
                    (87106, 87100, 1, 'audio', NULL, 'bulk-pending', NOW(), NULL, false, false),
                    (87201, 87200, 1, 'text', 'other chat', 'bulk-other-chat', NOW(), NULL, false, true);
             UPDATE groups SET last_message_id = 87105, last_message_at = NOW() WHERE id = 87100;
             INSERT INTO group_membership(chat_id, uid, last_read_message_id)
             VALUES (87100, 1, 87105), (87100, 2, 87102);
             INSERT INTO thread_user_states(chat_id, thread_root_id, uid, last_read_message_id)
             VALUES (87100, 87102, 1, 87104);
             INSERT INTO thread_meta(chat_id, thread_root_id, reply_count, last_reply_at)
             VALUES (87100, 87102, 2, NOW());
             INSERT INTO message_mentions(message_id, mentioned_uid, chat_id)
             VALUES (87105, 2, 87100);
             INSERT INTO attachments(id, kind, external_reference, size, created_at)
             VALUES (87110, 'text/plain', 'bulk-test', 1, NOW());
             INSERT INTO message_attachments(message_id, attachment_id, position)
             VALUES (87105, 87110, 0);",
        )?;

        assert!(matches!(delete_selection(conn, 87100, 1, false, &[87103, 87104]), Err(AppError::Forbidden(_))));
        assert!(matches!(delete_selection(conn, 87100, 1, true, &[87103, 87201]), Err(AppError::NotFound(_))));
        assert!(matches!(delete_selection(conn, 87100, 1, true, &[87103, 99999]), Err(AppError::NotFound(_))));
        assert!(matches!(delete_selection(conn, 87100, 1, true, &[87103, 87106]), Err(AppError::BadRequest(_))));
        assert_eq!(messages::table.filter(messages::chat_id.eq(87100))
            .filter(messages::deleted_at.is_not_null()).count().get_result::<i64>(conn)?, 0);

        // A late reconciliation error must roll back both helpers' writes.
        conn.batch_execute(
            "CREATE FUNCTION pg_temp.reject_recall_summary() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN RAISE EXCEPTION 'injected recall reconciliation failure'; END $$;
             CREATE TRIGGER reject_recall_summary BEFORE UPDATE ON groups
             FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_recall_summary();",
        )?;
        assert!(matches!(delete_selection(conn, 87100, 1, false, &[87103, 87105]), Err(AppError::DbQuery(_))));
        conn.batch_execute("DROP TRIGGER reject_recall_summary ON groups")?;
        assert_eq!(messages::table.filter(messages::chat_id.eq(87100))
            .filter(messages::deleted_at.is_not_null()).count().get_result::<i64>(conn)?, 0);
        assert_eq!(thread_meta::table.find((87100_i64, 87102_i64))
            .select(thread_meta::reply_count).first::<i64>(conn)?, 2);
        assert_eq!(message_mentions::table.filter(message_mentions::chat_id.eq(87100))
            .count().get_result::<i64>(conn)?, 1);
        assert!(attachments::table.find(87110_i64).select(attachments::deleted_at)
            .first::<Option<chrono::DateTime<Utc>>>(conn)?.is_none());
        assert_eq!(message_attachments::table
            .filter(message_attachments::message_id.eq(87105_i64))
            .count().get_result::<i64>(conn)?, 1);

        // An ordinary sender can delete their own messages in a batch.
        delete_selection(conn, 87100, 1, false, &[87103, 87105])?;
        assert_eq!(thread_meta::table.find((87100_i64, 87102_i64))
            .select(thread_meta::reply_count).first::<i64>(conn)?, 1);
        // A deleted root remains visible while another reply survives.
        let root_deletion = delete_selection(conn, 87100, 1, false, &[87102])?;
        assert!(root_deletion.roots[0].has_thread);
        // Admin deletion includes another sender and an already deleted reply.
        // Removing the last reply must also shift readers off the old root.
        let ids = [87103, 87104, 87105];
        let result = delete_selection(conn, 87100, 1, true, &ids)?;
        assert_eq!(result.impact.message_ids, ids);
        assert_eq!(result.impact.thread_root_ids, BTreeSet::from([87102]));
        assert_eq!(result.member_uids.len(), 2);
        assert!(!result.roots[0].has_thread);
        assert!(result.roots[0].deleted_at.is_some());
        assert_eq!(groups::table.find(87100_i64).select(groups::last_message_id)
            .first::<Option<i64>>(conn)?, Some(87101));
        assert_eq!(group_membership::table.filter(group_membership::chat_id.eq(87100))
            .select(group_membership::last_read_message_id).load::<Option<i64>>(conn)?, vec![Some(87101); 2]);
        assert_eq!(thread_user_states::table.find((87100_i64, 87102_i64, 1))
            .select(thread_user_states::last_read_message_id).first::<Option<i64>>(conn)?, None);
        assert_eq!(thread_meta::table.filter(thread_meta::chat_id.eq(87100))
            .count().get_result::<i64>(conn)?, 0);
        assert_eq!(message_mentions::table.filter(message_mentions::chat_id.eq(87100))
            .count().get_result::<i64>(conn)?, 0);
        assert!(attachments::table.find(87110_i64).select(attachments::deleted_at)
            .first::<Option<chrono::DateTime<Utc>>>(conn)?.is_none());
        assert_eq!(message_attachments::table
            .filter(message_attachments::message_id.eq(87105_i64))
            .count().get_result::<i64>(conn)?, 0);
        let retried = delete_selection(conn, 87100, 1, true, &ids)?;
        assert_eq!(retried.impact.message_ids, result.impact.message_ids);
        Ok(())
    });
}

#[test]
fn recall_waits_for_the_root_without_blocking_the_senders_quote() {
    use crate::services::sync_test_support::{backend_pid, wait_for_blocked_writer, SyncFixture};
    use diesel::connection::SimpleConnection;

    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut sender = fixture.connect();
    // LIKE in SyncFixture does not copy the FK that takes the quote's KEY SHARE.
    sender.batch_execute("ALTER TABLE messages ADD FOREIGN KEY (reply_to_id) REFERENCES messages(id);
        INSERT INTO groups(id,name) VALUES (10,'quotes');
        INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,reply_root_id,has_thread)
        VALUES (100,10,1,'text','root',now(),NULL,true),
               (101,10,2,'text','quote',now(),100,false),
               (102,10,2,'text','main',now(),NULL,false);").unwrap();
    sender
        .batch_execute("BEGIN; SELECT id FROM messages WHERE id=100 FOR NO KEY UPDATE;")
        .unwrap();
    let mut other = fixture.connect();
    let pid = backend_pid(&mut other);
    let recall = std::thread::spawn(move || {
        delete_selection(&mut other, 10, 2, false, &[101, 102]).map(|_| ())
    });
    wait_for_blocked_writer(&mut sender, pid);
    sender.batch_execute("INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,reply_root_id,reply_to_id)
        VALUES (103,10,1,'text','response',now(),100,101);
        COMMIT;").unwrap();
    recall.join().unwrap().unwrap();
    assert_eq!(
        messages::table
            .find(103_i64)
            .select(messages::reply_to_id)
            .first::<Option<i64>>(&mut sender)
            .unwrap(),
        Some(101)
    );
}

#[test]
fn cleanup_publishes_final_count_without_revoking_activity() {
    use crate::{
        schema::{message_sync_change as change, message_sync_head as head, thread_meta as t},
        services::sync_test_support::SyncFixture,
    };
    use diesel::connection::SimpleConnection;
    let Some(fixture) = SyncFixture::new() else {
        return;
    };
    let mut conn = fixture.connect();
    conn.batch_execute("INSERT INTO groups(id,name) VALUES (10,'cleanup');
        INSERT INTO messages(id,chat_id,sender_uid,message_type,client_generated_id,created_at,reply_root_id,has_thread)
        VALUES (100,10,1,'text','root',now()-interval '1 week',NULL,true),
               (101,10,1,'text','old',now()-interval '3 days',100,false),
               (102,10,2,'text','new',now(),100,false);
        INSERT INTO thread_meta(chat_id,thread_root_id,reply_count,last_reply_at,active_window)
        VALUES (10,100,2,now(),tstzrange(now(),now()+interval '5 minutes'));").unwrap();
    let state = |c: &mut PgConnection| {
        t::table
            .find((10_i64, 100_i64))
            .select((t::reply_count, diesel::dsl::upper(t::active_window)))
            .first::<(i64, Option<chrono::DateTime<Utc>>)>(c)
            .unwrap()
    };
    let impact = conn
        .transaction::<_, AppError, _>(|conn| {
            let target = messages::table
                .find(102_i64)
                .for_update()
                .select(DeletionTarget::as_select())
                .first(conn)?;
            soft_delete_batch(conn, 10, &[target])
        })
        .unwrap();
    let before = head::table
        .find(10_i64)
        .select(head::head)
        .first::<i64>(&mut conn)
        .unwrap();
    let (count, end) = state(&mut conn);
    assert_eq!(count, 2);
    conn.transaction(|conn| reconcile_member_cleanup(conn, 10, &impact))
        .unwrap();
    assert_eq!(state(&mut conn), (1, end));
    let touched = change::table
        .filter(change::chat_id.eq(10))
        .filter(change::seq.gt(before))
        .select((change::message_id, change::created))
        .load::<(i64, bool)>(&mut conn)
        .unwrap();
    assert_eq!(touched, [(100, false)]);
}
