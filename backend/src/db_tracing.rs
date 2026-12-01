use diesel::connection::{Instrumentation, InstrumentationEvent};
use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};

static SLOW_QUERY_THRESHOLD: OnceLock<Duration> = OnceLock::new();

pub struct TracingInstrumentation {
    query_start: Option<Instant>,
    slow_query_threshold: Duration,
}

impl TracingInstrumentation {
    fn new(slow_query_threshold: Duration) -> Self {
        Self {
            query_start: None,
            slow_query_threshold,
        }
    }
}

impl Instrumentation for TracingInstrumentation {
    fn on_connection_event(&mut self, event: InstrumentationEvent<'_>) {
        match event {
            InstrumentationEvent::StartQuery { query, .. } => {
                self.query_start = Some(Instant::now());
                tracing::trace!(sql = %query, "db query");
            }
            InstrumentationEvent::FinishQuery {
                query,
                error: Some(err),
                ..
            } => {
                let elapsed_ms = self.query_start.take().map(|s| s.elapsed().as_millis());
                tracing::error!(sql = %query, error = %err, elapsed_ms = ?elapsed_ms, "db query failed");
            }
            InstrumentationEvent::FinishQuery { query, .. } => {
                if let Some(elapsed) = self.query_start.take().map(|s| s.elapsed()) {
                    if elapsed >= self.slow_query_threshold {
                        let ms = elapsed.as_millis();
                        tracing::warn!(sql = %query, elapsed_ms = ms, "slow query");
                    }
                }
            }
            _ => {}
        }
    }
}

/// Call once at startup to configure slow-query logging for new connections.
pub fn install(slow_query_threshold: Duration) {
    SLOW_QUERY_THRESHOLD
        .set(slow_query_threshold)
        .expect("slow query threshold already configured");
    diesel::connection::set_default_instrumentation(|| {
        Some(Box::new(TracingInstrumentation::new(
            *SLOW_QUERY_THRESHOLD
                .get()
                .expect("slow query threshold must be configured before connecting"),
        )))
    })
    .expect("failed to set diesel instrumentation");
}
