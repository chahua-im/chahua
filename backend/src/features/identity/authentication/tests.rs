use super::*;

#[test]
fn user_action_mode_requires_delegation_for_service_identity() {
    let principal = Principal::Service {
        service_token: AuthenticatedServiceToken { id: 5 },
    };

    assert!(matches!(
        user_action_mode(&principal),
        Err(AppError::BadRequest("X-On-Behalf-Of header is required"))
    ));
}

#[test]
fn service_action_mode_rejects_user_and_delegation() {
    let user = Principal::User(Actor::for_test(7));
    assert!(matches!(
        service_action_token(&user),
        Err(AppError::Forbidden("Service token required"))
    ));

    let delegated = Principal::ServiceOnBehalfOf {
        uid: 7,
        service_token: AuthenticatedServiceToken { id: 5 },
    };
    assert!(matches!(
        service_action_token(&delegated),
        Err(AppError::BadRequest(
            "X-On-Behalf-Of is not supported by this endpoint"
        ))
    ));
}
