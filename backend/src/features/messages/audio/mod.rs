mod db;

use std::sync::Arc;
use std::time::Instant;

use diesel::prelude::*;

use super::core::{attach_metadata, build_message_side_effects};
use super::dto::MessageResponse;
use super::message_search::MessageSearchService;
use super::threads;
use crate::errors::AppError;
use crate::features::identity::avatars::AvatarService;
use crate::features::media::{
    audio_transcode::{
        codec::{is_canonical_attachment, transcode_attachment, TranscodedAttachment},
        AudioTranscodeMetrics,
    },
    storage::MediaStore,
};
use crate::features::notifications::push::PushService;
use crate::models::{Attachment, Message, MessageType, TranscodeStatus};
use crate::schema::messages;
use crate::services::events::ServerWsMessage;
use crate::services::ws_registry::ConnectionRegistry;
use crate::state::DbPool;

use crate::utils::ids::IdGen;
pub struct AudioMessages {
    id_gen: Arc<IdGen>,
    db: DbPool,
    media: MediaStore,
    avatars: Arc<AvatarService>,
    ws_registry: Arc<ConnectionRegistry>,
    push_service: Arc<PushService>,
    message_search: Option<Arc<MessageSearchService>>,
    metrics: Arc<AudioTranscodeMetrics>,
}

impl AudioMessages {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id_gen: Arc<IdGen>,
        db: DbPool,
        media: MediaStore,
        avatars: Arc<AvatarService>,
        ws_registry: Arc<ConnectionRegistry>,
        push_service: Arc<PushService>,
        message_search: Option<Arc<MessageSearchService>>,
        metrics: Arc<AudioTranscodeMetrics>,
    ) -> Self {
        Self {
            id_gen,
            db,
            media,
            avatars,
            ws_registry,
            push_service,
            message_search,
            metrics,
        }
    }

    /// Processes one pending audio row on the worker's blocking thread. No DB
    /// connection is held while transcoding. A failed conversion still publishes
    /// the original; a successful swap deletes the source only after commit.
    pub(in crate::features) async fn process_message(
        &self,
        message_id: i64,
    ) -> Result<(), AppError> {
        let started_at = Instant::now();
        let (message, current_attachment) = {
            let conn = &mut self.db.get()?;
            let message: Message = messages::table
                .filter(messages::id.eq(message_id))
                .select(Message::as_select())
                .first(conn)
                .optional()?
                .ok_or(AppError::NotFound("Message not found"))?;
            let current_attachment = db::load_primary_attachment(conn, message.id)?;
            (message, current_attachment)
        };

        if message.deleted_at.is_some() || message.message_type != MessageType::Audio {
            return Ok(());
        }
        if matches!(
            message.transcode_status,
            TranscodeStatus::Done | TranscodeStatus::Failed
        ) {
            return Ok(());
        }

        let was_published = message.is_published;
        if let Some(attachment) = &current_attachment {
            self.metrics.record_source(&attachment.kind);
        }
        let mut metric_guard = AudioTranscodeMetricGuard::new(&self.metrics, started_at);

        let outcome = match &current_attachment {
            Some(attachment) if is_canonical_attachment(attachment) => AudioPublishOutcome::Done {
                swap_attachment: None,
            },
            Some(attachment) => match transcode_attachment(&self.media, attachment).await {
                Ok(new_attachment) => AudioPublishOutcome::Done {
                    swap_attachment: Some(new_attachment),
                },
                Err(err) => {
                    tracing::warn!(message_id, attachment_id = attachment.id, error = %err, "audio transcode failed, publishing original attachment");
                    AudioPublishOutcome::Failed
                }
            },
            None => {
                tracing::warn!(
                    message_id,
                    "audio message has no attachment, publishing original state"
                );
                AudioPublishOutcome::Failed
            }
        };

        let publication = {
            let conn = &mut self.db.get()?;
            db::publish(&self.id_gen, conn, &message, &outcome).await?
        };
        let Some((updated_message, notice)) = publication else {
            // The transcoder uploaded under a unique key, unused after losing this race.
            if let AudioPublishOutcome::Done {
                swap_attachment: Some(unused),
            } = &outcome
            {
                self.media.delete_object(&unused.external_reference).await;
            }
            metric_guard.finish(None);
            return Ok(());
        };
        if let Some(search) = &self.message_search {
            search.index_messages(vec![updated_message.id]);
        }
        if let (
            Some(previous),
            AudioPublishOutcome::Done {
                swap_attachment: Some(canonical),
            },
        ) = (&current_attachment, &outcome)
        {
            self.media.delete_object(&previous.external_reference).await;
            tracing::debug!(
                attachment_id = canonical.id,
                "replaced source audio object with canonical object"
            );
        }

        let mut responses = {
            let conn = &mut self.db.get()?;
            attach_metadata(
                conn,
                std::iter::once(updated_message).chain(notice).collect(),
                &self.media,
                &self.avatars,
                message.sender_uid,
            )
            .await?
            .into_iter()
        };
        let response = responses
            .next()
            .ok_or(AppError::Internal("Failed to build message response"))?;

        if was_published {
            if matches!(
                &outcome,
                AudioPublishOutcome::Done {
                    swap_attachment: Some(_)
                }
            ) {
                self.broadcast_message_update(response);
            }
        } else {
            self.broadcast_first_publication(&message, &response, responses.next())
                .await?;
        }
        metric_guard.finish(outcome.metrics_label());
        log_audio_transcode_job(
            &message,
            current_attachment.as_ref(),
            &outcome,
            started_at.elapsed(),
        );

        Ok(())
    }

    /// Send the append and push first, then refresh the root and thread subscribers.
    async fn broadcast_first_publication(
        &self,
        message: &Message,
        response: &MessageResponse,
        notice: Option<MessageResponse>,
    ) -> Result<(), AppError> {
        let conn = &mut self.db.get()?;
        let mut side_effects = build_message_side_effects(
            conn,
            response,
            message.sender_uid,
            message.chat_id,
            true,
            message.forwarded_from_message_id.is_none(),
        )?;
        side_effects.thread_notice = notice.map(|msg| Arc::new(ServerWsMessage::Message(msg)));
        let thread = response
            .reply_root_id
            .map(|id| (id, side_effects.broadcast_uids.clone()));
        side_effects.fire(&self.ws_registry, &self.push_service);

        if let Some((thread_root_id, member_uids)) = thread {
            if let Some(root_msg) = messages::table
                .filter(messages::id.eq(thread_root_id))
                .filter(messages::deleted_at.is_null())
                .filter(messages::is_published.eq(true))
                .select(Message::as_select())
                .first(conn)
                .optional()?
            {
                let root_response = attach_metadata(
                    conn,
                    vec![root_msg],
                    &self.media,
                    &self.avatars,
                    message.sender_uid,
                )
                .await?
                .into_iter()
                .next()
                .ok_or(AppError::Internal("Failed to build thread root response"))?;
                let ws_msg = Arc::new(ServerWsMessage::MessageUpdated(root_response));
                self.ws_registry.broadcast_to_uids(&member_uids, ws_msg);
            }

            if let Err(err) = threads::broadcast_thread_update_to_subscribers(
                conn,
                &self.ws_registry,
                message.chat_id,
                thread_root_id,
            ) {
                tracing::warn!(
                    chat_id = message.chat_id,
                    thread_root_id,
                    ?err,
                    "failed to broadcast thread update after audio publish"
                );
            }
        }
        Ok(())
    }

    /// A replacement on a previously published message is only an update, not an append.
    fn broadcast_message_update(&self, response: MessageResponse) {
        let mut conn = match self.db.get() {
            Ok(conn) => conn,
            Err(err) => {
                tracing::error!(
                    ?err,
                    message_id = response.id,
                    "failed to acquire db connection for message update broadcast"
                );
                return;
            }
        };
        let conn = &mut *conn;
        let member_uids: Vec<i32> = match crate::schema::group_membership::table
            .filter(crate::schema::group_membership::chat_id.eq(response.chat_id))
            .select(crate::schema::group_membership::uid)
            .load(conn)
        {
            Ok(uids) => uids,
            Err(err) => {
                tracing::error!(
                    ?err,
                    message_id = response.id,
                    "failed to load member uids for message update broadcast"
                );
                return;
            }
        };
        let ws_msg = Arc::new(ServerWsMessage::MessageUpdated(response));
        self.ws_registry.broadcast_to_uids(&member_uids, ws_msg);
    }
}

enum AudioPublishOutcome {
    Done {
        swap_attachment: Option<TranscodedAttachment>,
    },
    Failed,
}

impl AudioPublishOutcome {
    fn metrics_label(&self) -> Option<&'static str> {
        match self {
            Self::Done {
                swap_attachment: Some(_),
            } => Some("success"),
            Self::Done {
                swap_attachment: None,
            } => None,
            Self::Failed => Some("failure"),
        }
    }
}

fn log_audio_transcode_job(
    message: &Message,
    input_attachment: Option<&Attachment>,
    outcome: &AudioPublishOutcome,
    elapsed: std::time::Duration,
) {
    let action = match outcome {
        AudioPublishOutcome::Done {
            swap_attachment: Some(_),
        } => "transcoded",
        AudioPublishOutcome::Done {
            swap_attachment: None,
        } => "already_canonical",
        AudioPublishOutcome::Failed => "published_original",
    };

    let input_attachment_id = input_attachment.map(|attachment| attachment.id);
    let input_kind = input_attachment
        .map(|attachment| attachment.kind.as_str())
        .unwrap_or("none");
    let input_file_name = input_attachment
        .map(|attachment| attachment.file_name.as_str())
        .unwrap_or("");
    let input_size = input_attachment
        .map(|attachment| attachment.size)
        .unwrap_or(0);

    let output_attachment_id = match outcome {
        AudioPublishOutcome::Done {
            swap_attachment: Some(new_attachment),
        } => Some(new_attachment.id),
        AudioPublishOutcome::Done {
            swap_attachment: None,
        }
        | AudioPublishOutcome::Failed => input_attachment_id,
    };
    let output_kind = match outcome {
        AudioPublishOutcome::Done {
            swap_attachment: Some(new_attachment),
        } => new_attachment.kind.as_str(),
        AudioPublishOutcome::Done {
            swap_attachment: None,
        }
        | AudioPublishOutcome::Failed => input_kind,
    };
    let output_file_name = match outcome {
        AudioPublishOutcome::Done {
            swap_attachment: Some(new_attachment),
        } => new_attachment.file_name.as_str(),
        AudioPublishOutcome::Done {
            swap_attachment: None,
        }
        | AudioPublishOutcome::Failed => input_file_name,
    };
    let output_size = match outcome {
        AudioPublishOutcome::Done {
            swap_attachment: Some(new_attachment),
        } => new_attachment.size,
        AudioPublishOutcome::Done {
            swap_attachment: None,
        }
        | AudioPublishOutcome::Failed => input_size,
    };

    tracing::debug!(
        message_id = message.id,
        chat_id = message.chat_id,
        reply_root_id = message.reply_root_id,
        was_published = message.is_published,
        action,
        input_attachment_id,
        input_kind,
        input_file_name,
        input_size,
        output_attachment_id,
        output_kind,
        output_file_name,
        output_size,
        duration_ms = elapsed.as_millis() as u64,
        "audio transcode job completed"
    );
}

struct AudioTranscodeMetricGuard<'a> {
    metrics: &'a AudioTranscodeMetrics,
    started_at: Instant,
    finished: bool,
}

impl<'a> AudioTranscodeMetricGuard<'a> {
    fn new(metrics: &'a AudioTranscodeMetrics, started_at: Instant) -> Self {
        Self {
            metrics,
            started_at,
            finished: false,
        }
    }

    fn finish(&mut self, result: Option<&'static str>) {
        self.finished = true;
        if let Some(result) = result {
            self.metrics
                .record_job(result, self.started_at.elapsed().as_secs_f64());
        }
    }
}

impl Drop for AudioTranscodeMetricGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.metrics
                .record_job("failure", self.started_at.elapsed().as_secs_f64());
        }
    }
}
