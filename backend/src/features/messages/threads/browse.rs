//! Keyset pagination for the chat information panel, independent of subscriptions.
use chrono::DateTime;
use diesel::{
    dsl::sql,
    prelude::*,
    sql_types::{BigInt, Bool, Timestamptz},
};

use crate::{
    errors::AppError,
    features::{
        authorization::ChatMember,
        identity::avatars::AvatarService,
        messages::{
            dto::{threads::ThreadOrder, MessageResponse},
            message_previews::load_message_previews,
        },
    },
    models::{Message, MessageType},
    schema::{messages as m, thread_meta as t},
};

fn invalid_cursor() -> AppError {
    AppError::BadRequest("Invalid thread cursor")
}

fn key(value: &str, prefix: &str) -> Result<(i64, i64), AppError> {
    let (rank, id) = value
        .strip_prefix(prefix)
        .and_then(|v| v.split_once(':'))
        .ok_or_else(invalid_cursor)?;
    Ok((
        rank.parse().map_err(|_| invalid_cursor())?,
        id.parse().map_err(|_| invalid_cursor())?,
    ))
}

pub(super) fn page(
    conn: &mut PgConnection,
    member: &ChatMember<'_>,
    order: ThreadOrder,
    cursor: Option<&str>,
    limit: i64,
) -> Result<(Vec<Message>, Option<String>), AppError> {
    let chat = member.chat_id();
    // A recalled root with surviving replies remains navigable.
    let roots = m::table
        .filter(m::chat_id.eq(chat))
        .filter(m::reply_root_id.is_null())
        .filter(m::has_thread)
        .filter(m::is_published);
    if matches!(order, ThreadOrder::Newest | ThreadOrder::Oldest) {
        let mut query = roots.into_boxed();
        let id = cursor
            .map(str::parse::<i64>)
            .transpose()
            .map_err(|_| invalid_cursor())?;
        if matches!(order, ThreadOrder::Oldest) {
            if let Some(id) = id {
                query = query.filter(m::id.gt(id));
            }
            query = query.order(m::id.asc());
        } else {
            if let Some(id) = id {
                query = query.filter(m::id.lt(id));
            }
            query = query.order(m::id.desc());
        }
        let mut items = query
            .limit(limit + 1)
            .select(Message::as_select())
            .load(conn)?;
        let next = (items.len() > limit as usize).then(|| items[limit as usize - 1].id.to_string());
        items.truncate(limit as usize);
        return Ok((items, next));
    }

    // Keep the sort value in the cursor: a reply can move the boundary root
    // between pages. Diesel lacks ordered tuple comparisons. Use a bound
    // Postgres row comparison to seek directly into each composite index.
    let mut query = roots
        .inner_join(t::table)
        .filter(t::chat_id.eq(chat))
        .filter(t::reply_count.gt(0))
        .filter(t::last_reply_at.is_not_null())
        .into_boxed();
    let recent = matches!(order, ThreadOrder::Recent);
    if recent {
        if let Some(cursor) = cursor {
            let (micros, id) = key(cursor, "r:")?;
            let at = DateTime::from_timestamp_micros(micros).ok_or_else(invalid_cursor)?;
            query = query.filter(
                sql::<Bool>("(thread_meta.last_reply_at, thread_meta.thread_root_id) < (")
                    .bind::<Timestamptz, _>(at)
                    .sql(", ")
                    .bind::<BigInt, _>(id)
                    .sql(")"),
            );
        }
        query = query.order((t::last_reply_at.desc(), t::thread_root_id.desc()));
    } else {
        if let Some(cursor) = cursor {
            let (count, id) = key(cursor, "c:")?;
            query = query.filter(
                sql::<Bool>("(thread_meta.reply_count, thread_meta.thread_root_id) < (")
                    .bind::<BigInt, _>(count)
                    .sql(", ")
                    .bind::<BigInt, _>(id)
                    .sql(")"),
            );
        }
        query = query.order((t::reply_count.desc(), t::thread_root_id.desc()));
    }
    let mut rows = query
        .limit(limit + 1)
        .select((
            Message::as_select(),
            t::last_reply_at.assume_not_null(),
            t::reply_count,
        ))
        .load::<(Message, DateTime<chrono::Utc>, i64)>(conn)?;
    let next = (rows.len() > limit as usize).then(|| {
        let (root, at, count) = &rows[limit as usize - 1];
        if recent {
            format!("r:{}:{}", at.timestamp_micros(), root.id)
        } else {
            format!("c:{count}:{}", root.id)
        }
    });
    rows.truncate(limit as usize);
    Ok((rows.into_iter().map(|(root, _, _)| root).collect(), next))
}

pub(super) fn latest_replies(
    conn: &mut PgConnection,
    chat: i64,
    roots: &[i64],
) -> QueryResult<Vec<Message>> {
    // One indexed top-1 lookup per root within one statement. Don't read the
    // entire reply history of a large thread to build its preview.
    let latest = m::table
        .filter(m::chat_id.eq(chat))
        .filter(m::reply_root_id.eq(t::thread_root_id.nullable()))
        .filter(m::is_published)
        .filter(m::deleted_at.is_null())
        .filter(m::message_type.ne(MessageType::System))
        .order((m::created_at.desc(), m::id.desc()))
        .select(m::id)
        .single_value();
    let ids = t::table
        .filter(t::chat_id.eq(chat))
        .filter(t::thread_root_id.eq_any(roots))
        .select(latest.assume_not_null());
    m::table
        .filter(m::id.eq_any(diesel::dsl::array(ids)))
        .select(Message::as_select())
        .load(conn)
}

pub(super) fn attach_last_replies(
    conn: &mut PgConnection,
    chat: i64,
    threads: &mut [MessageResponse],
    avatars: &AvatarService,
) -> QueryResult<()> {
    let ids: Vec<_> = threads
        .iter()
        .filter(|root| root.thread_info.is_some())
        .map(|root| root.id)
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let replies = latest_replies(conn, chat, &ids)?;
    let mut previews = load_message_previews(conn, replies, Some(avatars), |msg| {
        msg.reply_root_id.unwrap()
    });
    for root in threads {
        if let Some(info) = &mut root.thread_info {
            info.last_reply = previews.remove(&root.id).map(Box::new);
        }
    }
    Ok(())
}
