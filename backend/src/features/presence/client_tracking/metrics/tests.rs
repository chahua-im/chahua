use super::*;

#[test]
fn client_tracking_metrics_render_expected_values() {
    let registry = Registry::new();
    let metrics = ClientTrackingMetrics::new(&registry);
    metrics.record_activity_write("success");
    metrics.record_activity_write_skipped("throttled");
    metrics.record_rebind();
    metrics.record_purge("legacy_subscriptions", 3);
    metrics.record_daily_rollup_update("success");
    metrics.set_activity_today(ActivityTodaySnapshot {
        active_users: 5,
        new_users: 2,
        active_clients: 6,
        new_clients: 3,
        client_rebinds: 1,
        stale_clients_purged: 0,
        legacy_subscriptions_purged: 0,
    });

    let rendered = crate::metrics::encode(&registry).expect("metrics should render");
    assert!(rendered.contains("client_activity_writes_total{result=\"success\"} 1"));
    assert!(rendered.contains("client_activity_writes_skipped_total{reason=\"throttled\"} 1"));
    assert!(rendered.contains("client_rebinds_total 1"));
    assert!(rendered.contains("client_tracking_purge_total{kind=\"legacy_subscriptions\"} 3"));
    assert!(rendered.contains("activity_daily_rollup_updates_total{result=\"success\"} 1"));
    assert!(rendered.contains("activity_today_active_users 5"));
    assert!(rendered.contains("activity_today_new_users 2"));
    assert!(rendered.contains("activity_today_active_clients 6"));
    assert!(rendered.contains("activity_today_new_clients 3"));
    assert!(rendered.contains("activity_today_client_rebinds 1"));
}
