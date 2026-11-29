//! Shared application state.
//!
//! [`AppState`] shares one `Arc<AppServices>` between HTTP handlers and RPC
//! sessions. Axum clones state for each request; this keeps each clone to one
//! reference-count increment. Domain services hold only their own dependencies.

use axum::extract::FromRef;
use std::ops::Deref;
use std::sync::Arc;

use crate::config::AppConfig;
use crate::features::chats::unread::UnreadService;
use crate::features::messages::background::BackgroundService;
use crate::infra::auth::authorization::AuthorizationService;
use crate::infra::auth::token_generation::TokenGenerationService;
use crate::infra::auth::tokens::AuthTokenService;
use crate::infra::avatars::AvatarService;
use crate::infra::link_previews::LinkPreviewService;
use crate::infra::media::MediaStore;
use crate::infra::metrics::Metrics;
use crate::infra::push::PushService;
use crate::infra::realtime::clients::ClientTrackingService;
use crate::infra::realtime::presence::PresenceSnapshotService;
use crate::infra::realtime::registry::ConnectionRegistry;
use crate::infra::search::MessageSearchService;
use crate::utils::ids::IdGen;

use crate::db::DbPool;

pub struct AppServices {
    pub db: DbPool,
    pub id_gen: Arc<IdGen>,
    pub metrics: Arc<Metrics>,
    pub config: Arc<AppConfig>,
    /// Object storage for attachments, avatars and stickers.
    pub media: MediaStore,
    /// Discuz user-avatar resolution.
    pub avatars: Arc<AvatarService>,
    pub link_previews: Arc<LinkPreviewService>,
    pub authz_service: Arc<AuthorizationService>,
    pub ws_registry: Arc<ConnectionRegistry>,
    pub presence_service: Arc<PresenceSnapshotService>,
    pub push_service: Arc<PushService>,
    pub unread_service: Arc<UnreadService>,
    pub client_tracking: Arc<ClientTrackingService>,
    pub background_service: Arc<BackgroundService>,
    pub message_search: Option<Arc<MessageSearchService>>,
    pub auth_token_service: Arc<AuthTokenService>,
    pub token_generation: Arc<TokenGenerationService>,
    pub messages: Arc<crate::features::messages::MessagesService>,
    pub friends: Arc<crate::features::social::friends::FriendsService>,
    pub invites: Arc<crate::features::groups::invites::service::InvitesService>,
    pub members: Arc<crate::features::groups::members::MembersService>,
    pub pins: Arc<crate::features::chats::pins::PinsService>,
    pub reactions: Arc<crate::features::messages::reactions::service::ReactionsService>,
    pub dev_sessions: Arc<crate::infra::auth::sessions::DevSessionsService>,
}

#[derive(Clone)]
pub struct AppState(Arc<AppServices>);

impl AppState {
    pub fn new(inner: AppServices) -> Self {
        Self(Arc::new(inner))
    }
}

/// Exposes the startup-built services without copying their handles.
impl Deref for AppState {
    type Target = AppServices;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl FromRef<AppState> for DbPool {
    fn from_ref(state: &AppState) -> Self {
        state.db.clone()
    }
}

impl FromRef<AppState> for Arc<AvatarService> {
    fn from_ref(state: &AppState) -> Self {
        state.avatars.clone()
    }
}

impl FromRef<AppState> for MediaStore {
    fn from_ref(state: &AppState) -> Self {
        state.media.clone()
    }
}

impl FromRef<AppState> for Arc<Metrics> {
    fn from_ref(state: &AppState) -> Self {
        state.metrics.clone()
    }
}
