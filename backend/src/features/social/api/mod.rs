mod blocks;
mod friends;
mod privacy;

use std::sync::Arc;

use diesel::PgConnection;

use self::dto::friends::FriendRequestResponse;
use self::relationships::PeerRelationship;
use super::{dto, policy, privacy_exceptions, relationships};
use crate::errors::AppError;
use crate::features::authorization::{Action, AuthorizationService};
use crate::features::identity::dto::users::MemberSummary;
use crate::features::identity::{authentication::Principal, avatars::AvatarService};
use crate::features::inbox::read_receipts;
use crate::features::media::storage::MediaStore;
use crate::features::notifications::push::PushService;
use crate::features::presence::snapshot::PresenceSnapshotService;
use crate::services::ws_registry::ConnectionRegistry;
use crate::utils::ids::IdGen;

pub enum CreateFriendRequestResult {
    Created(FriendRequestResponse),
    AutoAccepted(FriendRequestResponse),
}

pub enum FriendRequestDecision {
    Accept,
    Reject,
}

pub struct SocialApi {
    authz: Arc<AuthorizationService>,
    avatars: Arc<AvatarService>,
    id_gen: Arc<IdGen>,
    media: MediaStore,
    ws_registry: Arc<ConnectionRegistry>,
    presence: Arc<PresenceSnapshotService>,
    push: Arc<PushService>,
}

impl SocialApi {
    pub fn new(
        authz: Arc<AuthorizationService>,
        avatars: Arc<AvatarService>,
        id_gen: Arc<IdGen>,
        media: MediaStore,
        ws_registry: Arc<ConnectionRegistry>,
        presence: Arc<PresenceSnapshotService>,
        push: Arc<PushService>,
    ) -> Self {
        Self {
            authz,
            avatars,
            id_gen,
            media,
            ws_registry,
            presence,
            push,
        }
    }

    fn require_read(&self, conn: &mut PgConnection, principal: Principal) -> Result<i32, AppError> {
        principal.require_user_action(conn, &self.authz, Action::OnBehalfOfSocialRead)
    }

    fn require_write(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
    ) -> Result<i32, AppError> {
        principal.require_user_action(conn, &self.authz, Action::OnBehalfOfSocialWrite)
    }

    fn pair_policy_changed(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        peer_uid: i32,
    ) -> Result<(), AppError> {
        self.presence.pair_policy_changed(uid, peer_uid);
        read_receipts::broadcast_pair_privacy_changed(conn, &self.ws_registry, uid, peer_uid)?;
        Ok(())
    }

    pub fn list_external_friends(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        uid: i32,
    ) -> Result<dto::friends::ExternalFriendsResponse, AppError> {
        principal.require_service_action(conn, &self.authz, Action::OnBehalfOfSocialRead)?;
        if uid <= 0 {
            return Err(AppError::BadRequest("UID must be positive"));
        }
        Ok(dto::friends::ExternalFriendsResponse {
            friends: relationships::external_friends(conn, uid)?,
        })
    }

    /// Service-only lookup. Return stored facts in request order, without looking
    /// up profiles or disclosing whether unknown UIDs exist.
    pub fn query_relationships(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        uid: i32,
        peer_uids: Vec<i32>,
    ) -> Result<impl Iterator<Item = (i32, PeerRelationship)>, AppError> {
        principal.require_service_action(conn, &self.authz, Action::OnBehalfOfSocialRead)?;
        let peers = policy::validate_relationship_request(uid, peer_uids)?;
        let mut facts = relationships::peer_relationships(conn, uid, &peers)?;
        Ok(peers.into_iter().map(move |peer| {
            let relationship = facts
                .remove(&peer)
                .expect("peer_relationships includes every requested peer");
            (peer, relationship)
        }))
    }
}

fn missing_user_summary(uid: i32) -> MemberSummary {
    MemberSummary {
        uid,
        username: None,
        avatar_url: None,
        gender: 0,
        user_group: None,
    }
}
