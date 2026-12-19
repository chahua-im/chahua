use axum::{http::StatusCode, response::IntoResponse};

use super::MessageSendAuthorizationError;
use crate::{errors::AppError, features::social::relationships::DmSendAuthorizationError};

#[test]
fn message_send_authorization_errors_preserve_http_statuses() {
    let status = |error| AppError::from(error).into_response().status();

    assert_eq!(
        status(MessageSendAuthorizationError::NotChatMember),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(MessageSendAuthorizationError::ThreadRootNotFound),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        status(MessageSendAuthorizationError::UnsupportedThreadRootType),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        status(MessageSendAuthorizationError::DirectMessage(
            DmSendAuthorizationError::FriendshipRequired,
        )),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(MessageSendAuthorizationError::DirectMessage(
            DmSendAuthorizationError::Blocked,
        )),
        StatusCode::FORBIDDEN
    );
}

#[test]
fn thread_root_types() {
    use crate::models::MessageType::*;
    for kind in [Text, File, Audio] {
        assert!(kind.can_start_thread(), "{kind:?}");
    }
    for kind in [Sticker, Invite, System, Forwarded, Placeholder] {
        assert!(!kind.can_start_thread(), "{kind:?}");
    }
}
