use axum::{
    extract::FromRequestParts,
    http::{header::AUTHORIZATION, request::Parts, HeaderMap, StatusCode},
};

use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::identity::auth_token::VerifiedSession;
use crate::features::identity::authentication::{verify_session, Principal};
use crate::features::identity::service_tokens::{self, AuthenticatedServiceToken};

pub const X_ON_BEHALF_OF: &str = "x-on-behalf-of";
pub const X_CLIENT_ID: &str = "x-client-id";
pub const X_APP_VERSION: &str = "x-app-version";

#[derive(Clone, Debug)]
pub struct BearerSession(pub VerifiedSession);

fn auth_error_rejection(error: AppError) -> (StatusCode, &'static str) {
    match error {
        AppError::BadRequest(message) => (StatusCode::BAD_REQUEST, message),
        AppError::MessageTooLarge => (StatusCode::BAD_REQUEST, "Message too large"),
        AppError::ForwardPlaceholderRequired(reason) => (
            StatusCode::BAD_REQUEST,
            reason.confirmation_required_message(),
        ),
        AppError::PayloadTooLarge(message) => (StatusCode::PAYLOAD_TOO_LARGE, message),
        AppError::Unauthorized(message) => (StatusCode::UNAUTHORIZED, message),
        AppError::Forbidden(message) => (StatusCode::FORBIDDEN, message),
        AppError::SpeakingRestricted(_) => (StatusCode::FORBIDDEN, "Speaking is restricted"),
        AppError::GroupChatWriteRestricted => (
            StatusCode::FORBIDDEN,
            crate::errors::GROUP_CHAT_WRITE_RESTRICTION_MESSAGE,
        ),
        AppError::NotFound(message) => (StatusCode::NOT_FOUND, message),
        AppError::Conflict(message) => (StatusCode::CONFLICT, message),
        AppError::MessageIdConflict(_) => (StatusCode::CONFLICT, "Conflict"),
        AppError::Gone(message) => (StatusCode::GONE, message),
        AppError::ServiceUnavailable(message) => (StatusCode::SERVICE_UNAVAILABLE, message),
        AppError::DbPool(_) | AppError::DbQuery(_) => {
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error")
        }
        AppError::Internal(message) => (StatusCode::INTERNAL_SERVER_ERROR, message),
    }
}

fn verified_session(
    token: &str,
    state: &crate::AppState,
) -> Result<VerifiedSession, (StatusCode, &'static str)> {
    verify_session(
        token,
        &state.auth_token_service,
        &state.token_generation,
        &state.db,
    )
    .map_err(auth_error_rejection)
}

/// Activity tracking and the handler share one verification, including rejection.
#[derive(Clone)]
pub(super) struct HeaderSession(pub Result<VerifiedSession, (StatusCode, &'static str)>);

impl HeaderSession {
    pub(super) fn verify(headers: &HeaderMap, state: &crate::AppState) -> Self {
        Self(required_bearer_token(headers).and_then(|token| verified_session(token, state)))
    }
}

/// What the `Authorization` header authenticated, before delegation is applied.
enum Credential {
    User(Actor),
    ServiceToken(AuthenticatedServiceToken),
}

fn authenticate_credential(token: &str, state: &crate::AppState) -> Result<Credential, AppError> {
    if token.starts_with(service_tokens::TOKEN_PREFIX) {
        let mut conn = state.db.get()?;
        let service_token = state
            .identity
            .authenticate_service_token(&mut conn, token)?;
        return Ok(Credential::ServiceToken(service_token));
    }

    let session = verified_session(token, state).map_err(AppError::from)?;
    Ok(Credential::User(Actor::from_session(&session)))
}

/// Apply the `X-On-Behalf-Of` header to an authenticated credential.
fn apply_delegation(
    credential: Credential,
    on_behalf_of: Option<i32>,
) -> Result<Principal, AppError> {
    match (credential, on_behalf_of) {
        (Credential::User(_), Some(_)) => {
            Err(AppError::Forbidden("On-behalf-of requires a service token"))
        }
        (Credential::User(actor), None) => Ok(Principal::User(actor)),
        (Credential::ServiceToken(service_token), Some(uid)) => {
            Ok(Principal::ServiceOnBehalfOf { uid, service_token })
        }
        (Credential::ServiceToken(service_token), None) => Ok(Principal::Service { service_token }),
    }
}

fn on_behalf_of_uid(headers: &HeaderMap) -> Result<Option<i32>, AppError> {
    let Some(value) = headers.get(X_ON_BEHALF_OF) else {
        return Ok(None);
    };
    let uid = value
        .to_str()
        .ok()
        .and_then(|value| value.trim().parse::<i32>().ok())
        .filter(|uid| *uid > 0)
        .ok_or(AppError::BadRequest(
            "X-On-Behalf-Of must be a positive i32",
        ))?;
    Ok(Some(uid))
}

pub(crate) fn bearer_token(
    headers: &HeaderMap,
) -> Result<Option<&str>, (StatusCode, &'static str)> {
    let Some(value) = headers.get(AUTHORIZATION) else {
        return Ok(None);
    };

    let value = value
        .to_str()
        .map_err(|_| (StatusCode::UNAUTHORIZED, "Invalid Authorization header"))?;
    let token = value
        .strip_prefix("Bearer ")
        .ok_or((StatusCode::UNAUTHORIZED, "Invalid Authorization header"))?
        .trim();

    if token.is_empty() {
        return Err((StatusCode::UNAUTHORIZED, "Invalid Authorization header"));
    }

    Ok(Some(token))
}

fn required_bearer_token(headers: &HeaderMap) -> Result<&str, (StatusCode, &'static str)> {
    bearer_token(headers)?.ok_or((StatusCode::UNAUTHORIZED, "Missing auth token"))
}

impl FromRequestParts<crate::AppState> for BearerSession {
    type Rejection = (StatusCode, &'static str);

    async fn from_request_parts(
        parts: &mut Parts,
        state: &crate::AppState,
    ) -> Result<Self, Self::Rejection> {
        if let Some(HeaderSession(session)) = parts.extensions.remove() {
            return session.map(BearerSession);
        }
        let token = required_bearer_token(&parts.headers)?.to_owned();
        let state = state.clone();
        tokio::task::spawn_blocking(move || verified_session(&token, &state).map(BearerSession))
            .await
            .map_err(|error| {
                tracing::error!(?error, "bearer authentication worker failed");
                auth_error_rejection(AppError::Internal("Authentication worker failed"))
            })?
    }
}

impl FromRequestParts<crate::AppState> for Actor {
    type Rejection = (StatusCode, &'static str);

    async fn from_request_parts(
        parts: &mut Parts,
        state: &crate::AppState,
    ) -> Result<Self, Self::Rejection> {
        BearerSession::from_request_parts(parts, state)
            .await
            .map(|BearerSession(session)| Actor::from_session(&session))
    }
}

impl FromRequestParts<crate::AppState> for Principal {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &crate::AppState,
    ) -> Result<Self, Self::Rejection> {
        if let Some(HeaderSession(session)) = parts.extensions.remove() {
            return apply_delegation(
                Credential::User(Actor::from_session(&session?)),
                on_behalf_of_uid(&parts.headers)?,
            );
        }
        let token = required_bearer_token(&parts.headers)
            .map_err(AppError::from)?
            .to_owned();
        let delegation = on_behalf_of_uid(&parts.headers);
        let state = state.clone();
        tokio::task::spawn_blocking(move || {
            apply_delegation(authenticate_credential(&token, &state)?, delegation?)
        })
        .await
        .map_err(|error| {
            tracing::error!(?error, "principal authentication worker failed");
            AppError::Internal("Authentication worker failed")
        })?
    }
}

#[cfg(test)]
mod tests;
