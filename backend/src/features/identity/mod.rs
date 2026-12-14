pub mod auth;
pub mod auth_token;
pub mod authentication;
pub mod avatars;
pub mod dto;
pub mod service_tokens;
pub mod token_generation;
mod tokens;
pub mod user;
pub mod users;

use std::sync::Arc;

use self::auth_token::AuthTokenService;
use self::avatars::AvatarService;
use self::token_generation::TokenGenerationService;
use crate::config::AuthConfig;
use crate::features::authorization::AuthorizationService;
use crate::services::ws_registry::ConnectionRegistry;
use crate::state::DbPool;
use crate::utils::ids::IdGen;

pub struct Identity {
    db: DbPool,
    auth_tokens: Arc<AuthTokenService>,
    token_generation: Arc<TokenGenerationService>,
    authz: Arc<AuthorizationService>,
    avatars: Arc<AvatarService>,
    ws_registry: Arc<ConnectionRegistry>,
    id_gen: Arc<IdGen>,
    debug_auth_enabled: bool,
    service_token_hash_key: Arc<[u8]>,
    restricted_user_group_ids: Arc<[i32]>,
}

impl Identity {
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
            restricted_user_group_ids,
        }
    }
}
