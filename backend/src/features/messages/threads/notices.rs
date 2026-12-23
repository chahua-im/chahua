use chrono::{DateTime, Duration, Utc};
use diesel::prelude::*;

use super::{activity, increment_thread_meta};
use crate::{
    errors::AppError,
    features::messages::system_messages,
    models::{GroupKind, Message, MessageType, NewMessage, SystemMessageKind, TranscodeStatus},
    schema::messages as m,
    utils::ids::{self, IdGen},
};

/// Called exactly once per newly published ordinary reply, in its write transaction.
/// Serialize against replies and recalls before observing the prior live state.
/// A separate statement after acquiring the lock sees the previous writer's commit.
pub(in crate::features::messages) async fn publish_reply(
    conn: &mut PgConnection,
    reply: &Message,
    locked: activity::LockedRoot,
    id_gen: &IdGen,
) -> Result<Option<Message>, AppError> {
    let chat = reply.chat_id;
    let activity::LockedRoot {
        id: root,
        created_at: created,
        has_thread: had_thread,
        chat_kind,
    } = locked;
    debug_assert_eq!(reply.reply_root_id, Some(root));
    let cutoff = reply.created_at - Duration::hours(if had_thread { 168 } else { 24 });
    let interval = if chat_kind == GroupKind::Group && created <= cutoff {
        // Read one timestamp via (chat_id, reply_root_id, created_at). Recalled replies
        // and newer replies published before a delayed audio message still count.
        let latest = m::table
            .filter(m::chat_id.eq(chat))
            .filter(m::reply_root_id.eq(root))
            .filter(m::id.ne(reply.id))
            .filter(m::is_published)
            .filter(m::message_type.ne(MessageType::System))
            .order(m::created_at.desc())
            .select(m::created_at)
            .first::<DateTime<Utc>>(conn)
            .optional()?;
        if latest.is_some_and(|time| time > cutoff) {
            None
        } else {
            let since = if had_thread {
                latest.unwrap_or(created)
            } else {
                created
            };
            Some((reply.created_at - since).num_days())
        }
    } else {
        None
    };

    increment_thread_meta(conn, chat, chat_kind, root, reply.created_at)?;
    if !had_thread {
        diesel::update(m::table.find(root))
            .set(m::has_thread.eq(true))
            .execute(conn)?;
    }
    let Some(days) = interval else {
        return Ok(None);
    };
    let (kind, text) = if had_thread {
        (
            SystemMessageKind::ThreadRevived,
            "A dormant thread received a reply.",
        )
    } else {
        (
            SystemMessageKind::ThreadStarted,
            "A thread started on an old message.",
        )
    };
    let id = ids::next_message_id(id_gen)
        .await
        .map_err(|_| AppError::Internal("ID generation failed"))?;
    // History only. Do not run the top-level append, sender-read or push paths.
    let notice = NewMessage {
        id,
        chat_id: chat,
        sender_uid: reply.sender_uid,
        system_kind: Some(kind),
        message_type: MessageType::System,
        message: Some(system_messages::with_thread(text, root, days)),
        client_generated_id: format!("thread-notice-{root}-{}", reply.id),
        created_at: Utc::now(),
        updated_at: None,
        deleted_at: None,
        metadata: None,
        sticker_id: None,
        reply_to_id: None,
        reply_root_id: None,
        forwarded_from_message_id: None,
        forwarded_bundle_id: None,
        has_attachments: false,
        has_thread: false,
        has_reactions: false,
        is_published: true,
        transcode_status: TranscodeStatus::None,
    };
    Ok(Some(
        diesel::insert_into(m::table)
            .values(&notice)
            .returning(Message::as_returning())
            .get_result(conn)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::{
        chats::chat::recalculate_group_last_message,
        inbox::{
            dto::conversations::ConversationRef,
            unread::activity::{load, Probe},
        },
    };
    use crate::schema::groups;
    use diesel::connection::SimpleConnection;

    #[tokio::test]
    async fn notices_follow_published_clock_and_do_not_count_as_chat_activity() {
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.begin_test_transaction().unwrap();
        let chat = 9876120000;
        let root = chat + 1;
        let ids = ids::new_generator(0);
        conn.batch_execute("INSERT INTO groups(id,name) VALUES (9876120000,'notices');
            INSERT INTO messages(id,chat_id,client_generated_id,sender_uid,created_at,message_type)
            VALUES(9876120001,9876120000,'notice-root',1,now()-interval '601 hours','text');
            INSERT INTO messages(id,chat_id,client_generated_id,sender_uid,created_at,message_type,reply_root_id,is_published,system_kind)
            VALUES(9876120010,9876120000,'notice-pin',1,now()-interval '97 hours','system',9876120001,true,'thread_message_pinned'),
            (9876120011,9876120000,'notice-pending',2,now()-interval '97 hours','audio',9876120001,false,NULL);").unwrap();
        for (offset, expected) in [
            (577, Some((SystemMessageKind::ThreadStarted, 1))),
            (409, Some((SystemMessageKind::ThreadRevived, 7))),
            (242, None),
            (1, Some((SystemMessageKind::ThreadRevived, 10))),
            (0, None),
        ] {
            let id = root + 800 - offset;
            let locked = activity::lock_root(&mut conn, chat, root).unwrap();
            let row = diesel::insert_into(m::table)
                .values((
                    m::id.eq(id),
                    m::chat_id.eq(chat),
                    m::client_generated_id.eq(format!("notice-{id}")),
                    m::sender_uid.eq(1),
                    m::message_type.eq(MessageType::Text),
                    m::reply_root_id.eq(root),
                    m::created_at.eq(diesel::dsl::sql::<diesel::sql_types::Timestamptz>(
                        &format!("now() - interval '{offset} hours'"),
                    )),
                ))
                .returning(Message::as_returning())
                .get_result(&mut conn)
                .unwrap();
            let event = publish_reply(&mut conn, &row, locked, &ids).await.unwrap();
            assert_eq!(
                event.map(|item| {
                    let (_, links) = system_messages::decode(&item.message_type, item.message);
                    (
                        item.system_kind.unwrap(),
                        links.unwrap().thread_interval_days.unwrap(),
                    )
                }),
                expected
            );
            if offset == 242 {
                // A recall does not move the clock back to the preceding reply.
                diesel::update(m::table.find(id))
                    .set(m::deleted_at.eq(Utc::now()))
                    .execute(&mut conn)
                    .unwrap();
            }
        }
        let locked = activity::lock_root(&mut conn, chat, root).unwrap();
        let late = diesel::update(m::table.find(9876120011i64))
            .set(m::is_published.eq(true))
            .returning(Message::as_returning())
            .get_result(&mut conn)
            .unwrap();
        assert!(publish_reply(&mut conn, &late, locked, &ids)
            .await
            .unwrap()
            .is_none());
        let probes = [true, false].map(|hide_membership_messages| Probe {
            uid: 1,
            conversation: ConversationRef {
                chat_id: chat,
                thread_id: None,
            },
            last_read_message_id: Some(root),
            reactions_read_at: None,
            hide_membership_messages,
            count_messages: true,
            check_mentions: false,
        });
        assert!(load(&mut conn, &probes)
            .unwrap()
            .iter()
            .all(|a| a.messages == 0));
        recalculate_group_last_message(&mut conn, chat).unwrap();
        assert_eq!(
            groups::table
                .find(chat)
                .select(groups::last_message_id)
                .first::<Option<i64>>(&mut conn)
                .unwrap(),
            Some(root)
        );
    }

    #[tokio::test]
    async fn dm_publication_only_writes_history_even_for_old_roots() {
        use crate::schema::thread_meta as t;
        use diesel::connection::{InstrumentationEvent, SimpleConnection};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.begin_test_transaction().unwrap();
        let chat = 9876122000;
        let root = chat + 1;
        conn.batch_execute(
            "INSERT INTO groups(id,name,kind,dm_uid1,dm_uid2)
        VALUES (9876122000,'','dm',1,1900087492);
        INSERT INTO messages(id,chat_id,client_generated_id,sender_uid,created_at,message_type)
        VALUES(9876122001,9876122000,'dm-history-root',1,now()-interval '30 days','text');",
        )
        .unwrap();

        let queries = Arc::new(AtomicUsize::new(0));
        let recorded = queries.clone();
        conn.set_instrumentation(move |event: InstrumentationEvent<'_>| {
            if matches!(event, InstrumentationEvent::StartQuery { .. }) {
                recorded.fetch_add(1, Ordering::Relaxed);
            }
        });
        let ids = ids::new_generator(0);
        for (count, age) in [(1_i64, 10), (2, 0)] {
            let locked = activity::lock_root(&mut conn, chat, root).unwrap();
            assert_eq!(locked.chat_kind, GroupKind::Dm);
            let row: Message = diesel::insert_into(m::table)
                .values((
                    m::id.eq(root + count),
                    m::chat_id.eq(chat),
                    m::client_generated_id.eq(format!("dm-history-{count}")),
                    m::sender_uid.eq(1),
                    m::message_type.eq(MessageType::Text),
                    m::reply_root_id.eq(root),
                    m::created_at.eq(Utc::now() - Duration::days(age)),
                ))
                .returning(Message::as_returning())
                .get_result(&mut conn)
                .unwrap();
            queries.store(0, Ordering::Relaxed);
            let notice = publish_reply(&mut conn, &row, locked, &ids).await.unwrap();
            assert!(notice.is_none());
            // Metadata upsert, plus has_thread only on the first publication.
            assert_eq!(
                queries.load(Ordering::Relaxed),
                if count == 1 { 2 } else { 1 }
            );
            let meta = t::table
                .find((chat, root))
                .select((
                    t::reply_count,
                    t::last_reply_at,
                    t::active_window.is_null(),
                    t::warm_until.is_null(),
                    t::hot_until.is_null(),
                ))
                .first::<(i64, Option<DateTime<Utc>>, bool, bool, bool)>(&mut conn)
                .unwrap();
            assert_eq!(meta, (count, Some(row.created_at), true, true, true));
        }
    }
}
