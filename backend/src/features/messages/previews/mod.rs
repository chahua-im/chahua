use std::sync::Arc;

use chrono::{DateTime, Utc};
use diesel::{prelude::*, PgConnection};

use crate::{
    features::{
        identity::avatars::AvatarService,
        media::{
            link_previews::{
                dto::{LinkPreviewStatus, StoredLinkPreview},
                LinkPreviewJob,
            },
            storage::MediaStore,
        },
        messages::core::attach_metadata,
    },
    models::Message,
    schema::{group_membership, messages::dsl},
    services::{events::ServerWsMessage, ws_registry::ConnectionRegistry},
    state::DbPool,
};

pub struct PreviewPublisher {
    db: DbPool,
    media: MediaStore,
    avatars: Arc<AvatarService>,
    registry: Arc<ConnectionRegistry>,
}

impl PreviewPublisher {
    pub fn new(
        db: DbPool,
        media: MediaStore,
        avatars: Arc<AvatarService>,
        registry: Arc<ConnectionRegistry>,
    ) -> Self {
        Self {
            db,
            media,
            avatars,
            registry,
        }
    }

    /// Commit only the targeted edit. A successful commit transfers ownership of
    /// uploaded images even if hydration or the final broadcast subsequently fails.
    pub(in crate::features) async fn publish(
        self: &Arc<Self>,
        job: LinkPreviewJob,
        completed: Vec<StoredLinkPreview>,
    ) -> bool {
        let publisher = self.clone();
        let runtime = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || publisher.commit(&runtime, job, &completed))
            .await
            .unwrap_or(false)
    }

    /// Diesel work and async hydration stay on the blocking pool. No DB connection
    /// is acquired until the media worker has completed all external requests.
    fn commit(
        &self,
        runtime: &tokio::runtime::Handle,
        job: LinkPreviewJob,
        completed: &[StoredLinkPreview],
    ) -> bool {
        let Ok(mut conn) = self.db.get() else {
            tracing::warn!(
                message_id = job.message_id,
                "link preview database unavailable"
            );
            return false;
        };
        let result = finalize_metadata(
            &mut conn,
            job.message_id,
            job.chat_id,
            job.expected_updated_at,
            job.expires_at,
            completed,
        );
        let message = match result {
            Ok(Some(message)) => message,
            Ok(None) => return false,
            Err(_) => {
                tracing::warn!(message_id = job.message_id, "link preview commit failed");
                return false;
            }
        };
        if message.is_published {
            let uid = message.sender_uid;
            let response = match runtime.block_on(attach_metadata(
                &mut conn,
                vec![message.clone()],
                &self.media,
                &self.avatars,
                uid,
            )) {
                Ok(response) => response,
                Err(error) => {
                    tracing::warn!(
                        message_id = job.message_id,
                        ?error,
                        "failed to hydrate link preview for broadcast"
                    );
                    return true;
                }
            };
            let recipients = group_membership::table
                .filter(group_membership::chat_id.eq(job.chat_id))
                .select(group_membership::uid)
                .load::<i32>(&mut conn);
            if let (Some(response), Ok(recipients)) = (response.into_iter().next(), recipients) {
                if let Err(error) = with_current_preview(&mut conn, &message, || {
                    self.registry.broadcast_to_uids(
                        &recipients,
                        Arc::new(ServerWsMessage::MessageUpdated(response)),
                    );
                }) {
                    tracing::warn!(
                        message_id = job.message_id,
                        ?error,
                        "link preview broadcast check failed"
                    );
                }
            }
        }
        true
    }
}

/// Enrichment changes only metadata; nullable edit versions match with PostgreSQL
/// null-safe equality. The row lock keeps unrelated JSON keys intact.
fn finalize_metadata(
    conn: &mut PgConnection,
    message_id: i64,
    chat_id: i64,
    expected_updated_at: Option<DateTime<Utc>>,
    expires_at: DateTime<Utc>,
    completed: &[StoredLinkPreview],
) -> QueryResult<Option<Message>> {
    conn.transaction(|conn| {
        let current = dsl::messages
            .filter(dsl::id.eq(message_id))
            .filter(dsl::chat_id.eq(chat_id))
            .for_update()
            .select(Message::as_select())
            .first::<Message>(conn)
            .optional()?;
        let Some(current) = current else {
            return Ok(None);
        };
        if Utc::now() >= expires_at {
            return Ok(None);
        }
        let mut metadata = current.metadata.unwrap_or_else(|| serde_json::json!({}));
        let Some(object) = metadata.as_object_mut() else {
            return Ok(None);
        };
        let Some(previews) = object.get("linkPreviews") else {
            return Ok(None);
        };
        let Ok(mut previews) =
            <Vec<StoredLinkPreview> as serde::Deserialize>::deserialize(previews)
        else {
            return Ok(None);
        };
        for preview in &mut previews {
            if preview.status == LinkPreviewStatus::Disabled {
                continue;
            }
            if let Some(result) = completed.iter().find(|result| result.url == preview.url) {
                merge_completed(preview, result);
            }
        }
        let merged = serde_json::to_value(previews).expect("preview metadata is serializable");
        if object.get("linkPreviews") == Some(&merged) {
            return Ok(None);
        }
        object.insert("linkPreviews".into(), merged);
        diesel::update(
            dsl::messages
                .filter(dsl::id.eq(message_id))
                .filter(dsl::chat_id.eq(chat_id))
                .filter(dsl::deleted_at.is_null())
                .filter(dsl::updated_at.is_not_distinct_from(expected_updated_at)),
        )
        .set(dsl::metadata.eq(Some(metadata)))
        .returning(Message::as_returning())
        .get_result(conn)
        .optional()
    })
}

/// Queue the hydrated preview while a concurrent edit or recall is blocked.
/// Hydration must finish before taking this lock.
fn with_current_preview(
    conn: &mut PgConnection,
    snapshot: &Message,
    publish: impl FnOnce(),
) -> QueryResult<()> {
    conn.transaction(|conn| {
        let current = dsl::messages
            .find(snapshot.id)
            .filter(dsl::deleted_at.is_null())
            .filter(dsl::is_published)
            .filter(dsl::updated_at.is_not_distinct_from(snapshot.updated_at))
            .filter(dsl::metadata.is_not_distinct_from(snapshot.metadata.as_ref()))
            .for_share()
            .select(dsl::id)
            .first::<i64>(conn)
            .optional()?;
        if current.is_some() {
            publish();
        }
        Ok(())
    })
}

// Image-only work completes the preview without replacing its already acquired text.
fn merge_completed(preview: &mut StoredLinkPreview, result: &StoredLinkPreview) {
    if preview.status == LinkPreviewStatus::Ready
        || (preview.title.is_some() && result.title.is_none())
    {
        if preview.status == LinkPreviewStatus::Pending {
            preview.status = result.status;
            preview.expires_at = result.expires_at;
        }
        if result.image.is_some() {
            preview.image = result.image.clone();
        }
    } else {
        *preview = result.clone();
    }
}

/// PostgreSQL stores microseconds; each edit must supersede even a regressed clock.
pub fn next_edit_timestamp(now: DateTime<Utc>, previous: Option<DateTime<Utc>>) -> DateTime<Utc> {
    let now =
        DateTime::from_timestamp_micros(now.timestamp_micros()).expect("UTC timestamp in range");
    previous.map_or(now, |previous| {
        now.max(previous + chrono::Duration::microseconds(1))
    })
}

#[cfg(test)]
mod tests;
