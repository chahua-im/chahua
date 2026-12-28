use super::*;
use crate::{
    features::{
        identity::avatars::AvatarMetrics, media::storage::test_media_store,
        messages::dto::threads::ListThreadsQuery,
    },
    services::{
        sync_test_support::{after_read, SyncFixture},
        ws_registry::WsMetrics,
    },
};
use diesel::connection::SimpleConnection;

fn setup() -> Option<(SyncFixture, PgConnection)> {
    let fixture = SyncFixture::new()?;
    let mut conn = fixture.connect();
    conn.batch_execute(
        "INSERT INTO groups(id, name) VALUES (10, 'topics');
         INSERT INTO group_membership(chat_id, uid) VALUES (10, 1), (10, 2);
         INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                              created_at, reply_root_id, has_thread)
         VALUES (100, 10, 2, 'text', 'root', now(), NULL, true),
                (101, 10, 2, 'text', 'before', now(), 100, false);
         INSERT INTO thread_meta(chat_id,thread_root_id,reply_count,last_reply_at)
         VALUES (10,100,1,now());
         INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed)
         VALUES (10,100,1,true);",
    )
    .unwrap();
    Some((fixture, conn))
}

fn remove_then_reply(conn: &mut PgConnection) {
    conn.batch_execute(
        "BEGIN;
         DELETE FROM group_membership WHERE chat_id=10 AND uid=1;
         UPDATE thread_user_states SET subscribed=false WHERE chat_id=10 AND uid=1;
         COMMIT;
         BEGIN;
         INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                              created_at, reply_root_id)
         VALUES (102, 10, 2, 'text', 'after', now(), 100);
         UPDATE thread_meta SET reply_count=2, last_reply_at=now() WHERE thread_root_id=100;
         COMMIT;",
    )
    .unwrap();
}

#[tokio::test]
async fn list_does_not_mix_authorized_roots_with_replies_after_removal() {
    let Some((fixture, mut conn)) = setup() else {
        return;
    };
    let media = test_media_store("https://media.test");
    let avatars = AvatarService::new(
        None,
        Arc::new(AvatarMetrics::new(&prometheus::Registry::new())),
    );
    let load = |conn: &mut PgConnection| {
        operations::get_threads(
            1,
            ListThreadsQuery {
                root_id: Some(100),
                archived: None,
                before: None,
                limit: Some(1),
            },
            conn,
            &media,
            &avatars,
        )
        .unwrap()
        .threads
    };
    let job = after_read(
        &mut conn,
        fixture.connect(),
        "thread_user_states",
        remove_then_reply,
    );
    let threads = load(&mut conn);
    job.join().unwrap();
    assert_eq!(threads.len(), 1);
    assert_eq!(threads[0].unread_count, 1);
    assert_eq!(threads[0].last_reply.as_ref().unwrap().id, 101);
    assert!(load(&mut conn).is_empty());
}

#[test]
fn updates_use_the_activity_visible_when_recipients_were_selected() {
    for direct in [false, true] {
        let Some((fixture, mut conn)) = setup() else {
            return;
        };
        let registry =
            ConnectionRegistry::new(Arc::new(WsMetrics::new(&prometheus::Registry::new())));
        let (_, mut rx) = registry.register(1, "viewer".into());
        while rx.try_recv().is_ok() {}
        let publish = |conn: &mut PgConnection| {
            if direct {
                broadcast_new_subscription(conn, &registry, 1, 10, 100).unwrap();
            } else {
                broadcast_thread_update_to_subscribers(conn, &registry, 10, 100).unwrap();
            }
        };
        let job = after_read(
            &mut conn,
            fixture.connect(),
            "thread_user_states",
            remove_then_reply,
        );
        publish(&mut conn);
        job.join().unwrap();
        if direct {
            assert!(matches!(
                &*rx.try_recv().unwrap(),
                ServerWsMessage::ThreadMembershipChanged(_)
            ));
        }
        let event = rx.try_recv().unwrap();
        let ServerWsMessage::ThreadUpdate(update) = &*event else {
            panic!("expected thread activity")
        };
        assert_eq!(update.reply_count, 1);
        // An old subscription alone must never authorize a later notification.
        conn.batch_execute("UPDATE thread_user_states SET subscribed=true WHERE uid=1")
            .unwrap();
        publish(&mut conn);
        assert!(rx.try_recv().is_err());
    }
}

#[test]
fn single_thread_notifications_read_once_and_keep_zero_counts() {
    use diesel::connection::InstrumentationEvent;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let Some((_fixture, mut conn)) = setup() else {
        return;
    };
    conn.batch_execute(
        "DELETE FROM thread_meta WHERE thread_root_id=100;
         INSERT INTO thread_user_states(chat_id,thread_root_id,uid,subscribed,archived,muted)
         VALUES (10,100,2,true,true,true);",
    )
    .unwrap();
    let created_at = messages::table
        .find(100_i64)
        .select(messages::created_at)
        .first::<DateTime<Utc>>(&mut conn)
        .unwrap();
    let registry = ConnectionRegistry::new(Arc::new(WsMetrics::new(&prometheus::Registry::new())));
    let (_, mut first) = registry.register(1, "first".into());
    let (_, mut second) = registry.register(2, "second".into());
    while first.try_recv().is_ok() {}
    while second.try_recv().is_ok() {}

    let queries = Arc::new(AtomicUsize::new(0));
    let count = queries.clone();
    conn.set_instrumentation(move |event: InstrumentationEvent<'_>| {
        if matches!(event, InstrumentationEvent::StartQuery { .. }) {
            count.fetch_add(1, Ordering::Relaxed);
        }
    });
    broadcast_thread_update_to_subscribers(&mut conn, &registry, 10, 100).unwrap();
    assert_eq!(queries.swap(0, Ordering::Relaxed), 1);
    for rx in [&mut first, &mut second] {
        let event = rx.try_recv().unwrap();
        let ServerWsMessage::ThreadUpdate(update) = &*event else {
            panic!("expected thread activity")
        };
        assert_eq!((update.reply_count, update.last_reply_at), (0, created_at));
        assert!(rx.try_recv().is_err());
    }

    broadcast_new_subscription(&mut conn, &registry, 2, 10, 100).unwrap();
    assert_eq!(queries.swap(0, Ordering::Relaxed), 1);
    let event = second.try_recv().unwrap();
    let ServerWsMessage::ThreadMembershipChanged(change) = &*event else {
        panic!("expected subscription status")
    };
    let status = change.status.as_ref().unwrap();
    assert!(status.subscribed && status.archived && status.muted);
    assert!(matches!(
        &*second.try_recv().unwrap(),
        ServerWsMessage::ThreadUpdate(update)
            if update.reply_count == 0 && update.last_reply_at == created_at
    ));
    assert!(first.try_recv().is_err());

    conn.batch_execute("UPDATE thread_user_states SET subscribed=false")
        .unwrap();
    queries.store(0, Ordering::Relaxed);
    broadcast_thread_update_to_subscribers(&mut conn, &registry, 10, 100).unwrap();
    assert_eq!(queries.swap(0, Ordering::Relaxed), 1);
    broadcast_new_subscription(&mut conn, &registry, 2, 10, 100).unwrap();
    assert_eq!(queries.load(Ordering::Relaxed), 1);
    assert!(first.try_recv().is_err());
    assert!(second.try_recv().is_err());
}

#[test]
fn deletion_updates_recheck_members_and_include_unsubscribed_members() {
    let Some((_fixture, mut conn)) = setup() else {
        return;
    };
    let registry = ConnectionRegistry::new(Arc::new(WsMetrics::new(&prometheus::Registry::new())));
    let (_, mut left) = registry.register(1, "removed".into());
    let (_, mut member) = registry.register(2, "member".into());
    while left.try_recv().is_ok() {}
    while member.try_recv().is_ok() {}
    conn.batch_execute(
        "DELETE FROM group_membership WHERE uid=1;
        DELETE FROM thread_meta WHERE thread_root_id=100;",
    )
    .unwrap();
    broadcast_thread_updates_to_members(&mut conn, &registry, &[1, 2], 10, &[100, 101].into())
        .unwrap();
    assert!(left.try_recv().is_err());
    let event = member.try_recv().unwrap();
    let ServerWsMessage::ThreadUpdate(update) = &*event else {
        panic!("expected thread activity")
    };
    assert_eq!((update.thread_root_id, update.reply_count), (100, 0));
    assert!(member.try_recv().is_err());
}
