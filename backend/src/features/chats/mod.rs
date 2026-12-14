//! Group administration, membership, speaking restrictions and invitations.

pub mod chat;
mod db;
pub mod dto;
pub mod groups;
mod invite_actions;
mod invites;
pub mod members;
mod policy;
pub mod speaking;

use std::sync::Arc;

use self::dto::invites::InviteResponse;
use crate::features::{
    authorization::AuthorizationService, identity::avatars::AvatarService,
    media::storage::MediaStore, messages::core::SendPreparedMessageDeps,
    notifications::push::PushService,
};
use crate::metrics::Metrics;
use crate::models::GroupMembership;
use crate::services::{background::BackgroundService, ws_registry::ConnectionRegistry};
use crate::utils::ids::IdGen;

pub enum TargetedInviteOutcome {
    AlreadyMember(GroupMembership),
    Existing(InviteResponse),
    Created(InviteResponse),
}

pub struct Chats {
    restricted_user_group_ids: Arc<[i32]>,
    id_gen: Arc<IdGen>,
    media: MediaStore,
    avatars: Arc<AvatarService>,
    authz_service: Arc<AuthorizationService>,
    ws_registry: Arc<ConnectionRegistry>,
    push_service: Arc<PushService>,
    background_service: Arc<BackgroundService>,
}

impl Chats {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        restricted_user_group_ids: Arc<[i32]>,
        id_gen: Arc<IdGen>,
        media: MediaStore,
        avatars: Arc<AvatarService>,
        authz_service: Arc<AuthorizationService>,
        ws_registry: Arc<ConnectionRegistry>,
        push_service: Arc<PushService>,
        background_service: Arc<BackgroundService>,
    ) -> Self {
        Self {
            restricted_user_group_ids,
            id_gen,
            media,
            avatars,
            authz_service,
            ws_registry,
            push_service,
            background_service,
        }
    }

    fn message_deps<'a>(&'a self, metrics: &'a Arc<Metrics>) -> SendPreparedMessageDeps<'a> {
        SendPreparedMessageDeps {
            id_gen: &self.id_gen,
            media: &self.media,
            avatars: &self.avatars,
            metrics,
        }
    }
}
