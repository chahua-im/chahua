use clap::{Parser, Subcommand};
use diesel::r2d2::ConnectionManager;
use diesel::PgConnection;
use diesel_migrations::{embed_migrations, EmbeddedMigrations, MigrationHarness};
use std::path::PathBuf;
use std::sync::Arc;
use tracing::info;
use tracing_subscriber::{fmt, layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};
use transport::http;

mod config;
mod constants;
mod db_tracing;
pub mod errors;
mod features;
mod metrics;
mod models;
mod schema;
mod serde_i64_string;
mod services;
mod startup;
mod state;
mod transport;
mod utils;

use config::{AppConfig, LogFormat};
use features::messages::message_search;
use state::DbPool;

pub use state::AppState;

const MIGRATIONS: EmbeddedMigrations = embed_migrations!("migrations");

#[tokio::main]
async fn main() {
    dotenvy::dotenv().ok();

    let cli = BackendCli::parse();
    if let Some(directory) = cli.export_api_schemas.as_deref() {
        if let Err(error) = transport::export_api_schemas(directory) {
            eprintln!("failed to export API schemas: {error}");
            std::process::exit(1);
        }
        return;
    }

    // Load TOML once, initialize logging, then resolve and validate runtime settings.
    let config = tokio::task::spawn_blocking(|| {
        let file = config::ConfigFile::from_env();
        let (format, filter) = file.logging_from_env();
        init_tracing(format, filter);
        AppConfig::from_env(file)
    })
    .await
    .expect("Failed to load application configuration");
    db_tracing::install(std::time::Duration::from_millis(
        config.database_slow_query_threshold_ms,
    ));
    let metrics = Arc::new(metrics::Metrics::new());

    let manager = ConnectionManager::<PgConnection>::new(&config.database_url);

    // TODO: consider deadpool for pool
    let pool = DbPool::builder()
        .max_size(config.database_pool_max_size)
        .event_handler(Box::new(metrics.pool_events()))
        .connection_customizer(Box::new(metrics::queries::QueryConnectionCustomizer::new(
            metrics.queries.clone(),
            config.discuz_schema.clone(),
        )))
        .build(manager)
        .expect("Failed to create pool");
    metrics.register_pool_state(pool.clone());

    {
        let mut conn = pool.get().expect("Failed to get connection for migrations");
        conn.run_pending_migrations(MIGRATIONS)
            .expect("Failed to run database migrations");
    }

    if let Some(BackendCommand::MessageSearchReindex { max_batch_size }) = cli.command {
        let Some(search_config) = config.message_search.clone() else {
            tracing::error!(
                "MEILI_URL/message_search.meili_url and MEILI_MASTER_KEY are required for reindex"
            );
            std::process::exit(1);
        };
        if let Err(err) = run_message_search_reindex(
            pool,
            metrics.message_search.clone(),
            search_config,
            max_batch_size,
        )
        .await
        {
            tracing::error!(?err, "message search reindex failed");
            std::process::exit(1);
        }
        return;
    }

    let push_config = config
        .push
        .clone()
        .expect("VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT must be set for the server");

    let message_search = build_message_search_service(
        config
            .message_search
            .as_ref()
            .filter(|_| config.message_search_enabled)
            .cloned(),
        metrics.message_search.clone(),
        pool.clone(),
    )
    .expect("Failed to initialize message search service");

    let media = build_media_store(&config).await;
    let (services, audio_worker, audio_messages) = startup::build_services(
        &config,
        pool.clone(),
        metrics,
        media,
        push_config,
        message_search,
    );
    let state = AppState(Arc::new(services));
    state
        .ws_registry
        .set_last_seen(state.client_tracking.last_seen.clone());
    let (activity_shutdown, shutdown_requested) = tokio::sync::oneshot::channel();
    let activity_worker = tokio::spawn(features::presence::client_tracking::run_activity_worker(
        state.client_tracking.clone(),
        shutdown_requested,
    ));
    audio_worker.start(audio_messages);
    state.stickers.start_shortcut_refresh();
    features::inbox::list_sync::start_pruning(pool.clone(), config.list_sync_retention_days);
    features::messages::message_sync::start_pruning(pool, config.message_sync_retention_hours);

    let registry = state.ws_registry.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            interval.tick().await;
            registry.prune_stale(services::ws_registry::STALE_CONNECTION_TIMEOUT_SECS);
        }
    });

    let metrics_app = http::metrics::router(state.metrics.clone());
    let app = http::router(state, config.server.cors_allowed_origins);

    info!(
        "Starting API server listening on {:?}",
        config.server.app_addr
    );
    let app_listener = tokio::net::TcpListener::bind(config.server.app_addr)
        .await
        .unwrap();

    info!(
        "Starting metrics server listening on {:?}",
        config.server.metrics_addr
    );
    let metrics_listener = tokio::net::TcpListener::bind(config.server.metrics_addr)
        .await
        .unwrap();

    let api_server = axum::serve(app_listener, app);
    let metrics_server = axum::serve(metrics_listener, metrics_app);

    let result = tokio::select! {
        result = api_server => result,
        result = metrics_server => result,
        _ = shutdown_signal() => Ok(()),
    };
    let _ = activity_shutdown.send(());
    activity_worker.await.expect("activity worker failed");
    result.unwrap();
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .expect("install termination signal handler");
        tokio::select! {
            result = tokio::signal::ctrl_c() => result.expect("install interrupt signal handler"),
            _ = terminate.recv() => {},
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c()
        .await
        .expect("install interrupt signal handler");
}

async fn build_media_store(config: &AppConfig) -> crate::features::media::storage::MediaStore {
    let mut loader = aws_config::defaults(aws_config::BehaviorVersion::latest());
    if let Some(region) = config.aws_region.as_ref() {
        loader = loader.region(aws_config::Region::new(region.clone()));
    }
    let aws_config = loader.load().await;
    let mut s3_config_builder = aws_sdk_s3::config::Builder::from(&aws_config);

    if let Some(endpoint) = config.media.endpoint_url.as_deref() {
        s3_config_builder = s3_config_builder
            .endpoint_url(endpoint)
            .force_path_style(true);
    }

    crate::features::media::storage::MediaStore::new(
        aws_sdk_s3::Client::from_conf(s3_config_builder.build()),
        config.media.clone(),
    )
}

#[derive(Parser)]
#[command(
    about = "Chahua chat backend",
    version,
    args_conflicts_with_subcommands = true
)]
struct BackendCli {
    /// Write OpenAPI and OpenRPC schemas to DIRECTORY and exit.
    #[arg(long, value_name = "DIRECTORY")]
    export_api_schemas: Option<PathBuf>,

    #[command(subcommand)]
    command: Option<BackendCommand>,
}

#[derive(Subcommand)]
enum BackendCommand {
    /// Backfill the configured Meilisearch index in place, then exit.
    MessageSearchReindex {
        /// Maximum documents per batch. Upserts split sooner at 64 MiB of serialized data.
        #[arg(long, default_value_t = 1000, value_parser = clap::value_parser!(u32).range(1..=10_000))]
        max_batch_size: u32,
    },
}

fn build_message_search_service(
    config: Option<message_search::MessageSearchConfig>,
    metrics: Arc<message_search::MessageSearchMetrics>,
    pool: DbPool,
) -> Result<Option<Arc<message_search::MessageSearchService>>, message_search::MessageSearchError> {
    let Some(config) = config else {
        info!("Message search disabled");
        return Ok(None);
    };

    let index_uid = config.index_uid.clone();
    let service = Arc::new(message_search::MessageSearchService::new(config, metrics)?);
    service.start_setup_best_effort();
    service.start_indexer(pool);
    info!(
        index_uid,
        "Message search enabled; index setup running in background"
    );
    Ok(Some(service))
}

async fn run_message_search_reindex(
    pool: DbPool,
    metrics: Arc<message_search::MessageSearchMetrics>,
    config: message_search::MessageSearchConfig,
    max_batch_size: u32,
) -> Result<(), message_search::MessageSearchError> {
    let index_uid = config.index_uid.clone();
    let service = message_search::MessageSearchService::new(config, metrics)?;
    info!(
        index_uid,
        max_batch_size, "preparing message search reindex"
    );
    let indexed = service.run_reindex(&pool, max_batch_size).await?;
    info!(index_uid, indexed, "message search reindex completed");
    Ok(())
}

fn init_tracing(format: LogFormat, filter: String) {
    let env_filter = EnvFilter::try_new(filter).expect("RUST_LOG/logging.filter must be valid");
    match format {
        LogFormat::Pretty => tracing_subscriber::registry()
            .with(env_filter)
            .with(fmt::layer().pretty().with_target(true))
            .init(),
        LogFormat::Json => tracing_subscriber::registry()
            .with(env_filter)
            .with(fmt::layer().json().with_target(true))
            .init(),
    }
}

#[cfg(test)]
mod tests;
