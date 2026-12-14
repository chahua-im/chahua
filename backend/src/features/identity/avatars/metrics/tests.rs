use super::*;

#[test]
fn avatar_metrics_render_expected_values() {
    let registry = Registry::new();
    let metrics = AvatarMetrics::new(&registry);
    metrics.record_lookup(3, 0.015, 0.006);

    let rendered = crate::metrics::encode(&registry).expect("metrics should render");
    assert!(rendered.contains("discuz_avatar_lookup_duration_seconds_sum"));
    assert!(rendered.contains("discuz_avatar_lookup_fs_duration_seconds_sum"));
    assert!(rendered.contains("discuz_avatar_lookup_users_total 3"));
}
