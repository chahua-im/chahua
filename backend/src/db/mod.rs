pub mod schema;
pub(crate) mod sync_cursor;
pub(crate) mod sync_projection;
pub mod tracing;
pub(crate) mod transaction;

pub type DbPool = diesel::r2d2::Pool<diesel::r2d2::ConnectionManager<diesel::PgConnection>>;

#[cfg(test)]
pub(crate) mod test_support;
