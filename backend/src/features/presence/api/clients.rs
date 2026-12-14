use super::PresenceApi;
use crate::errors::AppError;
use crate::features::identity::auth_token::VerifiedSession;
use crate::features::presence::dto::{
    OnlineClientConnectionResponse, OnlineClientStatus, TicketResponse,
};
use crate::services::ws_registry::AppPresenceState;

impl PresenceApi {
    pub fn get_ws_ticket(&self, session: &VerifiedSession) -> Result<TicketResponse, AppError> {
        let ticket = self.auth_token_service.issue_legacy_session(
            session.uid(),
            &session.client_id,
            session.generation,
        )?;
        Ok(TicketResponse { ticket })
    }

    /// Enriches the caller's live connections with a single version lookup.
    /// The tracking service skips pool checkout when there are no connections.
    pub fn get_online_clients(
        &self,
        session: &VerifiedSession,
    ) -> Result<Vec<OnlineClientConnectionResponse>, AppError> {
        let connections = self.registry.online_connections(session.uid());
        let mut client_ids = connections
            .iter()
            .map(|connection| connection.client_id.as_str())
            .collect::<Vec<_>>();
        client_ids.sort_unstable();
        client_ids.dedup();
        let app_versions = self.tracking.last_app_versions(&client_ids)?;
        Ok(connections
            .into_iter()
            .map(|connection| OnlineClientConnectionResponse {
                connection_id: connection.connection_id,
                last_app_version: app_versions.get(&connection.client_id).cloned().flatten(),
                client_id: connection.client_id,
                status: match connection.app_state {
                    AppPresenceState::Active => OnlineClientStatus::Active,
                    AppPresenceState::Inactive => OnlineClientStatus::Inactive,
                },
            })
            .collect())
    }
}
