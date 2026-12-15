use super::{
    derive_can_dm, validate_friend_request_message, validate_friend_verification_question,
    validate_peer_uid, validate_relationship_request, MAX_FRIEND_REQUEST_MESSAGE_CHARS,
    MAX_FRIEND_VERIFICATION_QUESTION_CHARS,
};
use crate::errors::AppError;
use crate::features::social::dto::friends::ListFriendRequestsQuery;

fn assert_character_limit(
    validator: fn(Option<&str>) -> Result<(), AppError>,
    max: usize,
    expected_error: &'static str,
) {
    let at_limit = "界".repeat(max);
    let over_limit = "界".repeat(max + 1);
    assert!(validator(Some(&at_limit)).is_ok());
    assert!(
        matches!(validator(Some(&over_limit)), Err(AppError::BadRequest(message)) if message == expected_error)
    );
}

#[test]
fn friend_request_message_has_a_200_character_limit() {
    assert_character_limit(
        validate_friend_request_message,
        MAX_FRIEND_REQUEST_MESSAGE_CHARS,
        "Friend request message must not exceed 200 characters",
    );
}

#[test]
fn friend_verification_question_has_a_100_character_limit() {
    assert_character_limit(
        validate_friend_verification_question,
        MAX_FRIEND_VERIFICATION_QUESTION_CHARS,
        "Friend verification question must not exceed 100 characters",
    );
}

#[test]
fn friend_request_archive_query_deserializes() {
    let query: ListFriendRequestsQuery =
        serde_json::from_value(serde_json::json!({ "archived": true })).unwrap();
    assert_eq!(query.archived, Some(true));
}

#[test]
fn presence_settings_reject_invalid_or_self_friend_uids() {
    assert!(matches!(
        validate_peer_uid(7, 0),
        Err(AppError::BadRequest("Peer UID is invalid"))
    ));
    assert!(matches!(
        validate_peer_uid(7, 7),
        Err(AppError::BadRequest("Peer UID is invalid"))
    ));
}

#[test]
fn relationship_request_dedupes_in_first_occurrence_order() {
    assert_eq!(
        validate_relationship_request(1, vec![5, 5, 6]).unwrap(),
        vec![5, 6]
    );
}

#[test]
fn relationship_request_rejects_invalid_payloads() {
    assert!(validate_relationship_request(1, Vec::new())
        .unwrap()
        .is_empty());
    assert!(matches!(
        validate_relationship_request(1, vec![2; 101]),
        Err(AppError::BadRequest("peerUids exceeds 100 entries"))
    ));
    assert!(matches!(
        validate_relationship_request(1, vec![0]),
        Err(AppError::BadRequest("peerUids contains an invalid uid"))
    ));
    assert!(matches!(
        validate_relationship_request(1, vec![-1]),
        Err(AppError::BadRequest("peerUids contains an invalid uid"))
    ));
    assert_eq!(
        validate_relationship_request(1, vec![1, 5, 1, 6]).unwrap(),
        vec![5, 6]
    );
}

#[test]
fn can_dm_requires_friendship_without_blocks() {
    assert!(derive_can_dm(true, false, false));
    assert!(!derive_can_dm(false, false, false));
    assert!(!derive_can_dm(true, true, false));
    assert!(!derive_can_dm(true, false, true));
}

#[test]
fn verification_modes_keep_their_wire_values_and_input_requirements() {
    use super::{normalize_question, normalize_request_message};
    use crate::models::FriendAddVerificationMode as Mode;

    for (mode, wire) in [
        (Mode::AutoAccept, "auto_accept"),
        (Mode::RequireApproval, "require_approval"),
        (Mode::RequireMessage, "require_message"),
        (Mode::RequireAnswer, "require_answer"),
        (Mode::Forbid, "forbid"),
    ] {
        assert_eq!(serde_json::to_value(mode).unwrap(), wire);
        assert_eq!(
            normalize_question(mode, Some("Who?".into())).is_ok(),
            mode == Mode::RequireAnswer
        );
        assert_eq!(
            normalize_request_message(mode, None, None).is_ok(),
            matches!(mode, Mode::AutoAccept | Mode::RequireApproval)
        );
    }
    assert_eq!(
        normalize_request_message(
            Mode::RequireAnswer,
            Some(" Me ".into()),
            Some("Who?".into())
        )
        .unwrap(),
        (Some("Me".into()), Some("Who?".into()))
    );
}
