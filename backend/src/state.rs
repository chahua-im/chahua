//! HTTP and RPC share the same graph. Features receive their own dependencies,
//! never the graph or a transport's session state.

use std::{ops::Deref, sync::Arc};

use axum::extract::FromRef;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel::PgConnection;

use crate::features::{
    chats::ChatsApi,
    identity::{
        auth_token::AuthTokenService, token_generation::TokenGenerationService, IdentityApi,
    },
    inbox::{unread::UnreadService, InboxApi},
    media::attachments::AttachmentsApi,
    messages::{message_sync::ReplayService, MessagesApi},
    notifications::NotificationsApi,
    presence::{
        client_tracking::ClientTrackingService, snapshot::PresenceSnapshotService, PresenceApi,
    },
    saved_messages::SavedMessagesApi,
    social::SocialApi,
    stickers::StickersApi,
};
use crate::metrics::Metrics;
use crate::services::ws_registry::ConnectionRegistry;

pub type DbPool = Pool<ConnectionManager<PgConnection>>;

pub struct Services {
    pub db: DbPool,
    pub metrics: Arc<Metrics>,
    pub identity: Arc<IdentityApi>,
    pub social: Arc<SocialApi>,
    pub chats: Arc<ChatsApi>,
    pub messages: Arc<MessagesApi>,
    pub inbox: Arc<InboxApi>,
    pub attachments: Arc<AttachmentsApi>,
    pub stickers: Arc<StickersApi>,
    pub saved_messages: Arc<SavedMessagesApi>,
    pub notifications: Arc<NotificationsApi>,
    pub presence: Arc<PresenceApi>,

    // Long-lived sessions also drive authentication, watches and sync directly.
    pub auth_token_service: Arc<AuthTokenService>,
    pub token_generation: Arc<TokenGenerationService>,
    pub ws_registry: Arc<ConnectionRegistry>,
    pub client_tracking: Arc<ClientTrackingService>,
    pub presence_service: Arc<PresenceSnapshotService>,
    pub unread_service: Arc<UnreadService>,
    pub replay: ReplayService,
}

#[derive(Clone)]
pub struct AppState(pub Arc<Services>);

impl Deref for AppState {
    type Target = Services;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

macro_rules! substate {
    ($field:ident: $ty:ty) => {
        impl FromRef<AppState> for $ty {
            fn from_ref(state: &AppState) -> Self {
                state.$field.clone()
            }
        }
    };
}

substate!(db: DbPool);
substate!(metrics: Arc<Metrics>);
substate!(identity: Arc<IdentityApi>);
substate!(social: Arc<SocialApi>);
substate!(chats: Arc<ChatsApi>);
substate!(messages: Arc<MessagesApi>);
substate!(inbox: Arc<InboxApi>);
substate!(attachments: Arc<AttachmentsApi>);
substate!(stickers: Arc<StickersApi>);
substate!(saved_messages: Arc<SavedMessagesApi>);
substate!(notifications: Arc<NotificationsApi>);
substate!(presence: Arc<PresenceApi>);
