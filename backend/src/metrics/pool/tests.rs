use super::*;
use std::{io, time::Duration};

struct TestManager;

impl ManageConnection for TestManager {
    type Connection = ();
    type Error = io::Error;

    fn connect(&self) -> Result<Self::Connection, Self::Error> {
        Ok(())
    }

    fn is_valid(&self, _: &mut Self::Connection) -> Result<(), Self::Error> {
        Ok(())
    }

    fn has_broken(&self, _: &mut Self::Connection) -> bool {
        false
    }
}

#[test]
fn records_checkout_outcomes_and_scrapes_pool_state() {
    let registry = Registry::new();
    let pool = Pool::builder()
        .max_size(1)
        .event_handler(Box::new(PoolEvents::new(&registry)))
        .build(TestManager)
        .expect("test pool should initialize");
    register_pool_state(&registry, pool.clone());

    let initial = crate::metrics::encode(&registry).unwrap();
    assert!(initial.contains("db_pool_connections_active 0"));
    assert!(initial.contains("db_pool_connections_idle 1"));
    assert!(initial.contains("db_pool_connections_max 1"));

    let connection = pool.get().unwrap();
    assert!(pool.get_timeout(Duration::from_millis(1)).is_err());
    let busy = crate::metrics::encode(&registry).unwrap();
    assert!(busy.contains("db_pool_connections_active 1"));
    assert!(busy.contains("db_pool_connections_idle 0"));
    assert!(busy.contains("db_pool_checkout_duration_seconds_count 1"));
    assert!(busy.contains("db_pool_checkout_timeouts_total 1"));
    drop(connection);

    let returned = crate::metrics::encode(&registry).unwrap();
    assert!(returned.contains("db_pool_connections_active 0"));
    assert!(returned.contains("db_pool_connections_idle 1"));
}
