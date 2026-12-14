//! Live presence, client activity and per-session connection queries.

pub mod client_tracking;
mod clients;
pub mod dto;
pub mod snapshot;

use std::sync::Arc;

use self::client_tracking::ClientTrackingService;
use crate::features::identity::auth_token::AuthTokenService;
use crate::services::ws_registry::ConnectionRegistry;

pub struct Presence {
    auth_token_service: Arc<AuthTokenService>,
    registry: Arc<ConnectionRegistry>,
    tracking: Arc<ClientTrackingService>,
}

impl Presence {
    pub fn new(
        auth_token_service: Arc<AuthTokenService>,
        registry: Arc<ConnectionRegistry>,
        tracking: Arc<ClientTrackingService>,
    ) -> Self {
        Self {
            auth_token_service,
            registry,
            tracking,
        }
    }
}
