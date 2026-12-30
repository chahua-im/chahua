mod groups;
mod invite_actions;
mod members;

use std::sync::Arc;

use diesel::PgConnection;

use super::speaking::SpeakingChange;
use crate::errors::AppError;
use crate::features::{
    authorization::AuthorizationService,
    identity::avatars::AvatarService,
    media::storage::MediaStore,
    messages::{
        core::{load_username_by_uid, GroupAnnouncement, SendPreparedMessageDeps},
        system_messages,
    },
    notifications::push::PushService,
};
use crate::metrics::Metrics;
use crate::models::GroupKind;
use crate::services::{background::BackgroundService, ws_registry::ConnectionRegistry};
use crate::utils::ids::IdGen;
use crate::utils::transaction::AsyncTransaction;

pub struct ChatsApi {
    restricted_user_group_ids: Arc<[i32]>,
    id_gen: Arc<IdGen>,
    media: MediaStore,
    avatars: Arc<AvatarService>,
    authz_service: Arc<AuthorizationService>,
    ws_registry: Arc<ConnectionRegistry>,
    push_service: Arc<PushService>,
    background_service: Arc<BackgroundService>,
}

impl ChatsApi {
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

    /// Keep the exclusive moderation lock through the insert so concurrent changes
    /// appear in the same order in history as in the permissions table.
    async fn apply_speaking_update<T>(
        &self,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
        update: impl FnOnce(&mut PgConnection) -> Result<(T, Option<SpeakingChange>), AppError>,
    ) -> Result<T, AppError> {
        let mut transaction = AsyncTransaction::begin(conn)?;
        let conn = transaction.connection();
        let (state, change) = update(conn)?;
        let Some(change) = change else {
            return transaction.finish(Ok(state));
        };
        let target = match change.target_uid {
            Some(uid) => {
                let name = load_username_by_uid(conn, uid)?.unwrap_or_else(|| format!("UID {uid}"));
                Some((uid, name))
            }
            None => None,
        };
        let (system_kind, message) = system_messages::speaking_change(change.mode, target);
        let announcement = GroupAnnouncement {
            chat_id: change.chat_id,
            chat_kind: GroupKind::Group,
            sender_uid: change.sender_uid,
            system_kind,
            message,
        };
        let effects = announcement
            .write_locked(conn, self.message_deps(metrics))
            .await;
        transaction
            .finish(effects)?
            .fire(&self.ws_registry, &self.push_service);
        Ok(state)
    }
}
