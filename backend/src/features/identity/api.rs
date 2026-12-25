mod auth;
mod tokens;
mod users;

use std::sync::Arc;

use super::auth_token::AuthTokenService;
use super::avatars::AvatarService;
use super::token_generation::TokenGenerationService;
use super::DevSessionIssued;
use crate::config::AuthConfig;
use crate::features::authorization::AuthorizationService;
use crate::services::ws_registry::ConnectionRegistry;
use crate::state::DbPool;
use crate::utils::ids::IdGen;

pub struct IdentityApi {
    db: DbPool,
    auth_tokens: Arc<AuthTokenService>,
    token_generation: Arc<TokenGenerationService>,
    authz: Arc<AuthorizationService>,
    avatars: Arc<AvatarService>,
    ws_registry: Arc<ConnectionRegistry>,
    id_gen: Arc<IdGen>,
    debug_auth_enabled: bool,
    service_token_hash_key: Arc<[u8]>,
    medal_public_url: Option<url::Url>,
    restricted_user_group_ids: Arc<[i32]>,
}

impl IdentityApi {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        db: DbPool,
        auth_tokens: Arc<AuthTokenService>,
        token_generation: Arc<TokenGenerationService>,
        authz: Arc<AuthorizationService>,
        avatars: Arc<AvatarService>,
        ws_registry: Arc<ConnectionRegistry>,
        id_gen: Arc<IdGen>,
        auth: &AuthConfig,
        medal_public_url: Option<url::Url>,
        restricted_user_group_ids: Arc<[i32]>,
    ) -> Self {
        Self {
            db,
            auth_tokens,
            token_generation,
            authz,
            avatars,
            ws_registry,
            id_gen,
            debug_auth_enabled: auth.debug_auth_enabled,
            service_token_hash_key: auth.service_token_hash_key.clone(),
            medal_public_url,
            restricted_user_group_ids,
        }
    }
}
