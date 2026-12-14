use super::*;

#[test]
fn development_client_id_preserves_valid_values_and_replaces_malformed_values() {
    assert_eq!(
        dev_session_client_id(Some("client-7".into())).unwrap(),
        "client-7"
    );
    assert_eq!(
        dev_session_client_id(Some(" client-7 ".into())).unwrap(),
        "client-7"
    );
    let generated = dev_session_client_id(Some("invalid client id".into())).unwrap();
    assert!(uuid::Uuid::parse_str(&generated).is_ok());
    assert!(matches!(
        dev_session_client_id(None),
        Err(AppError::BadRequest("Missing X-Client-Id header"))
    ));
}
