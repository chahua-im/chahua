use super::read_receipt_is_visible;
use crate::models::ReadReceiptVisibility;

#[test]
fn receipt_query_error_records_only_the_attempted_operation() {
    use diesel::{connection::SimpleConnection, Connection, PgConnection};
    use std::sync::Arc;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    let registry = prometheus::Registry::new();
    crate::metrics::queries::attach_connection_metrics(
        &mut conn,
        Arc::new(crate::metrics::queries::QueryMetrics::new(&registry)),
    );
    conn.batch_execute("BEGIN").unwrap();
    assert!(conn.batch_execute("SELECT 1 / 0").is_err());
    assert!(super::visible_chat_receipts(&mut conn, 42, &[])
        .unwrap()
        .is_empty());
    assert!(super::visible_chat_receipts(&mut conn, 42, &[1]).is_err());
    conn.batch_execute("ROLLBACK").unwrap();
    let rendered = crate::metrics::encode(&registry).unwrap();
    assert!(rendered.contains(
        "read_receipt_query_duration_seconds_count{outcome=\"error\",query=\"dm_peers\"} 1"
    ));
    for query in ["friendships", "blocks", "visibility", "chat_receipts"] {
        assert!(rendered.contains(&format!(
            "read_receipt_query_duration_seconds_count{{outcome=\"error\",query=\"{query}\"}} 0"
        )));
    }
}

#[test]
fn receipts_require_reciprocal_friend_visibility_without_blocks() {
    assert!(read_receipt_is_visible(
        true,
        false,
        ReadReceiptVisibility::Friends,
        None,
        ReadReceiptVisibility::Friends,
        None,
    ));
    assert!(!read_receipt_is_visible(
        false,
        false,
        ReadReceiptVisibility::Friends,
        None,
        ReadReceiptVisibility::Friends,
        None,
    ));
    assert!(!read_receipt_is_visible(
        true,
        true,
        ReadReceiptVisibility::Friends,
        None,
        ReadReceiptVisibility::Friends,
        None,
    ));
    assert!(!read_receipt_is_visible(
        true,
        false,
        ReadReceiptVisibility::Nobody,
        None,
        ReadReceiptVisibility::Friends,
        None,
    ));
    assert!(read_receipt_is_visible(
        true,
        false,
        ReadReceiptVisibility::Nobody,
        Some(true),
        ReadReceiptVisibility::Nobody,
        Some(true),
    ));
}
