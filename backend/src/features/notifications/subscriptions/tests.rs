use super::*;

#[test]
fn subscribe_defaults_missing_provider_to_web_push() {
    let parsed: SubscribeBody = serde_json::from_str(
        r#"{"endpoint":"https://example.com/push","keys":{"p256dh":"abc","auth":"def"}}"#,
    )
    .expect("parse web push body");

    assert_eq!(parsed.provider, ApiPushProvider::WebPush);
}

#[test]
fn subscribe_validates_apns_payload() {
    let body: SubscribeBody = serde_json::from_str(
        r#"{"provider":"apns","deviceToken":"token-123","environment":"sandbox"}"#,
    )
    .expect("parse APNs body");

    let validated = body.validate().expect("validate APNs body");
    assert_eq!(validated.provider, PushProvider::Apns);
    assert_eq!(validated.device_token.as_deref(), Some("token-123"));
    assert_eq!(validated.apns_environment, Some(PushEnvironment::Sandbox));
}

#[test]
fn subscribe_rejects_missing_web_keys() {
    let body: SubscribeBody = serde_json::from_str(r#"{"endpoint":"https://example.com/push"}"#)
        .expect("parse malformed body");

    assert!(matches!(
        body.validate(),
        Err(AppError::BadRequest("keys are required for web push"))
    ));
}
