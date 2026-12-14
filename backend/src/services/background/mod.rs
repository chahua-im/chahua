mod metrics;
pub use metrics::BackgroundMetrics;

use std::sync::Arc;
use std::time::Duration;

use diesel::r2d2::{ConnectionManager, Pool};
use diesel::PgConnection;
use futures::future::FutureExt;
use tokio::sync::mpsc;
use tracing::{error, info, warn};

use crate::features::messages::bulk_delete::{process_bulk_delete, BulkDeleteJob};
use crate::features::messages::message_search::MessageSearchService;
use crate::services::ws_registry::ConnectionRegistry;

const CHANNEL_BUFFER: usize = 64;
const WORKER_RESTART_DELAY: Duration = Duration::from_secs(1);

// ---------------------------------------------------------------------------
// Job definitions
// ---------------------------------------------------------------------------

/// A background job that can be enqueued for async processing.
pub(crate) enum BackgroundJob {
    /// Soft-delete messages from a removed member, in batches.
    BulkDeleteMessages(BulkDeleteJob),
}

impl BackgroundJob {
    /// Label used for metrics.
    fn kind(&self) -> &'static str {
        match self {
            BackgroundJob::BulkDeleteMessages(_) => "bulk_delete_messages",
        }
    }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

pub struct BackgroundService {
    job_tx: mpsc::Sender<BackgroundJob>,
}

impl BackgroundService {
    pub fn start(
        db: Pool<ConnectionManager<PgConnection>>,
        ws_registry: Arc<ConnectionRegistry>,
        metrics: Arc<BackgroundMetrics>,
        message_search: Option<Arc<MessageSearchService>>,
    ) -> Arc<Self> {
        let (tx, rx) = mpsc::channel(CHANNEL_BUFFER);

        let service = Arc::new(Self { job_tx: tx });

        tokio::spawn(async move {
            supervise_worker(rx, db, ws_registry, metrics, message_search).await;
        });

        service
    }

    /// Enqueue a background job. Non-blocking; logs a warning if the channel is full.
    pub(crate) fn enqueue(&self, job: BackgroundJob) {
        if let Err(e) = self.job_tx.try_send(job) {
            warn!("Background job channel full, dropping job: {}", e);
        }
    }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/// Supervisor loop: catches panics from the worker and restarts it.
async fn supervise_worker(
    mut rx: mpsc::Receiver<BackgroundJob>,
    db: Pool<ConnectionManager<PgConnection>>,
    ws_registry: Arc<ConnectionRegistry>,
    metrics: Arc<BackgroundMetrics>,
    message_search: Option<Arc<MessageSearchService>>,
) {
    loop {
        let worker_result = std::panic::AssertUnwindSafe(run_worker(
            &mut rx,
            &db,
            &ws_registry,
            &metrics,
            &message_search,
        ))
        .catch_unwind()
        .await;

        match worker_result {
            Ok(()) => {
                info!("Background worker stopped (channel closed)");
                return;
            }
            Err(payload) => {
                let panic_message = super::worker::panic_payload_message(payload.as_ref());
                error!(
                    "Background worker panicked; restarting in {}s: {}",
                    WORKER_RESTART_DELAY.as_secs(),
                    panic_message
                );
                tokio::time::sleep(WORKER_RESTART_DELAY).await;
            }
        }
    }
}

/// Main worker loop: pulls jobs from the channel and dispatches them.
async fn run_worker(
    rx: &mut mpsc::Receiver<BackgroundJob>,
    db: &Pool<ConnectionManager<PgConnection>>,
    ws_registry: &Arc<ConnectionRegistry>,
    metrics: &Arc<BackgroundMetrics>,
    message_search: &Option<Arc<MessageSearchService>>,
) {
    while let Some(job) = rx.recv().await {
        let job_kind = job.kind();
        let started_at = std::time::Instant::now();

        let result = match job {
            BackgroundJob::BulkDeleteMessages(deletion) => {
                process_bulk_delete(deletion, db, ws_registry, message_search)
            }
        };

        let duration = started_at.elapsed().as_secs_f64();
        match &result {
            Ok(()) => {
                metrics.record_job(job_kind, "success", duration);
            }
            Err(e) => {
                metrics.record_job(job_kind, "failure", duration);
                error!(job_kind, "Background job failed: {}", e);
            }
        }
    }
}
