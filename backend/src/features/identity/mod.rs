mod api;
pub mod auth_token;
pub mod authentication;
pub mod avatars;
pub mod dto;
pub mod service_tokens;
pub mod token_generation;
pub mod user;
pub(in crate::features) mod users;

pub use api::IdentityApi;

/// The issuer's known identity can be bound directly without verifying its own JWT.
pub struct DevSessionIssued {
    pub response: dto::auth::AuthTokenResponse,
    pub session: auth_token::VerifiedSession,
}
