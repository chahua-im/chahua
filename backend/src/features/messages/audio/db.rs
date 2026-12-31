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
pub(super) async fn publish(
    id_gen: &crate::utils::ids::IdGen,
    conn: &mut PgConnection,
    message: &Message,
    outcome: &AudioPublishOutcome,
) -> Result<Option<(Message, Option<Message>)>, AppError> {
    let was_published = message.is_published;
    let mut transaction = crate::utils::transaction::AsyncTransaction::begin(conn)?;
    let conn = transaction.connection();
    let result = async {
        use crate::schema::attachments::dsl as a_dsl;
        use crate::schema::messages::dsl as m_dsl;

        // First publication participates in the same ordering as an append.
        let root = if !was_published {
            speaking::lock_chat(conn, message.chat_id, false)?;
            message
                .reply_root_id
                .map(|id| threads::activity::lock_root(conn, message.chat_id, id))
                .transpose()?
        } else {
            None
        };
        // Claim the transition atomically before swapping the attachment. A stale
        // job must never publish twice or overwrite a completed transcode.
        let Some(updated_message) = diesel::update(
            messages::table
                .find(message.id)
                .filter(m_dsl::deleted_at.is_null())
                .filter(m_dsl::is_published.eq(was_published))
                .filter(m_dsl::transcode_status.eq(&message.transcode_status)),
        )
        .set((
            m_dsl::is_published.eq(true),
            m_dsl::transcode_status.eq(match outcome {
                AudioPublishOutcome::Done { .. } => TranscodeStatus::Done,
                AudioPublishOutcome::Failed => TranscodeStatus::Failed,
            }),
        ))
        .returning(Message::as_returning())
        .get_result(conn)
        .optional()?
        else {
            return Ok(None);
        };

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

        if !was_published && updated_message.reply_root_id.is_none() {
            recalculate_group_last_message(conn, updated_message.chat_id, None)?;
        }

        let notice = match root {
            Some(root) => threads::publish_reply(conn, &updated_message, root, id_gen).await?,
            _ => None,
        };
        Ok(Some((updated_message, notice)))
    }
    .await;
    transaction.finish(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{models::SystemMessageKind, utils::ids};
    use diesel::connection::SimpleConnection;

    #[tokio::test]
    async fn stale_audio_job_cannot_publish_a_second_reply_or_notice() {
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.begin_test_transaction().unwrap();
        conn.batch_execute("INSERT INTO groups(id,name) VALUES (9876121000,'notice-audio');
            INSERT INTO messages(id,chat_id,client_generated_id,sender_uid,created_at,message_type)
            VALUES(9876121001,9876121000,'notice-audio-root',1,now()-interval '3 days','text');
            INSERT INTO messages(id,chat_id,client_generated_id,sender_uid,created_at,message_type,reply_root_id,is_published,transcode_status)
            VALUES(9876121002,9876121000,'notice-audio-reply',2,now(),'audio',9876121001,false,'pending');").unwrap();
        let source = messages::table
            .find(9876121002i64)
            .select(Message::as_select())
            .first(&mut conn)
            .unwrap();
        let generator = ids::new_generator(0);
        let outcome = AudioPublishOutcome::Failed;
        let (published, notice) = publish(&generator, &mut conn, &source, &outcome)
            .await
            .unwrap()
            .unwrap();
        assert!(published.is_published);
        assert_eq!(
            notice.unwrap().system_kind,
            Some(SystemMessageKind::ThreadStarted)
        );
        assert!(publish(&generator, &mut conn, &source, &outcome)
            .await
            .unwrap()
            .is_none());
    }
}
