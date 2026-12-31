#[test]
fn thread_reply_count_excludes_system_events() {
    use super::*;
    use diesel::connection::SimpleConnection;
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<(), diesel::result::Error, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO groups(id, name) VALUES (9876790000, 'thread-count');
             INSERT INTO group_membership(chat_id, uid) VALUES (9876790000, 1);
             INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                                  reply_root_id, has_thread, is_published, deleted_at, system_kind, created_at)
             VALUES (9876790001, 9876790000, 1, 'text', 'count-root', NULL, true, true, NULL, NULL, NOW()),
                    (9876790002, 9876790000, 1, 'text', 'count-reply', 9876790001, false, true, NULL, NULL, NOW()),
                    (9876790003, 9876790000, 1, 'system', 'count-pin', 9876790001, false, true, NULL, 'thread_message_pinned', NOW()+interval '1 hour'),
                    (9876790004, 9876790000, 1, 'text', 'count-deleted', 9876790001, false, true, NOW(), NULL, NOW()),
                    (9876790005, 9876790000, 1, 'audio', 'count-pending', 9876790001, false, false, NULL, NULL, NOW());
             INSERT INTO thread_meta(chat_id, thread_root_id, reply_count)
             VALUES (9876790000, 9876790001, 2);
             INSERT INTO thread_user_states(chat_id, thread_root_id, uid, subscribed)
             VALUES (9876790000, 9876790001, 1, true);",
        )?;
        let count = |conn: &mut PgConnection| thread_meta::table
            .find((9876790000_i64, 9876790001_i64))
            .select(thread_meta::reply_count).first::<i64>(conn);
        conn.batch_execute(include_str!("../../../../migrations/2026-11-13-171829-0000_exclude_system_thread_replies/up.sql"))?;
        assert_eq!(count(conn)?, 1);
        conn.batch_execute(include_str!("../../../../migrations/2026-11-13-171829-0000_exclude_system_thread_replies/down.sql"))?;
        assert_eq!(count(conn)?, 2);
        recalculate_thread_meta(conn, 9876790000, 9876790001)?;
        assert_eq!(count(conn)?, 1);
        let reply = messages::table.find(9876790002_i64).select(messages::created_at).first::<DateTime<Utc>>(conn)?;
        assert_eq!(thread_meta::table.find((9876790000_i64,9876790001_i64))
            .select(thread_meta::last_reply_at).first::<Option<DateTime<Utc>>>(conn)?,Some(reply));
        assert_eq!(browse::latest_replies(conn,9876790000,&[9876790001])?[0].id,9876790002);
        let listed = |conn: &mut PgConnection| get_user_threads(conn, 1, 1, None, false, Some(9876790001));
        assert_eq!(listed(conn)?[0].thread_root_id, 9876790001);
        assert_eq!(get_thread_unread_count(conn, 9876790001, 1, None)?, 1);
        assert_eq!(get_thread_unread_count(conn, 9876790001, 1, Some(9876790002))?, 0);
        conn.batch_execute("UPDATE thread_user_states SET last_read_message_id = 9876790002 WHERE thread_root_id = 9876790001")?;
        assert_eq!(get_unread_summary_counts(conn, 1)?.unread_thread_count, 0);
        conn.batch_execute("UPDATE messages SET deleted_at = NOW() WHERE id = 9876790002")?;
        recalculate_thread_meta(conn, 9876790000, 9876790001)?;
        assert!(count(conn).optional()?.is_none());
        assert!(listed(conn)?.is_empty());
        assert!(!messages::table.find(9876790001_i64).select(messages::has_thread).first::<bool>(conn)?);
        assert_eq!(load_thread_updates(conn, 9876790000, &[9876790001])?[0].reply_count, 0);
        // System history is retained even though it no longer defines an existing thread.
        assert!(messages::table.find(9876790003_i64).select(messages::deleted_at).first::<Option<DateTime<Utc>>>(conn)?.is_none());
        Ok(())
    });
}

#[test]
fn thread_browse_keysets_filter_and_deduplicate_authors() {
    use super::*;
    use crate::features::messages::dto::threads::ThreadOrder;
    use diesel::connection::SimpleConnection;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    let result = conn.transaction::<(), diesel::result::Error, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO groups(id, name) VALUES (9876730000, 'thread-browse'), (9876740000, 'other');
             INSERT INTO group_membership(chat_id, uid) VALUES (9876730000, 1);
             INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                                  created_at, has_thread, is_published, deleted_at)
             SELECT 9876730000 + n, 9876730000, 1, 'text', 'browse-root-' || n,
                    NOW(), n <> 5, n <> 4, CASE WHEN n = 3 THEN NOW() END
             FROM generate_series(1, 5) n;
             INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                                  created_at, has_thread)
             VALUES (9876740001, 9876740000, 200, 'text', 'browse-other-root', NOW(), TRUE);
             INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                                  created_at, reply_root_id)
             SELECT 9876731000 + n, 9876730000, n, 'text', 'browse-reply-' || n,
                    NOW(), 9876730001 FROM generate_series(1, 105) n;
             INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                                  created_at, reply_root_id, deleted_at, is_published)
             VALUES (9876732000, 9876730000, 50, 'text', 'browse-duplicate', NOW(), 9876730001, NULL, TRUE),
                    (9876732001, 9876730000, 106, 'text', 'browse-deleted', NOW(), 9876730001, NOW(), TRUE),
                    (9876732002, 9876730000, 107, 'text', 'browse-unpublished', NOW(), 9876730001, NULL, FALSE);
             INSERT INTO thread_user_states(chat_id, thread_root_id, uid, subscribed)
             VALUES (9876730000, 9876730001, 108, TRUE);"
        )?;
        let actor = crate::features::authorization::Actor::for_test(1);
        let member = crate::features::authorization::ChatMember::authorize(conn, &actor, 9876730000).unwrap();
        let ids = |rows: Vec<Message>| rows.into_iter().map(|m| m.id).collect::<Vec<_>>();
        let page = |conn: &mut PgConnection, order, cursor: Option<String>| {
            let (items, next) = browse::page(conn, &member, order, cursor.as_deref(), 2).unwrap();
            (ids(items), next)
        };
        let (roots, next) = page(conn, ThreadOrder::Newest, None);
        assert_eq!(roots, [9876730003, 9876730002]);
        assert_eq!(next.as_deref(), Some("9876730002"));
        assert_eq!(page(conn, ThreadOrder::Newest, next), (vec![9876730001], None));
        let (roots, next) = page(conn, ThreadOrder::Oldest, None);
        assert_eq!(roots, [9876730001, 9876730002]);
        assert_eq!(page(conn, ThreadOrder::Oldest, next), (vec![9876730003], None));

        conn.batch_execute("INSERT INTO thread_meta(chat_id,thread_root_id,last_reply_at,reply_count)
            VALUES (9876730000,9876730001,now(),106),
                   (9876730000,9876730002,now()-interval '1 hour',1),
                   (9876730000,9876730003,now()-interval '1 hour',1),
                   (9876740000,9876740001,now(),200);")?;
        for order in [ThreadOrder::Recent, ThreadOrder::MostReplies] {
            let (roots, next) = page(conn,order,None);
            assert_eq!(roots,[9876730001,9876730003]);
            assert_eq!(page(conn,order,next),(vec![9876730002],None));
        }
        let (_, boundary) = page(conn,ThreadOrder::Recent,None);
        assert!(browse::page(conn, &member, ThreadOrder::MostReplies, boundary.as_deref(),2).is_err());
        conn.batch_execute("UPDATE thread_meta SET last_reply_at = now() + interval '1 hour'
            WHERE thread_root_id=9876730003;")?;
        assert_eq!(page(conn,ThreadOrder::Recent,boundary),(vec![9876730002],None));
        assert_eq!(page(conn,ThreadOrder::Recent,None).0,[9876730003,9876730001]);
        assert_eq!(page(conn,ThreadOrder::MostReplies,None).0,[9876730001,9876730003]);
        assert_eq!(ids(browse::latest_replies(conn, member.chat_id(), &[9876730001,9876730002])?),[9876732000]);
        assert_eq!(
            get_thread_participant_uids(conn, 9876730001, None, 100)?,
            (1..=100).collect::<Vec<_>>()
        );
        assert_eq!(
            get_thread_participant_uids(conn, 9876730001, Some(100), 100)?,
            vec![101, 102, 103, 104, 105]
        );
        assert!(get_thread_participant_uids(conn, 9876730001, Some(105), 100)?.is_empty());
        // Deleted roots retain their author, matching the existing inbox contract.
        assert_eq!(get_thread_participant_uids(conn, 9876730003, None, 100)?, vec![1]);
        Err(diesel::result::Error::RollbackTransaction)
    });
    assert!(matches!(
        result,
        Err(diesel::result::Error::RollbackTransaction)
    ));
}

#[tokio::test]
async fn database_thread_previews_preserve_forward_authors() {
    use super::*;
    use crate::config::MediaConfig;
    use crate::features::identity::avatars::AvatarMetrics;
    use diesel::connection::SimpleConnection;
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.batch_execute(
        "BEGIN;
         INSERT INTO groups(id, name) VALUES (76200, 'forward-thread-test'), (76300, 'source');
         INSERT INTO discuz.common_member(uid, username, loginname)
         VALUES (16676200, 'forwarder', 'forwarder'), (16676201, 'root author', 'root-author'),
                (16676202, 'reply author', 'reply-author');
         INSERT INTO group_membership(chat_id, uid) VALUES (76200, 16676200);
         INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                              client_generated_id, created_at)
         VALUES (76301, 76300, 16676201, 'text', 'root', 'thread-origin-root', NOW()),
                (76302, 76300, 16676202, 'text', 'reply', 'thread-origin-reply', NOW());
         INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                              client_generated_id, created_at, forwarded_from_message_id,
                              reply_root_id, has_thread)
         VALUES (76201, 76200, 16676200, 'text', 'root', 'thread-copy-root', NOW(), 76301, NULL, true),
                (76202, 76200, 16676200, 'text', 'reply', 'thread-copy-reply', NOW(), 76302, 76201, false);
         INSERT INTO thread_user_states(chat_id, thread_root_id, uid, subscribed)
         VALUES (76200, 76201, 16676200, true);",
    ).unwrap();
    let media = MediaStore::new(
        aws_sdk_s3::Client::from_conf(
            aws_sdk_s3::Config::builder()
                .behavior_version_latest()
                .build(),
        ),
        Arc::new(MediaConfig {
            bucket: "test".into(),
            attachment_prefix: "attachments".into(),
            base_url: None,
            endpoint_url: None,
            upload_proxy_path: None,
            max_attachment_file_size_bytes: 1,
        }),
    );
    let avatars = AvatarService::new(
        None,
        Arc::new(AvatarMetrics::new(&prometheus::Registry::new())),
    );
    let load = |conn: &mut PgConnection| {
        let roots = messages::table
            .filter(messages::id.eq(76201))
            .select(Message::as_select())
            .load(conn)
            .unwrap();
        let rows = get_user_threads(conn, 16676200, 20, None, false, None).unwrap();
        enrich_thread_list(conn, rows, false, roots, 16676200, &media, &avatars)
            .unwrap()
            .threads
            .remove(0)
    };
    let thread = load(&mut conn);
    assert!(thread.peer.is_none());
    let serialized = serde_json::to_value(&thread).unwrap();
    assert!(serialized.get("participants").is_none());
    assert!(serialized["peer"].is_null());
    assert_eq!(
        thread.thread_root_message.forwarded_from_name.as_deref(),
        Some("root author")
    );
    assert_eq!(
        thread.last_reply.unwrap().forwarded_from_name.as_deref(),
        Some("reply author")
    );

    // The DM peer is the other chat member even if they never authored a thread message.
    conn.batch_execute(
        "UPDATE groups SET kind = 'dm', dm_uid1 = 16676200, dm_uid2 = 16676201 WHERE id = 76200;",
    )
    .unwrap();
    let thread = load(&mut conn);
    let peer = thread.peer.unwrap();
    assert_eq!(peer.uid, 16676201);
    assert_eq!(peer.username.as_deref(), Some("root author"));
    conn.batch_execute(
        "UPDATE groups SET kind = 'group', dm_uid1 = NULL, dm_uid2 = NULL WHERE id = 76200;",
    )
    .unwrap();

    // Attribution survives source deletion, and never changes the copy's sender.
    conn.batch_execute("UPDATE messages SET deleted_at = NOW() WHERE chat_id = 76300;")
        .unwrap();
    let thread = load(&mut conn);
    assert_eq!(thread.thread_root_message.sender.uid, 16676200);
    assert_eq!(
        thread.thread_root_message.forwarded_from_name.as_deref(),
        Some("root author")
    );
    assert_eq!(
        thread.last_reply.unwrap().forwarded_from_name.as_deref(),
        Some("reply author")
    );

    // Redact a deleted root; an ordinary latest reply has no attribution.
    conn.batch_execute(
        "UPDATE messages SET deleted_at = NOW() WHERE id = 76201;
         INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                              client_generated_id, created_at, reply_root_id)
         VALUES (76203, 76200, 16676200, 'text', 'ordinary reply', 'thread-ordinary-reply', NOW(), 76201);",
    ).unwrap();
    let thread = load(&mut conn);
    assert!(thread.thread_root_message.is_deleted);
    assert!(thread.thread_root_message.forwarded_from_name.is_none());
    let reply = thread.last_reply.unwrap();
    assert_eq!(reply.id, 76203);
    assert!(reply.forwarded_from_name.is_none());
    conn.batch_execute(
        "INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                              client_generated_id, created_at, reply_root_id, has_thread)
         VALUES (76204, 76200, 16676200, 'text', 'archived root', 'thread-archived-root', NOW(), NULL, TRUE),
                (76205, 76200, 16676200, 'text', 'archived reply', 'thread-archived-reply', NOW(), 76204, FALSE);
         INSERT INTO thread_user_states(chat_id, thread_root_id, uid, subscribed, archived)
         VALUES (76200, 76204, 16676200, TRUE, TRUE);",
    ).unwrap();
    let roots = messages::table
        .filter(messages::id.eq_any([76201_i64, 76204]))
        .select(Message::as_select())
        .load::<Message>(&mut conn)
        .unwrap();
    for reverse in [false, true] {
        let mut rows = load_thread_rows_by_roots(&mut conn, 16676200, &[76201, 76204]).unwrap();
        assert_eq!(rows.len(), 2);
        rows.sort_by_key(|row| row.archived);
        if reverse {
            rows.reverse();
        }
        let items = enrich_thread_list(
            &mut conn,
            rows,
            false,
            roots.clone(),
            16676200,
            &media,
            &avatars,
        )
        .unwrap()
        .threads;
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|item| item.unread_count > 0));
    }
    conn.batch_execute("DELETE FROM group_membership WHERE chat_id = 76200 AND uid = 16676200;")
        .unwrap();
    for archived in [false, true] {
        assert!(
            get_user_threads(&mut conn, 16676200, 20, None, archived, None)
                .unwrap()
                .is_empty()
        );
    }
    assert!(
        !diesel::select(diesel::dsl::exists(member_states(76200, 76201)))
            .get_result::<bool>(&mut conn)
            .unwrap()
    );
    let counts = get_unread_summary_counts(&mut conn, 16676200).unwrap();
    assert_eq!(
        (
            counts.unread_thread_count,
            counts.archived_unread_thread_count
        ),
        (0, 0)
    );
    assert!(
        load_thread_rows_by_roots(&mut conn, 16676200, &[76201, 76204])
            .unwrap()
            .is_empty()
    );
    assert!(load_thread_rows_by_roots(&mut conn, 987676200, &[])
        .unwrap()
        .is_empty());
    conn.batch_execute("ROLLBACK").unwrap();
}
