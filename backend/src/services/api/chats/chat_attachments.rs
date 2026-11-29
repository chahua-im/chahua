use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use diesel::PgConnection;
use diesel::{pg::Pg, prelude::*};

use crate::dto::attachments::{
    ChatAttachmentKindFilter, ChatAttachmentResponse, ListChatAttachmentsQuery,
    ListChatAttachmentsResponse,
};
use crate::errors::AppError;
use crate::models::Attachment;
use crate::schema::{attachments, message_attachments, messages};
use crate::services::api::members::check_membership;
use crate::services::avatars::AvatarService;
use crate::services::media::MediaStore;
use crate::services::messages::build_sender;
use crate::services::user::lookup_user_profiles;
use crate::utils::pagination::validate_limit;
use crate::MAX_CHAT_ATTACHMENTS_LIMIT;

#[derive(Debug, Clone)]
struct AttachmentMessageRow {
    message_id: i64,
    sender_uid: i32,
    message_created_at: DateTime<Utc>,
}

const MAX_ATTACHMENTS_PER_MESSAGE: i64 = 20;

pub fn get_chat_attachments(
    uid: i32,
    chat_id: i64,
    query: ListChatAttachmentsQuery,
    conn: &mut PgConnection,
    media_store: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListChatAttachmentsResponse, AppError> {
    if query.before.is_some() && query.after.is_some() {
        return Err(AppError::BadRequest(
            "before and after cursors are mutually exclusive",
        ));
    }

    check_membership(conn, chat_id, uid)?;

    let limit = validate_limit(query.limit, MAX_CHAT_ATTACHMENTS_LIMIT);
    let (message_rows, has_more) =
        load_attachment_messages(conn, chat_id, query.kind, limit, query.before, query.after)?;
    let message_ids: Vec<i64> = message_rows
        .iter()
        .map(|message| message.message_id)
        .collect();
    let attachments = load_matching_attachments(conn, &message_ids, query.kind)?;
    let (older_cursor, newer_cursor) =
        attachment_cursors(&message_rows, has_more, query.before, query.after);

    let sender_uids: Vec<i32> = message_rows
        .iter()
        .map(|message| message.sender_uid)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let user_avatars = avatars.lookup(&sender_uids);
    let user_profiles = lookup_user_profiles(conn, &sender_uids).unwrap_or_default();
    let message_map: HashMap<i64, AttachmentMessageRow> = message_rows
        .into_iter()
        .map(|message| (message.message_id, message))
        .collect();

    let mut response_attachments = Vec::with_capacity(attachments.len());
    for (message_id, position, attachment) in attachments {
        let Some(message) = message_map.get(&message_id) else {
            continue;
        };

        response_attachments.push(ChatAttachmentResponse {
            id: attachment.id,
            message_id,
            message_created_at: message.message_created_at,
            sender: build_sender(message.sender_uid, &user_avatars, &user_profiles),
            url: media_store.public_url(&attachment.external_reference),
            kind: attachment.kind,
            size: attachment.size,
            file_name: attachment.file_name,
            width: attachment.width,
            height: attachment.height,
            order: position,
        });
    }

    Ok(ListChatAttachmentsResponse {
        attachments: response_attachments,
        older_cursor,
        newer_cursor,
    })
}

fn load_attachment_messages(
    conn: &mut PgConnection,
    chat_id: i64,
    kind: ChatAttachmentKindFilter,
    limit: i64,
    before: Option<i64>,
    after: Option<i64>,
) -> QueryResult<(Vec<AttachmentMessageRow>, bool)> {
    use crate::schema::attachments::dsl as a_dsl;
    use crate::schema::message_attachments::dsl as ma_dsl;
    use crate::schema::messages::dsl as m_dsl;

    let mut query = messages::table
        .inner_join(message_attachments::table.on(ma_dsl::message_id.eq(m_dsl::id)))
        .inner_join(attachments::table.on(a_dsl::id.eq(ma_dsl::attachment_id)))
        .into_boxed::<Pg>()
        .filter(m_dsl::chat_id.eq(chat_id))
        .filter(m_dsl::deleted_at.is_null())
        .filter(m_dsl::is_published.eq(true))
        .filter(m_dsl::has_attachments.eq(true))
        .filter(a_dsl::deleted_at.is_null());

    query = match kind {
        ChatAttachmentKindFilter::Image => query.filter(a_dsl::kind.like("image/%")),
        ChatAttachmentKindFilter::Video => query.filter(a_dsl::kind.like("video/%")),
        ChatAttachmentKindFilter::Other => query
            .filter(a_dsl::kind.not_like("image/%"))
            .filter(a_dsl::kind.not_like("video/%")),
        ChatAttachmentKindFilter::All => query,
    };

    // Bound both merge-join inputs so attachments can seek to the cursor too.
    if let Some(before) = before {
        query = query
            .filter(m_dsl::id.lt(before))
            .filter(ma_dsl::message_id.lt(before));
    }
    if let Some(after) = after {
        query = query
            .filter(m_dsl::id.gt(after))
            .filter(ma_dsl::message_id.gt(after));
    }

    if after.is_some() {
        query = query.order(m_dsl::id.asc());
    } else {
        query = query.order(m_dsl::id.desc());
    }

    let rows: Vec<(i64, i32, DateTime<Utc>, i64)> = query
        .limit(limit + MAX_ATTACHMENTS_PER_MESSAGE + 1)
        .select((m_dsl::id, m_dsl::sender_uid, m_dsl::created_at, a_dsl::id))
        .load(conn)?;

    let mut messages = Vec::new();
    let mut seen_message_ids = HashSet::new();
    let mut selected_attachment_count = 0_i64;
    let mut final_message_id = None;
    let mut has_more = false;

    for (message_id, sender_uid, message_created_at, _attachment_id) in rows {
        if let Some(done_message_id) = final_message_id {
            if message_id != done_message_id {
                has_more = true;
                break;
            }
        }

        if seen_message_ids.insert(message_id) {
            messages.push(AttachmentMessageRow {
                message_id,
                sender_uid,
                message_created_at,
            });
        }
        selected_attachment_count += 1;

        if selected_attachment_count >= limit {
            final_message_id = Some(message_id);
        }
    }

    messages.sort_by_key(|message| std::cmp::Reverse(message.message_id));

    Ok((messages, has_more))
}

fn load_matching_attachments(
    conn: &mut PgConnection,
    message_ids: &[i64],
    kind: ChatAttachmentKindFilter,
) -> QueryResult<Vec<(i64, i16, Attachment)>> {
    use crate::schema::attachments::dsl as a_dsl;

    if message_ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut query = message_attachments::table
        .inner_join(attachments::table.on(a_dsl::id.eq(message_attachments::attachment_id)))
        .into_boxed::<Pg>()
        .filter(message_attachments::message_id.eq_any(message_ids))
        .filter(a_dsl::deleted_at.is_null());
    query = match kind {
        ChatAttachmentKindFilter::Image => query.filter(a_dsl::kind.like("image/%")),
        ChatAttachmentKindFilter::Video => query.filter(a_dsl::kind.like("video/%")),
        ChatAttachmentKindFilter::Other => query
            .filter(a_dsl::kind.not_like("image/%"))
            .filter(a_dsl::kind.not_like("video/%")),
        ChatAttachmentKindFilter::All => query,
    };
    query
        .order((
            message_attachments::message_id.desc(),
            message_attachments::position.asc(),
        ))
        .select((
            message_attachments::message_id,
            message_attachments::position,
            Attachment::as_select(),
        ))
        .load(conn)
}

fn attachment_cursors(
    messages: &[AttachmentMessageRow],
    has_more: bool,
    before: Option<i64>,
    after: Option<i64>,
) -> (Option<i64>, Option<i64>) {
    let newest = messages.first().map(|message| message.message_id);
    let oldest = messages.last().map(|message| message.message_id);

    let older_cursor = if has_more || after.is_some() {
        oldest
    } else {
        None
    };
    let newer_cursor = if has_more && after.is_some() || before.is_some() {
        newest
    } else {
        None
    };

    (older_cursor, newer_cursor)
}

#[cfg(test)]
mod tests {
    use super::{attachment_cursors, load_attachment_messages, AttachmentMessageRow};
    use crate::dto::attachments::ChatAttachmentKindFilter;
    use chrono::Utc;
    use diesel::{connection::SimpleConnection, Connection, PgConnection};

    fn row(message_id: i64) -> AttachmentMessageRow {
        AttachmentMessageRow {
            message_id,
            sender_uid: 1,
            message_created_at: Utc::now(),
        }
    }

    #[test]
    fn attachment_pages_preserve_message_groups_and_exclude_cursor_boundaries() {
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.begin_test_transaction().unwrap();
        conn.batch_execute(
            "CREATE TEMP TABLE messages (
                id bigint PRIMARY KEY, chat_id bigint NOT NULL, sender_uid int NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
                is_published boolean NOT NULL DEFAULT true,
                has_attachments boolean NOT NULL DEFAULT true
             ) ON COMMIT DROP;
             CREATE TEMP TABLE attachments (
                id bigint PRIMARY KEY, kind text NOT NULL, deleted_at timestamptz
             ) ON COMMIT DROP;
             CREATE TEMP TABLE message_attachments (
                message_id bigint NOT NULL, attachment_id bigint NOT NULL, position smallint NOT NULL
             ) ON COMMIT DROP;
             INSERT INTO messages (id, chat_id, sender_uid)
                VALUES (10, 1, 1), (20, 1, 1), (30, 1, 1), (40, 1, 1), (50, 1, 1),
                       (60, 2, 1);
             INSERT INTO attachments (id, kind, deleted_at) VALUES
                (1, 'image/jpeg', NULL), (2, 'image/jpeg', NULL),
                (3, 'image/png', NULL), (4, 'image/jpeg', now()),
                (5, 'video/mp4', NULL), (6, 'image/jpeg', NULL),
                (7, 'image/jpeg', NULL);
             INSERT INTO message_attachments (message_id, attachment_id, position) VALUES
                (10, 1, 0), (20, 2, 0), (20, 3, 1), (30, 4, 0),
                (40, 5, 0), (50, 6, 0), (60, 7, 0);",
        )
        .unwrap();

        for (before, after, expected_ids, expected_more) in [
            (None, None, vec![50], true),
            (Some(50), None, vec![20], true),
            (Some(20), None, vec![10], false),
            (None, Some(10), vec![20], true),
            (None, Some(20), vec![50], false),
            (None, Some(50), vec![], false),
        ] {
            let (rows, has_more) = load_attachment_messages(
                &mut conn,
                1,
                ChatAttachmentKindFilter::Image,
                1,
                before,
                after,
            )
            .unwrap();
            let ids: Vec<_> = rows.iter().map(|row| row.message_id).collect();
            assert_eq!(ids, expected_ids, "before={before:?}, after={after:?}");
            assert_eq!(
                has_more, expected_more,
                "before={before:?}, after={after:?}"
            );
        }
    }

    #[test]
    fn cursors_for_initial_page_only_include_older_when_more_exists() {
        let rows = vec![row(30), row(20), row(10)];
        assert_eq!(
            attachment_cursors(&rows, true, None, None),
            (Some(10), None)
        );
        assert_eq!(attachment_cursors(&rows, false, None, None), (None, None));
    }

    #[test]
    fn cursors_for_before_page_include_newer_cursor() {
        let rows = vec![row(20), row(10)];
        assert_eq!(
            attachment_cursors(&rows, false, Some(30), None),
            (None, Some(20))
        );
    }

    #[test]
    fn cursors_for_after_page_include_older_cursor() {
        let rows = vec![row(30), row(20)];
        assert_eq!(
            attachment_cursors(&rows, false, None, Some(10)),
            (Some(20), None)
        );
        assert_eq!(
            attachment_cursors(&rows, true, None, Some(10)),
            (Some(20), Some(30))
        );
    }
}
