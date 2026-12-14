pub mod codec;
mod metrics;
pub use metrics::AudioTranscodeMetrics;

use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use dashmap::DashSet;
use futures::future::FutureExt;
use tokio::sync::mpsc;
use tracing::{debug, error, info, warn};

use crate::features::messages::audio::AudioMessages;
use crate::services::worker::panic_payload_message;

const CHANNEL_BUFFER: usize = 64;
const WORKER_RESTART_DELAY: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy)]
struct AudioTranscodeJob {
    message_id: i64,
}

enum EnqueueResult {
    Queued,
    AlreadyScheduled,
    Full,
}

pub struct AudioTranscodeService {
    job_tx: mpsc::Sender<AudioTranscodeJob>,
    scheduled: DashSet<i64>,
    processing: Mutex<Option<i64>>,
}

pub struct AudioTranscodeWorker {
    rx: mpsc::Receiver<AudioTranscodeJob>,
    service: Weak<AudioTranscodeService>,
}

impl AudioTranscodeService {
    /// The sender belongs to the message producers. Only the composition root
    /// can start the single consumer, and dropping it leaves rows pending.
    pub fn channel() -> (Arc<Self>, AudioTranscodeWorker) {
        let (job_tx, rx) = mpsc::channel(CHANNEL_BUFFER);
        let service = Arc::new(Self {
            job_tx,
            scheduled: DashSet::new(),
            processing: Mutex::new(None),
        });
        let worker = AudioTranscodeWorker {
            rx,
            service: Arc::downgrade(&service),
        };
        (service, worker)
    }

    pub fn enqueue_message(&self, message_id: i64) {
        let _ = self.enqueue(message_id);
    }

    fn enqueue(&self, message_id: i64) -> EnqueueResult {
        if !self.try_schedule(message_id) {
            return EnqueueResult::AlreadyScheduled;
        }

        let job = AudioTranscodeJob { message_id };
        if let Err(err) = self.job_tx.try_send(job) {
            self.scheduled.remove(&message_id);
            match err {
                mpsc::error::TrySendError::Full(_) => warn!(
                    message_id,
                    error = %err,
                    "audio transcode queue full, leaving message pending"
                ),
                mpsc::error::TrySendError::Closed(_) => error!(
                    message_id,
                    "audio transcode service not started; leaving message pending"
                ),
            }
            EnqueueResult::Full
        } else {
            debug!(message_id, "audio transcode job queued");
            EnqueueResult::Queued
        }
    }

    fn try_schedule(&self, message_id: i64) -> bool {
        if self.scheduled.contains(&message_id) {
            return false;
        }
        if self
            .processing
            .lock()
            .expect("audio processing mutex poisoned")
            .as_ref()
            == Some(&message_id)
        {
            return false;
        }
        self.scheduled.insert(message_id)
    }

    fn start_processing(&self, message_id: i64) {
        *self
            .processing
            .lock()
            .expect("audio processing mutex poisoned") = Some(message_id);
    }

    fn finish_processing(&self, message_id: i64) {
        let mut processing = self
            .processing
            .lock()
            .expect("audio processing mutex poisoned");
        if processing.as_ref() == Some(&message_id) {
            *processing = None;
        }
        self.scheduled.remove(&message_id);
    }

    fn clear_processing_after_panic(&self) {
        if let Some(message_id) = self
            .processing
            .lock()
            .expect("audio processing mutex poisoned")
            .take()
        {
            self.scheduled.remove(&message_id);
        }
    }
}

impl AudioTranscodeWorker {
    pub fn start(self, messages: AudioMessages) {
        tokio::spawn(self.supervise(Arc::new(messages)));
    }

    /// Keep queued work across panics and let the backlog reschedule the interrupted row.
    async fn supervise(mut self, messages: Arc<AudioMessages>) {
        loop {
            let worker_result = std::panic::AssertUnwindSafe(self.run(&messages))
                .catch_unwind()
                .await;

            match worker_result {
                Ok(()) => {
                    info!("Audio transcode worker stopped (channel closed)");
                    return;
                }
                Err(payload) => {
                    if let Some(service) = self.service.upgrade() {
                        service.clear_processing_after_panic();
                    }
                    let panic_message = panic_payload_message(payload.as_ref());
                    error!(
                        "Audio transcode worker panicked; restarting in {}s: {}",
                        WORKER_RESTART_DELAY.as_secs(),
                        panic_message
                    );
                    tokio::time::sleep(WORKER_RESTART_DELAY).await;
                }
            }
        }
    }

    /// Refill before each receive, without retaining a sender while the worker is idle.
    async fn run(&mut self, messages: &Arc<AudioMessages>) {
        info!("Audio transcode worker started");

        loop {
            let Some(service) = self.service.upgrade() else {
                return;
            };
            let backlog = messages.clone();
            tokio::task::spawn_blocking(move || {
                for message_id in backlog.pending_ids() {
                    if matches!(service.enqueue(message_id), EnqueueResult::Full) {
                        break;
                    }
                }
            })
            .await
            .expect("audio backlog refill task failed");

            let Some(job) = self.rx.recv().await else {
                return;
            };
            let Some(service) = self.service.upgrade() else {
                return;
            };
            service.start_processing(job.message_id);
            debug!(
                message_id = job.message_id,
                "audio transcode processing started"
            );
            let started_at = Instant::now();

            // The single worker performs synchronous pool checkout and row/advisory
            // lock waits. Keep them off executor threads, including during publication.
            let runtime = tokio::runtime::Handle::current();
            let messages = messages.clone();
            let result = tokio::task::spawn_blocking(move || {
                runtime.block_on(messages.process_message(job.message_id))
            })
            .await
            .expect("audio processing task failed");
            if let Err(err) = result {
                warn!(
                    message_id = job.message_id,
                    elapsed_ms = started_at.elapsed().as_millis() as u64,
                    ?err,
                    "audio transcode processing failed"
                );
            }

            service.finish_processing(job.message_id);
        }
    }
}
