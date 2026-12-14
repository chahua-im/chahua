//! Real service composition for RPC session tests. Every primary table is a
//! connection-local copy, so admitted transactions can commit normally without
//! modifying another test's fixtures. Provider replicas remain read-only.

use std::sync::Arc;

use diesel::{connection::SimpleConnection, prelude::*, r2d2::ConnectionManager};

use super::RpcServices;
use crate::{config::AppConfig, metrics::Metrics, startup::build_services, state::DbPool};

struct IsolatedTables(Arc<crate::metrics::queries::QueryMetrics>);

impl std::fmt::Debug for IsolatedTables {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IsolatedTables").finish_non_exhaustive()
    }
}

#[derive(QueryableByName)]
struct TableName {
    #[diesel(sql_type = diesel::sql_types::Text)]
    name: String,
    #[diesel(sql_type = diesel::sql_types::Text)]
    qualified_name: String,
}

#[derive(QueryableByName)]
struct TriggerDefinition {
    #[diesel(sql_type = diesel::sql_types::Text)]
    name: String,
}

impl diesel::r2d2::CustomizeConnection<PgConnection, diesel::r2d2::Error> for IsolatedTables {
    fn on_acquire(&self, connection: &mut PgConnection) -> Result<(), diesel::r2d2::Error> {
        crate::metrics::queries::attach_connection_metrics(connection, self.0.clone());
        let names = diesel::sql_query(
            "SELECT tablename::text AS name, format('%I.%I', schemaname, tablename) AS qualified_name \
             FROM pg_catalog.pg_tables \
             WHERE schemaname = current_schema() AND tablename <> '__diesel_schema_migrations' \
             ORDER BY tablename",
        )
        .load::<TableName>(connection)
        .map_err(diesel::r2d2::Error::QueryError)?;
        for table in names {
            let name = table.name.replace('"', "\"\"");
            connection
                .batch_execute(&format!(
                    "CREATE TEMP TABLE \"{name}\" (LIKE {source} INCLUDING ALL); \
                     INSERT INTO pg_temp.\"{name}\" SELECT * FROM {source};",
                    source = table.qualified_name,
                ))
                .map_err(diesel::r2d2::Error::QueryError)?;
        }
        // LIKE does not copy triggers. Point the production definitions at the
        // isolated tables, with the same transition tables and capture function.
        let triggers = diesel::sql_query(
            "SELECT regexp_replace(pg_get_triggerdef(t.oid), ' ON \\S+', \
                    format(' ON pg_temp.%I', c.relname)) AS name \
             FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = current_schema() AND \
                   (t.tgname LIKE 'list_sync_%' OR t.tgname IN \
                    ('messages_sync_insert', 'messages_sync_update', \
                     'message_reactions_sync_insert', 'message_reactions_sync_delete', 'message_sync_flush'))",
        )
        .load::<TriggerDefinition>(connection)
        .map_err(diesel::r2d2::Error::QueryError)?;
        for trigger in triggers {
            connection
                .batch_execute(&trigger.name)
                .map_err(diesel::r2d2::Error::QueryError)?;
        }
        Ok(())
    }
}

/// Requires the normally migrated and bootstrap-seeded isolated smoke DB.
/// The single retained connection keeps temporary tables consistent across
/// service calls; concurrency/admission tests use explicit operation barriers.
pub(crate) async fn services() -> Option<RpcServices> {
    let Ok(database_url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return None;
    };
    let mut config = AppConfig::from_env(crate::config::ConfigFile::from_env());
    config.database_url = database_url.clone();
    let metrics = Arc::new(Metrics::new());
    let db = DbPool::builder()
        .max_size(1)
        .connection_customizer(Box::new(IsolatedTables(metrics.queries.clone())))
        .build(ConnectionManager::<PgConnection>::new(database_url))
        .expect("connect isolated RPC test tables");
    let media = crate::build_media_store(&config).await;
    let push_config = config
        .push
        .clone()
        .expect("push configuration for RPC services");
    let (services, _, _) = build_services(&config, db, metrics, media, push_config, None);
    Some(RpcServices(Arc::new(services)))
}
