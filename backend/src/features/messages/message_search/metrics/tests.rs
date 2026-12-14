use super::*;

#[test]
fn message_search_metrics_render_expected_values() {
    let registry = Registry::new();
    let metrics = MessageSearchMetrics::new(&registry);
    metrics.record_index_operation("upsert", "success");
    metrics.record_query("relevance", "failure");
    metrics.record_query_duration("relevance", "success", 0.42);
    metrics.record_index_operation_duration("upsert", "success", 1.25);
    metrics.observe_candidates("relevance", 20);
    metrics.observe_results("relevance", 18);
    metrics.record_candidate_drop("stale_version", 2);
    metrics.record_index_documents("upsert", "success", 1);
    metrics.record_reindex("success", 3.5, 500);

    let rendered = crate::metrics::encode(&registry).expect("metrics should render");
    assert!(rendered.contains(
        "message_search_index_operations_total{operation=\"upsert\",result=\"success\"} 1"
    ));
    assert!(
        rendered.contains("message_search_queries_total{result=\"failure\",sort=\"relevance\"} 1")
    );
    assert!(rendered.contains(
        "message_search_query_duration_seconds_sum{result=\"success\",sort=\"relevance\"} 0.42"
    ));
    assert!(rendered.contains(
        "message_search_index_operation_duration_seconds_sum{operation=\"upsert\",result=\"success\"} 1.25"
    ));
    assert!(rendered.contains("message_search_candidates_per_query_sum{sort=\"relevance\"} 20"));
    assert!(rendered.contains("message_search_results_per_query_sum{sort=\"relevance\"} 18"));
    assert!(
        rendered.contains("message_search_candidates_dropped_total{reason=\"stale_version\"} 2")
    );
    assert!(rendered.contains(
        "message_search_index_documents_total{operation=\"upsert\",result=\"success\"} 1"
    ));
    assert!(
        rendered.contains("message_search_reindex_duration_seconds_sum{result=\"success\"} 3.5")
    );
    assert!(rendered.contains("message_search_reindex_documents_total{result=\"success\"} 500"));
    assert!(rendered.contains("message_search_reindex_last_success_timestamp_seconds"));
}
