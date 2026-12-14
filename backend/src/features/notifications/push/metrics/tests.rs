use super::*;

#[test]
fn push_metrics_render_expected_values() {
    let registry = Registry::new();
    let metrics = PushMetrics::new(&registry);
    metrics.record_notification("web_push", true);
    metrics.record_notification("apns", false);
    metrics.record_job("success", 0.2);
    metrics.record_job("failure", 0.4);
    metrics.record_suppressed();

    let rendered = crate::metrics::encode(&registry).expect("metrics should render");
    assert!(
        rendered.contains("push_notifications_total{provider=\"web_push\",result=\"success\"} 1")
    );
    assert!(rendered.contains("push_notifications_total{provider=\"apns\",result=\"failure\"} 1"));
    assert!(rendered.contains("push_notification_jobs_total{result=\"success\"} 1"));
    assert!(rendered.contains("push_notification_jobs_total{result=\"failure\"} 1"));
    assert!(rendered.contains("push_notification_job_duration_seconds_sum{result=\"success\"} 0.2"));
    assert!(rendered.contains("push_notification_job_duration_seconds_sum{result=\"failure\"} 0.4"));
    assert!(rendered.contains("push_notification_job_duration_seconds_count{result=\"success\"} 1"));
    assert!(rendered.contains("push_notification_job_duration_seconds_count{result=\"failure\"} 1"));
    assert!(rendered.contains("push_notifications_suppressed_total 1"));
}
