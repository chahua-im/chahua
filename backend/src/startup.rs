//! Build the shared feature graph once, before either transport accepts requests.

use std::sync::Arc;

use crate::config::{AppConfig, PushConfig};
use crate::features::{
    authorization::AuthorizationService,
    chats::ChatsApi,
    identity::{
        auth_token::AuthTokenService, avatars::AvatarService,
        token_generation::TokenGenerationService, IdentityApi,
    },
    inbox::{unread::UnreadService, InboxApi},
    media::{
        attachments::AttachmentsApi,
        audio_transcode::{AudioTranscodeService, AudioTranscodeWorker},
        link_previews::LinkPreviewService,
        storage::MediaStore,
    },
    messages::{
        message_search::MessageSearchService, message_sync::ReplayService, AudioMessages,
        MessagesApi, PreviewPublisher,
    },
    notifications::{push::PushService, NotificationsApi},
    presence::{
        client_tracking::ClientTrackingService, snapshot::PresenceSnapshotService, PresenceApi,
    },
    saved_messages::SavedMessagesApi,
    social::SocialApi,
    stickers::StickersApi,
};
use crate::metrics::Metrics;
use crate::services::{background::BackgroundService, ws_registry::ConnectionRegistry};
use crate::state::{DbPool, Services};
use crate::utils::ids;

/// Production starts the audio consumer after assembly. Isolated fixtures drop
/// it so they cannot process pending uploads from a shared database.
pub fn build_services(
    config: &AppConfig,
    db: DbPool,
    metrics: Arc<Metrics>,
    media: MediaStore,
    push_config: Arc<PushConfig>,
    message_search: Option<Arc<MessageSearchService>>,
) -> (Services, AudioTranscodeWorker, AudioMessages) {
    let id_gen = Arc::new(ids::new_generator(config.node_id));
    let auth_tokens = Arc::new(AuthTokenService::new(&config.auth.jwt_signing_key));
    let token_generation = TokenGenerationService::start();
    let authz = AuthorizationService::start();
    let avatars = Arc::new(AvatarService::new(
        config.avatars.clone(),
        metrics.avatars.clone(),
    ));
    let registry = Arc::new(ConnectionRegistry::new(metrics.ws.clone()));
    let tracking = ClientTrackingService::start(db.clone(), metrics.client_tracking.clone());
    let snapshots = Arc::new(PresenceSnapshotService::new(
        db.clone(),
        registry.clone(),
        metrics.presence.clone(),
        tracking.last_seen.clone(),
    ));
    let unread = Arc::new(UnreadService::new());
    let push = PushService::start(
        db.clone(),
        registry.clone(),
        metrics.push.clone(),
        push_config,
    );
    let background = BackgroundService::start(
        db.clone(),
        registry.clone(),
        metrics.background.clone(),
        message_search.clone(),
    );
    let publisher =
        PreviewPublisher::new(db.clone(), media.clone(), avatars.clone(), registry.clone());
    let previews =
        LinkPreviewService::start(media.clone(), publisher, config.link_previews.clone());
    let (audio, worker) = AudioTranscodeService::channel();
    let audio_messages = AudioMessages::new(
        id_gen.clone(),
        db.clone(),
        media.clone(),
        avatars.clone(),
        registry.clone(),
        push.clone(),
        message_search.clone(),
        metrics.audio_transcode.clone(),
    );
    let services = Services {
        identity: Arc::new(IdentityApi::new(
            db.clone(),
            auth_tokens.clone(),
            token_generation.clone(),
            authz.clone(),
            avatars.clone(),
            registry.clone(),
            id_gen.clone(),
            &config.auth,
            config.medal_public_url.clone(),
            config.restricted_user_group_ids.clone(),
        )),
        social: Arc::new(SocialApi::new(
            authz.clone(),
            avatars.clone(),
            id_gen.clone(),
            media.clone(),
            registry.clone(),
            snapshots.clone(),
            push.clone(),
        )),
        chats: Arc::new(ChatsApi::new(
            config.restricted_user_group_ids.clone(),
            id_gen.clone(),
            media.clone(),
            avatars.clone(),
            authz.clone(),
            registry.clone(),
            push.clone(),
            background,
        )),
        messages: Arc::new(MessagesApi::new(
            config.restricted_user_group_ids.clone(),
            id_gen.clone(),
            media.clone(),
            avatars.clone(),
            previews,
            audio,
            authz.clone(),
            registry.clone(),
            push.clone(),
            unread.clone(),
            message_search,
        )),
        inbox: Arc::new(InboxApi::new(
            unread.clone(),
            media.clone(),
            avatars.clone(),
            authz,
            registry.clone(),
            &config.auth.jwt_signing_key,
        )),
        attachments: Arc::new(AttachmentsApi::new(
            id_gen.clone(),
            media.clone(),
            avatars.clone(),
            config.media.max_attachment_file_size_bytes,
        )),
        stickers: Arc::new(StickersApi::new(
            db.clone(),
            media.clone(),
            id_gen.clone(),
            registry.clone(),
        )),
        saved_messages: Arc::new(SavedMessagesApi::new(
            media.clone(),
            avatars.clone(),
            id_gen.clone(),
        )),
        notifications: Arc::new(NotificationsApi::new(
            id_gen,
            push,
            registry.clone(),
            avatars.clone(),
            media.clone(),
        )),
        presence: Arc::new(PresenceApi::new(
            auth_tokens.clone(),
            registry.clone(),
            tracking.clone(),
        )),
        replay: ReplayService::new(db.clone(), media, avatars, &config.auth.jwt_signing_key),
        db,
        metrics,
        ws_registry: registry,
        client_tracking: tracking,
        presence_service: snapshots,
        auth_token_service: auth_tokens,
        token_generation,
        unread_service: unread,
    };
    (services, worker, audio_messages)
}
