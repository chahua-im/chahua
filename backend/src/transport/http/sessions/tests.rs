use super::router;
#[test]
fn development_session_is_in_openapi() {
    assert!(router()
        .get_openapi()
        .paths
        .paths
        .contains_key("/dev-session"));
}
