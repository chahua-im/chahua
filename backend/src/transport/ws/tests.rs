use super::*;

#[test]
fn first_object_with_jsonrpc_selects_rpc_without_falling_back_to_legacy() {
    assert!(selects_rpc(
        r#"{"jsonrpc":"2.0","method":"session.open","id":"1"}"#
    ));
    assert!(selects_rpc(
        r#"{"jsonrpc":null,"type":"auth","ticket":"legacy"}"#
    ));
    assert!(!selects_rpc(r#"{"type":"auth","ticket":"legacy"}"#));
    assert!(!selects_rpc(r#"["jsonrpc"]"#));
    assert!(!selects_rpc(r#"{"jsonrpc""2.0"}"#));
}

#[test]
fn legacy_presence_watch_replaces_with_empty_scope_without_publication() {
    assert!(matches!(
        parse_legacy_presence_watch(Some(4), Some(Vec::new()), Some(Vec::new())),
        Some(None)
    ));
}

#[test]
fn legacy_presence_watch_rejects_scopes_above_protocol_bounds() {
    assert!(parse_legacy_presence_watch(Some(4), Some((0..101).collect()), None).is_none());
}
