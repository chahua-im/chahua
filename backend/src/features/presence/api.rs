mod clients;

use std::sync::Arc;

use super::client_tracking::ClientTrackingService;
use crate::features::identity::auth_token::AuthTokenService;
use crate::services::ws_registry::ConnectionRegistry;

pub struct PresenceApi {
    auth_token_service: Arc<AuthTokenService>,
    registry: Arc<ConnectionRegistry>,
    tracking: Arc<ClientTrackingService>,
}

impl PresenceApi {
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
