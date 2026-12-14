use diesel::PgConnection;

use super::auth_token::{TokenVersion, VerifiedSession};
use super::authentication::{is_valid_client_id, Principal};
use super::dto::auth::{AuthTokenResponse, DevSessionRequest};
use super::Identity;
use crate::errors::AppError;
use crate::features::authorization::Action;

/// The issuer's known identity can be bound directly without verifying its own JWT.
pub struct DevSessionIssued {
    pub response: AuthTokenResponse,
    pub session: VerifiedSession,
}

impl Identity {
    /// Refresh a verified session as v2 without changing its client binding or generation.
    pub fn refresh(&self, session: &VerifiedSession) -> Result<AuthTokenResponse, AppError> {
        let token =
            self.auth_tokens
                .issue_session(session.uid, &session.client_id, session.generation)?;
        Ok(AuthTokenResponse { token })
    }

    /// The legacy users endpoint must continue to issue unversioned JWTs.
    pub fn legacy_auth_token(
        &self,
        session: &VerifiedSession,
    ) -> Result<AuthTokenResponse, AppError> {
        let token = self.auth_tokens.issue_legacy_session(
            session.uid,
            &session.client_id,
            session.generation,
        )?;
        Ok(AuthTokenResponse { token })
    }

    /// Issue a development session and return its verified identity for immediate binding.
    /// Run on a blocking worker: a generation cache miss checks out a connection.
    pub fn create_dev_session(
        &self,
        request: DevSessionRequest,
        client_id: Option<String>,
    ) -> Result<DevSessionIssued, AppError> {
        if !self.debug_auth_enabled {
            return Err(AppError::NotFound("Not found"));
        }
        if request.uid <= 0 {
            return Err(AppError::BadRequest("UID must be a positive i32"));
        }
        let client_id = dev_session_client_id(client_id)?;
        let generation = self.token_generation.required_for(&self.db, request.uid)?;
        let session = VerifiedSession {
            uid: request.uid,
            client_id,
            generation,
            version: TokenVersion::V2,
        };
        let response = self.refresh(&session)?;
        Ok(DevSessionIssued { response, session })
    }

    /// Read the stored generation directly, bypassing the request authentication cache.
    pub fn session_generation(
        &self,
        conn: &mut PgConnection,
        principal: &Principal,
        uid: i32,
    ) -> Result<i32, AppError> {
        principal.require_service_action(conn, &self.authz, Action::SessionRead)?;
        validate_uid(uid)?;
        self.token_generation.stored(conn, uid)
    }

    /// Revoke all sessions for the user and publish the committed generation locally.
    pub fn revoke_sessions(
        &self,
        conn: &mut PgConnection,
        principal: &Principal,
        uid: i32,
    ) -> Result<i32, AppError> {
        principal.require_service_action(conn, &self.authz, Action::SessionRevoke)?;
        validate_uid(uid)?;
        self.token_generation.bump(conn, uid)
    }
}

fn validate_uid(uid: i32) -> Result<(), AppError> {
    if uid <= 0 {
        return Err(AppError::BadRequest("uid must be positive"));
    }
    Ok(())
}

fn dev_session_client_id(value: Option<String>) -> Result<String, AppError> {
    let value = value.ok_or(AppError::BadRequest("Missing X-Client-Id header"))?;
    if !is_valid_client_id(value.trim()) {
        return Ok(uuid::Uuid::new_v4().to_string());
    }
    if value.trim().len() == value.len() {
        Ok(value)
    } else {
        Ok(value.trim().to_owned())
    }
}

#[cfg(test)]
mod tests;
