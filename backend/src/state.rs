//! HTTP and RPC share the same graph. Features receive their own dependencies,
//! never the graph or a transport's session state.

use std::{ops::Deref, sync::Arc};

use axum::extract::FromRef;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel::PgConnection;

use crate::features::{
    chats::Chats,
    identity::{auth_token::AuthTokenService, token_generation::TokenGenerationService, Identity},
    inbox::{unread::UnreadService, Inbox},
    media::attachments::Attachments,
    messages::{message_sync::ReplayService, Messages},
    notifications::Notifications,
    presence::{
        client_tracking::ClientTrackingService, snapshot::PresenceSnapshotService, Presence,
    },
    saved_messages::SavedMessages,
    social::Social,
    stickers::Stickers,
};
use crate::metrics::Metrics;
use crate::services::ws_registry::ConnectionRegistry;

pub type DbPool = Pool<ConnectionManager<PgConnection>>;

pub struct Services {
    pub db: DbPool,
    pub metrics: Arc<Metrics>,
    pub identity: Arc<Identity>,
    pub social: Arc<Social>,
    pub chats: Arc<Chats>,
    pub messages: Arc<Messages>,
    pub inbox: Arc<Inbox>,
    pub attachments: Arc<Attachments>,
    pub stickers: Arc<Stickers>,
    pub saved_messages: Arc<SavedMessages>,
    pub notifications: Arc<Notifications>,
    pub presence: Arc<Presence>,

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
substate!(identity: Arc<Identity>);
substate!(social: Arc<Social>);
substate!(chats: Arc<Chats>);
substate!(messages: Arc<Messages>);
substate!(inbox: Arc<Inbox>);
substate!(attachments: Arc<Attachments>);
substate!(stickers: Arc<Stickers>);
substate!(saved_messages: Arc<SavedMessages>);
substate!(notifications: Arc<Notifications>);
substate!(presence: Arc<Presence>);
