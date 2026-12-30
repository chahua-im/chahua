use diesel::{pg::Pg, prelude::*};

use super::dto::{ChatAttachmentKindFilter, ListChatAttachmentsQuery};
use super::AttachmentMessageRow;
use crate::features::messages::core::MAX_ATTACHMENTS_PER_MESSAGE;
use crate::models::Attachment;
use crate::schema::{attachments, message_attachments, messages};

/// Read the ordered, message-specific presentation of each shared file.
pub(in crate::features) fn load_message_attachment_links(
    conn: &mut PgConnection,
    message_id: i64,
) -> QueryResult<Vec<(i64, bool)>> {
    message_attachments::table
        .filter(message_attachments::message_id.eq(message_id))
        .select((
            message_attachments::attachment_id,
            message_attachments::spoilered,
        ))
        .order(message_attachments::position.asc())
        .load(conn)
}

pub(super) fn download_source(
    conn: &mut PgConnection,
    id: i64,
) -> QueryResult<Option<(String, String)>> {
    attachments::table
        .find(id)
        .filter(attachments::deleted_at.is_null())
        .select((attachments::external_reference, attachments::file_name))
        .first(conn)
        .optional()
}

pub(super) fn insert(conn: &mut PgConnection, attachment: &Attachment) -> QueryResult<()> {
    diesel::insert_into(attachments::table)
        .values(attachment)
        .execute(conn)?;
    Ok(())
}

/// Fetches one row per matching attachment, starting just beyond the cursor.
/// Extra rows reveal whether another message follows the last group on the page.
pub(super) fn load_attachment_messages(
    conn: &mut PgConnection,
    chat_id: i64,
    params: &ListChatAttachmentsQuery,
    limit: i64,
) -> QueryResult<Vec<AttachmentMessageRow>> {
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

    if let Some(root) = params.thread_id {
        query = query.filter(m_dsl::id.eq(root).or(m_dsl::reply_root_id.eq(root)));
    }

    query = match params.kind {
        ChatAttachmentKindFilter::Image => query.filter(a_dsl::kind.like("image/%")),
        ChatAttachmentKindFilter::Video => query.filter(a_dsl::kind.like("video/%")),
        ChatAttachmentKindFilter::Other => query
            .filter(a_dsl::kind.not_like("image/%"))
            .filter(a_dsl::kind.not_like("video/%")),
        ChatAttachmentKindFilter::All => query,
    };

    // Bound both merge-join inputs so attachments can seek to the cursor too.
    if let Some(before) = params.before {
        query = query
            .filter(m_dsl::id.lt(before))
            .filter(ma_dsl::message_id.lt(before));
    }
    if let Some(after) = params.after {
        query = query
            .filter(m_dsl::id.gt(after))
            .filter(ma_dsl::message_id.gt(after));
    }

    if params.after.is_some() {
        query = query.order(m_dsl::id.asc());
    } else {
        query = query.order(m_dsl::id.desc());
    }

    query
        .limit(limit + MAX_ATTACHMENTS_PER_MESSAGE as i64 + 1)
        .select((m_dsl::id, m_dsl::sender_uid, m_dsl::created_at))
        .load(conn)
}

/// Loads all matching attachments for the selected messages, preserving
/// the original attachment order within each message.
pub(super) fn load_matching_attachments(
    conn: &mut PgConnection,
    message_ids: &[i64],
    kind: ChatAttachmentKindFilter,
) -> QueryResult<Vec<(i64, i16, bool, Attachment)>> {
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
            message_attachments::spoilered,
            Attachment::as_select(),
        ))
        .load(conn)
}
