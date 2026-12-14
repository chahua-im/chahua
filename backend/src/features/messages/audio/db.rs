use diesel::{prelude::*, PgConnection};

use tracing::error;

use super::{AudioMessages, AudioPublishOutcome};
use crate::errors::AppError;
use crate::features::chats::{chat::recalculate_group_last_message, speaking};
use crate::features::messages::threads;
use crate::models::{Attachment, Message, MessageType, TranscodeStatus};
use crate::schema::{attachments, message_attachments, messages};

const BACKLOG_REFILL_LIMIT: i64 = 200;

impl AudioMessages {
    /// Promotes legacy published audio to pending, then returns one newest-first
    /// batch for the queue. Run on the blocking pool before waiting for work.
    pub fn pending_ids(&self) -> Vec<i64> {
        let mut conn = match self.db.get() {
            Ok(conn) => conn,
            Err(err) => {
                error!(
                    ?err,
                    "audio transcode refill: failed to acquire db connection"
                );
                return Vec::new();
            }
        };
        let conn = &mut *conn;

        use crate::schema::messages::dsl as m_dsl;

        let legacy_ids: Vec<i64> = match messages::table
            .filter(m_dsl::message_type.eq(MessageType::Audio))
            .filter(m_dsl::deleted_at.is_null())
            .filter(m_dsl::is_published.eq(true))
            .filter(m_dsl::transcode_status.eq(TranscodeStatus::None))
            .order(m_dsl::id.desc())
            .select(m_dsl::id)
            .limit(BACKLOG_REFILL_LIMIT)
            .load(conn)
        {
            Ok(ids) => ids,
            Err(err) => {
                error!(
                    ?err,
                    "audio transcode refill: failed to load legacy audio ids"
                );
                return Vec::new();
            }
        };

        if !legacy_ids.is_empty() {
            if let Err(err) = diesel::update(messages::table.filter(m_dsl::id.eq_any(&legacy_ids)))
                .set(m_dsl::transcode_status.eq(TranscodeStatus::Pending))
                .execute(conn)
            {
                error!(
                    ?err,
                    "audio transcode refill: failed to mark legacy rows pending"
                );
                return Vec::new();
            }
        }

        match messages::table
            .filter(m_dsl::message_type.eq(MessageType::Audio))
            .filter(m_dsl::deleted_at.is_null())
            .filter(m_dsl::transcode_status.eq(TranscodeStatus::Pending))
            .order(m_dsl::id.desc())
            .select(m_dsl::id)
            .limit(BACKLOG_REFILL_LIMIT)
            .load(conn)
        {
            Ok(ids) => ids,
            Err(err) => {
                error!(
                    ?err,
                    "audio transcode refill: failed to load pending audio ids"
                );
                Vec::new()
            }
        }
    }
}

pub(super) fn load_primary_attachment(
    conn: &mut PgConnection,
    message_id: i64,
) -> Result<Option<Attachment>, AppError> {
    use crate::schema::attachments::dsl as a_dsl;

    message_attachments::table
        .inner_join(attachments::table.on(a_dsl::id.eq(message_attachments::attachment_id)))
        .filter(message_attachments::message_id.eq(message_id))
        .filter(a_dsl::deleted_at.is_null())
        .order(message_attachments::position.asc())
        .select(Attachment::as_select())
        .first(conn)
        .optional()
        .map_err(Into::into)
}

/// Commits the replacement and publication together. Only the first publication
/// advances chat or thread state, using the same chat lock as an append.
pub(super) fn publish(
    conn: &mut PgConnection,
    message: &Message,
    outcome: &AudioPublishOutcome,
) -> Result<Message, AppError> {
    let was_published = message.is_published;
    conn.transaction::<_, AppError, _>(|conn| {
        use crate::schema::attachments::dsl as a_dsl;
        use crate::schema::messages::dsl as m_dsl;

        // First publication participates in the same ordering as an append.
        if !was_published {
            speaking::lock_chat(conn, message.chat_id, false)?;
        }
        if let AudioPublishOutcome::Done {
            swap_attachment: Some(new_attachment),
        } = outcome
        {
            diesel::update(attachments::table.filter(a_dsl::id.eq(new_attachment.id)))
                .set((
                    a_dsl::file_name.eq(&new_attachment.file_name),
                    a_dsl::kind.eq(&new_attachment.kind),
                    a_dsl::external_reference.eq(&new_attachment.external_reference),
                    a_dsl::size.eq(new_attachment.size),
                    a_dsl::width.eq(new_attachment.width),
                    a_dsl::height.eq(new_attachment.height),
                ))
                .execute(conn)?;
        }

        let updated_message: Message =
            diesel::update(messages::table.filter(m_dsl::id.eq(message.id)))
                .set((
                    m_dsl::is_published.eq(true),
                    m_dsl::transcode_status.eq(match outcome {
                        AudioPublishOutcome::Done { .. } => TranscodeStatus::Done,
                        AudioPublishOutcome::Failed => TranscodeStatus::Failed,
                    }),
                ))
                .returning(Message::as_returning())
                .get_result(conn)?;

        if !was_published && updated_message.reply_root_id.is_none() {
            recalculate_group_last_message(conn, updated_message.chat_id)?;
        }

        if !was_published {
            if let Some(reply_root_id) = updated_message.reply_root_id {
                threads::increment_thread_meta(
                    conn,
                    updated_message.chat_id,
                    reply_root_id,
                    updated_message.created_at,
                )?;
                diesel::update(messages::table.filter(m_dsl::id.eq(reply_root_id)))
                    .set(m_dsl::has_thread.eq(true))
                    .execute(conn)?;
            }
        }

        Ok(updated_message)
    })
}
