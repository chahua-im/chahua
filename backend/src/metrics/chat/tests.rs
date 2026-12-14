use super::*;

#[test]
fn chat_metrics_render_expected_values() {
    let registry = Registry::new();
    let metrics = ChatMetrics::new(&registry);
    let initial = crate::metrics::encode(&registry).expect("metrics should render");
    assert!(initial.contains("messages_by_chat_kind_total{chat_kind=\"dm\"} 0"));
    assert!(initial.contains("messages_by_chat_kind_total{chat_kind=\"group\"} 0"));
    metrics.record_message(123, GroupKind::Dm);
    metrics.record_message(456, GroupKind::Group);

    let rendered = crate::metrics::encode(&registry).expect("metrics should render");
    assert!(rendered.contains("messages_total{chat_id=\"123\"} 1"));
    assert!(rendered.contains("messages_total{chat_id=\"456\"} 1"));
    assert!(rendered.contains("messages_by_chat_kind_total{chat_kind=\"dm\"} 1"));
    assert!(rendered.contains("messages_by_chat_kind_total{chat_kind=\"group\"} 1"));
}
