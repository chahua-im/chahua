mod api;
mod chat;
mod pool;
pub mod queries;

pub use api::{ApiMetrics, ApiStages};

use prometheus::{Encoder, Registry, TextEncoder};
use std::sync::Arc;

use self::chat::ChatMetrics;
use crate::features::identity::avatars::AvatarMetrics;
use crate::features::inbox::search::ChatSearchMetrics;
use crate::features::media::audio_transcode::AudioTranscodeMetrics;
use crate::features::messages::message_search::MessageSearchMetrics;
use crate::features::notifications::push::PushMetrics;
use crate::features::presence::client_tracking::ClientTrackingMetrics;
use crate::features::presence::snapshot::PresenceMetrics;
use crate::services::background::BackgroundMetrics;
use crate::services::ws_registry::WsMetrics;

#[derive(Clone)]
pub struct Metrics {
    registry: Registry,
    pub api: Arc<ApiMetrics>,
    pub chat: Arc<ChatMetrics>,
    pub ws: Arc<WsMetrics>,
    pub presence: Arc<PresenceMetrics>,
    pub push: Arc<PushMetrics>,
    pub avatars: Arc<AvatarMetrics>,
    pub client_tracking: Arc<ClientTrackingMetrics>,
    pub message_search: Arc<MessageSearchMetrics>,
    pub chat_search: Arc<ChatSearchMetrics>,
    pub background: Arc<BackgroundMetrics>,
    pub audio_transcode: Arc<AudioTranscodeMetrics>,
    pub queries: Arc<queries::QueryMetrics>,
}

impl Metrics {
    pub fn new() -> Self {
        let registry = Registry::new();
        #[cfg(target_os = "linux")]
        registry
            .register(Box::new(
                prometheus::process_collector::ProcessCollector::for_self(),
            ))
            .expect("process collector registration should succeed");
        Self {
            api: Arc::new(ApiMetrics::new(&registry)),
            chat: Arc::new(ChatMetrics::new(&registry)),
            ws: Arc::new(WsMetrics::new(&registry)),
            presence: Arc::new(PresenceMetrics::new(&registry)),
            push: Arc::new(PushMetrics::new(&registry)),
            avatars: Arc::new(AvatarMetrics::new(&registry)),
            client_tracking: Arc::new(ClientTrackingMetrics::new(&registry)),
            message_search: Arc::new(MessageSearchMetrics::new(&registry)),
            chat_search: Arc::new(ChatSearchMetrics::new(&registry)),
            background: Arc::new(BackgroundMetrics::new(&registry)),
            audio_transcode: Arc::new(AudioTranscodeMetrics::new(&registry)),
            queries: Arc::new(queries::QueryMetrics::new(&registry)),
            registry,
        }
    }

    pub fn pool_events(&self) -> pool::PoolEvents {
        pool::PoolEvents::new(&self.registry)
    }

    pub fn register_pool_state(&self, pool: crate::state::DbPool) {
        pool::register_pool_state(&self.registry, pool);
    }

    pub fn render(&self) -> Result<String, prometheus::Error> {
        encode(&self.registry)
    }
}

pub fn encode(registry: &Registry) -> Result<String, prometheus::Error> {
    let metric_families = registry.gather();
    let mut output = Vec::new();
    TextEncoder::new().encode(&metric_families, &mut output)?;
    String::from_utf8(output).map_err(|err| prometheus::Error::Msg(err.utf8_error().to_string()))
}
