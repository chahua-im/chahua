use super::validate_targeted_invite;
use crate::errors::AppError;
use chrono::{Duration, TimeZone, Utc};

#[test]
fn validate_request_rejects_past_expiration() {
    let now = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
    let expires_at = Some(now - Duration::seconds(1));

    assert!(matches!(
        validate_targeted_invite(42, expires_at, now),
        Err(AppError::BadRequest("expiresAt must be in the future"))
    ));
}

#[test]
fn validate_request_accepts_future_expiration() {
    let now = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
    let expires_at = Some(now + Duration::seconds(1));

    assert!(validate_targeted_invite(42, expires_at, now).is_ok());
}
