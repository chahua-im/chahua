//! Public group activity is independent of personal thread subscriptions and list ordering.
use chrono::{DateTime, Duration, Utc};
use diesel::{
    dsl::{lower, upper},
    prelude::*,
};

use crate::{
    features::{
        identity::avatars::AvatarService,
        messages::{
            dto::message_sync::{ActiveThread, ThreadActivity},
            message_previews::load_message_previews,
        },
    },
    models::{GroupKind, Message, MessageType},
    schema::{groups, messages as m, thread_meta as t},
};

fn window(count: i64) -> Duration {
    match count {
        ..=10 => Duration::minutes(5),
        11..=100 => Duration::microseconds(300_000_000 + (count - 10) * 600_000_000 / 90),
        101..=499 => Duration::microseconds(900_000_000 + (count - 100) * 2_250_000),
        _ => Duration::minutes(30),
    }
}

/// Snapshot taken while holding the root lock until the publication commits.
#[derive(Queryable)]
pub(in crate::features::messages) struct LockedRoot {
    pub id: i64,
    pub created_at: DateTime<Utc>,
    pub has_thread: bool,
    pub chat_kind: GroupKind,
}

impl LockedRoot {
    pub(in crate::features::messages) fn from_message(
        root: &Message,
        chat_kind: GroupKind,
    ) -> Self {
        Self {
            id: root.id,
            created_at: root.created_at,
            has_thread: root.has_thread,
            chat_kind,
        }
    }
}

// The root survives a zero-reply transition. Lock before taking the aggregate
// snapshot, including when two first replies race to insert the metadata row.
// NO KEY UPDATE is compatible with the FK locks already held by other sends.
pub(in crate::features::messages) fn lock_root(
    conn: &mut PgConnection,
    chat: i64,
    root: i64,
) -> QueryResult<LockedRoot> {
    m::table
        .find(root)
        .filter(m::chat_id.eq(chat))
        // Audio publication has no send authorization in this transaction.
        // Read the kind with the root without row-locking the group.
        .select((
            m::id,
            m::created_at,
            m::has_thread,
            groups::table
                .find(chat)
                .select(groups::kind)
                .single_value()
                .assume_not_null(),
        ))
        .for_no_key_update()
        .first(conn)
}

#[derive(Default, Insertable, AsChangeset)]
#[diesel(table_name = t, treat_none_as_null = true)]
pub(super) struct Deadlines {
    active_window: Option<std::ops::Range<DateTime<Utc>>>,
    warm_until: Option<DateTime<Utc>>,
    hot_until: Option<DateTime<Utc>>,
}

/// Only the six most recent distinct authors matter. The first timestamp
/// includes recalled publications. A shorter thread after recalls can earn
/// a shorter window next time, but never lose time it already earned.
pub(super) fn deadlines(conn: &mut PgConnection, chat: i64, root: i64) -> QueryResult<Deadlines> {
    use diesel::dsl::max;
    let authors = m::table
        .left_join(
            t::table.on(t::chat_id
                .eq(m::chat_id)
                .and(t::thread_root_id.nullable().eq(m::reply_root_id))),
        )
        .filter(m::chat_id.eq(chat))
        .filter(m::reply_root_id.eq(root))
        .filter(m::created_at.gt(Utc::now() - Duration::minutes(30)))
        .filter(m::is_published)
        .filter(m::message_type.ne(MessageType::System))
        .group_by(m::sender_uid)
        .select((
            max(m::created_at),
            max(t::reply_count.nullable()),
            max(upper(t::active_window.nullable())),
        ))
        .order(max(m::created_at).desc())
        .limit(6)
        .load::<(Option<DateTime<Utc>>, Option<i64>, Option<DateTime<Utc>>)>(conn)?;
    let Some(&(Some(latest), prior, previous_end)) = authors.first() else {
        return Ok(Deadlines::default());
    };
    let end = latest + window(prior.unwrap_or(0) + 1);
    let heat = |index: usize| {
        authors
            .get(index)
            .and_then(|row| row.0)
            .map(|t| t + Duration::minutes(5))
    };
    Ok(Deadlines {
        active_window: Some(latest..previous_end.map_or(end, |prior| prior.max(end))),
        warm_until: heat(2),
        hot_until: heat(5),
    })
}

impl ThreadActivity {
    pub(in crate::features::messages) fn from_deadlines(
        last_reply_at: Option<DateTime<Utc>>,
        active_until: Option<DateTime<Utc>>,
        warm_until: Option<DateTime<Utc>>,
        hot_until: Option<DateTime<Utc>>,
        now: DateTime<Utc>,
    ) -> Option<Self> {
        let active_until = active_until.filter(|end| *end > now)?;
        Some(Self {
            last_reply_at: last_reply_at?,
            active_until,
            warm_until: warm_until.filter(|end| *end > now),
            hot_until: hot_until.filter(|end| *end > now),
        })
    }
}

/// Caller already checked membership in this same repeatable-read snapshot.
pub(in crate::features::messages) fn snapshot(
    conn: &mut PgConnection,
    chat: i64,
    now: DateTime<Utc>,
    avatars: &AvatarService,
) -> QueryResult<Vec<ActiveThread>> {
    let rows = t::table
        .inner_join(m::table.on(m::id.eq(t::thread_root_id).and(m::chat_id.eq(t::chat_id))))
        .filter(t::chat_id.eq(chat))
        .filter(upper(t::active_window).gt(now))
        .filter(t::reply_count.gt(0))
        .filter(m::is_published)
        .filter(m::reply_root_id.is_null())
        .filter(m::has_thread)
        .select((
            Message::as_select(),
            t::reply_count,
            lower(t::active_window),
            upper(t::active_window),
            t::warm_until,
            t::hot_until,
        ))
        .load::<(Message, i64, _, _, _, _)>(conn)?;
    let mut roots = Vec::with_capacity(rows.len());
    let mut items = Vec::with_capacity(rows.len());
    for (root, reply_count, latest, active, warm, hot) in rows {
        if !root.message_type.can_start_thread() {
            continue;
        }
        let Some(activity) = ThreadActivity::from_deadlines(latest, active, warm, hot, now) else {
            continue;
        };
        items.push(ActiveThread {
            thread_root_id: root.id,
            root_preview: None,
            reply_count,
            activity,
        });
        if root.deleted_at.is_none() {
            roots.push(root);
        }
    }
    let mut previews = load_message_previews(conn, roots, Some(avatars), |msg| msg.id);
    for item in &mut items {
        item.root_preview = previews.remove(&item.thread_root_id);
    }
    items.sort_unstable_by_key(|item| {
        (
            std::cmp::Reverse(item.activity.last_reply_at),
            item.thread_root_id,
        )
    });
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::messages::threads::{increment_thread_meta, recalculate_thread_meta};
    use diesel::connection::SimpleConnection;

    #[test]
    fn discovery_windows_and_exact_expiry() {
        for (n, seconds) in [
            (1, 300),
            (10, 300),
            (55, 600),
            (100, 900),
            (300, 1350),
            (500, 1800),
            (800, 1800),
        ] {
            assert_eq!(window(n), Duration::seconds(seconds));
        }
        assert_eq!(window(11), Duration::microseconds(306_666_666));
        assert_eq!(window(101), Duration::milliseconds(902_250));
        let now = Utc::now();
        assert!(ThreadActivity::from_deadlines(Some(now), Some(now), None, None, now).is_none());
        let state = ThreadActivity::from_deadlines(
            Some(now),
            Some(now + window(10)),
            Some(now),
            Some(now),
            now,
        )
        .unwrap();
        assert_eq!(state.last_reply_at, now);
        assert!(state.hot_until.is_none() && state.warm_until.is_none());
    }

    #[test]
    fn discovery_distinct_authors_late_audio_and_recall() {
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.test_transaction::<(), diesel::result::Error, _>(check_discovery);
    }

    fn check_discovery(conn: &mut PgConnection) -> QueryResult<()> {
        let chat = 9876110000_i64;
        let root = chat + 1;
        conn.batch_execute("INSERT INTO groups(id,name) VALUES (9876110000,'active');
             INSERT INTO messages(id,chat_id,client_generated_id,sender_uid,created_at,message_type,has_thread)
             VALUES(9876110001,9876110000,'active-root',1,now()-interval '1 year','text',true);
             INSERT INTO messages(id,chat_id,client_generated_id,sender_uid,created_at,message_type,reply_root_id)
             SELECT 9876110100+i,9876110000,'active-reply-'||i,least(i,6),now()-i*interval '1 second','text',9876110001
             FROM generate_series(1,10)i;
             INSERT INTO messages(id,chat_id,client_generated_id,sender_uid,created_at,message_type,reply_root_id,is_published,system_kind)
             VALUES(9876110200,9876110000,'active-audio',7,now()-interval '1 hour','audio',9876110001,false,NULL),
             (9876110201,9876110000,'active-system',8,now(),'system',9876110001,true,'thread_message_pinned'),
             (9876110202,9876110000,'active-pending',9,now(),'audio',9876110001,false,NULL);")?;
        let now = groups::table
            .find(chat)
            .select(groups::created_at)
            .first::<DateTime<Utc>>(conn)?;
        let times = |conn: &mut PgConnection| {
            t::table
                .find((chat, root))
                .select((upper(t::active_window), t::warm_until, t::hot_until))
                .first::<(
                    Option<DateTime<Utc>>,
                    Option<DateTime<Utc>>,
                    Option<DateTime<Utc>>,
                )>(conn)
        };
        // The tenth publication sees the previous count.
        diesel::sql_query("INSERT INTO thread_meta(chat_id,thread_root_id,reply_count) VALUES (9876110000,9876110001,9)").execute(conn)?;
        increment_thread_meta(
            conn,
            chat,
            GroupKind::Group,
            root,
            now - Duration::seconds(1),
        )?;
        let (end, warm, hot) = times(conn)?;
        assert_eq!(end, Some(now + Duration::seconds(299)));
        assert_eq!(warm, Some(now + Duration::seconds(297)));
        assert_eq!(hot, Some(now + Duration::seconds(294)));
        let avatars = AvatarService::new(None, crate::metrics::Metrics::new().avatars.clone());
        let list = snapshot(conn, chat, now, &avatars)?;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].root_preview.as_ref().unwrap().id, root);
        assert!(snapshot(conn, chat, end.unwrap(), &avatars)?.is_empty());
        conn.batch_execute("UPDATE messages SET deleted_at=now() WHERE id=9876110001")?;
        let hidden = snapshot(conn, chat, now, &avatars)?;
        assert_eq!(hidden[0].thread_root_id, root);
        assert!(hidden[0].root_preview.is_none());
        conn.batch_execute("UPDATE messages SET is_published=true WHERE id=9876110200")?;
        increment_thread_meta(conn, chat, GroupKind::Group, root, now - Duration::hours(1))?;
        assert_eq!(
            times(conn)?.0,
            Some(now - Duration::seconds(1) + window(11))
        );
        conn.batch_execute(
            "UPDATE messages SET deleted_at=now() WHERE id BETWEEN 9876110106 AND 9876110110",
        )?;
        recalculate_thread_meta(conn, chat, root)?;
        let extended = Some(now - Duration::seconds(1) + window(11));
        assert_eq!(times(conn)?, (extended, warm, hot));
        conn.batch_execute(
            "UPDATE messages SET deleted_at=now() WHERE id BETWEEN 9876110101 AND 9876110105",
        )?;
        recalculate_thread_meta(conn, chat, root)?;
        assert_eq!(times(conn)?, (extended, warm, hot));
        let live = snapshot(conn, chat, now, &avatars)?;
        assert_eq!(live[0].reply_count, 1);
        assert_eq!(live[0].activity.last_reply_at, now - Duration::seconds(1));
        let cooled = snapshot(conn, chat, now + Duration::seconds(298), &avatars)?;
        assert!(cooled[0].activity.hot_until.is_none());
        assert!(cooled[0].activity.warm_until.is_none());
        // The next reply is on a much shorter thread. Keep the longer deadline
        // and the recently recalled speakers while advancing the display time.
        conn.batch_execute("UPDATE messages SET is_published=true WHERE id=9876110202")?;
        increment_thread_meta(conn, chat, GroupKind::Group, root, now)?;
        let renewed = snapshot(conn, chat, now, &avatars)?;
        assert_eq!(renewed[0].activity.last_reply_at, now);
        assert_eq!(Some(renewed[0].activity.active_until), extended);
        assert_eq!(
            renewed[0].activity.hot_until,
            Some(now + Duration::seconds(295))
        );
        conn.batch_execute(
            "UPDATE messages SET deleted_at=now() WHERE id IN (9876110200,9876110202)",
        )?;
        recalculate_thread_meta(conn, chat, root)?;
        assert!(times(conn).optional()?.is_none());
        Ok(())
    }
}
