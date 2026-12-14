use super::*;

#[test]
fn forward_consent_keeps_bad_request_with_a_machine_readable_reason() {
    use crate::{
        errors::ForwardPlaceholderConsent,
        models::ForwardPlaceholder::{NestedForward, PendingAudio},
    };
    let error = RpcError::from(AppError::ForwardPlaceholderRequired(
        ForwardPlaceholderConsent {
            by_message: [(9007199254740993, PendingAudio), (42, NestedForward)].into(),
        },
    ));
    assert_eq!(error.code, RpcErrorCode::BadRequest);
    assert_eq!(
        error.data,
        Some(json!({
            "forwardPlaceholdersById": {"9007199254740993": "pendingAudio", "42": "nestedForward"}
        }))
    );
}

#[test]
fn every_error_has_a_native_metric_code_and_http_equivalent() {
    use axum::http::StatusCode;
    let expected = [
        StatusCode::BAD_REQUEST,
        StatusCode::BAD_REQUEST,
        StatusCode::NOT_FOUND,
        StatusCode::BAD_REQUEST,
        StatusCode::INTERNAL_SERVER_ERROR,
        StatusCode::BAD_REQUEST,
        StatusCode::UNAUTHORIZED,
        StatusCode::FORBIDDEN,
        StatusCode::NOT_FOUND,
        StatusCode::CONFLICT,
        StatusCode::GONE,
        StatusCode::PAYLOAD_TOO_LARGE,
        StatusCode::FORBIDDEN,
        StatusCode::SERVICE_UNAVAILABLE,
        StatusCode::INTERNAL_SERVER_ERROR,
        StatusCode::TOO_MANY_REQUESTS,
    ];
    assert_eq!(RpcErrorCode::ALL.len(), expected.len());
    for (code, status) in RpcErrorCode::ALL.iter().zip(expected) {
        assert_eq!(code.metric_status(), status);
        assert_eq!(code.metric_code().parse::<i32>().unwrap(), *code as i32);
    }
}

#[test]
fn business_restriction_preserves_safe_detail_without_http_status() {
    let value = serde_json::to_value(RpcError::from(AppError::SpeakingRestricted(
        crate::models::SpeakingMode::ThreadsOnly,
    )))
    .unwrap();
    assert_eq!(
        value,
        json!({
            "code": 1103,
            "message": "Speaking is restricted",
            "data": {"code": "speakingRestricted", "effectiveSpeakingMode": "threadsOnly"},
        })
    );
}

#[test]
fn group_chat_write_restriction_preserves_forbidden_and_has_a_stable_reason() {
    let value = serde_json::to_value(RpcError::from(AppError::GroupChatWriteRestricted)).unwrap();
    assert_eq!(value["code"], 1003);
    assert_eq!(value["data"], json!({"reason": "groupChatWriteRestricted"}));
}

#[test]
fn database_failure_does_not_expose_query_details() {
    let value = serde_json::to_value(RpcError::from(AppError::DbQuery(
        diesel::result::Error::NotFound,
    )))
    .unwrap();
    assert_eq!(value, json!({"code": 1500, "message": "Database error"}));
}
