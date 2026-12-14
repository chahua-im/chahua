use std::sync::Arc;

use diesel::PgConnection;

use super::NotificationsApi;
use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::chats::dto::groups::{
    ChatNotificationSettingResponse, NotificationException, NotificationExceptionsCleared,
    NotificationExceptionsResponse,
};
use crate::features::identity::dto::users::{
    NotificationSettingsResponse, UpdateNotificationSettingsRequest,
};
use crate::features::identity::users::build_member_summary_map;
use crate::features::notifications::dto::notification_preferences::{
    ClearExceptionsQuery, ExceptionsQuery,
};
use crate::features::notifications::preferences::{
    clear_notification_exceptions, list_notification_exceptions, load_notification_defaults,
    lock_notification_update, update_notification_defaults,
};
use crate::models::GroupKind;
use crate::services::events::ServerWsMessage;
use crate::utils::pagination::validate_limit;

impl NotificationsApi {
    pub fn get_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
    ) -> Result<NotificationSettingsResponse, AppError> {
        Ok(load_notification_defaults(conn, actor.uid())?.into())
    }

    /// Keep the account lock through publication so concurrent writes cannot publish out of order.
    pub fn update_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        body: UpdateNotificationSettingsRequest,
    ) -> Result<NotificationSettingsResponse, AppError> {
        let uid = actor.uid();
        let _update = lock_notification_update(uid);
        let saved: NotificationSettingsResponse =
            update_notification_defaults(conn, uid, &body)?.into();
        self.ws_registry.broadcast_to_uids(
            &[uid],
            Arc::new(ServerWsMessage::NotificationSettingsChanged(saved)),
        );
        Ok(saved)
    }

    /// Resolve DM peers in one batch and evaluate every exception against the same defaults and time.
    pub fn list_exceptions(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: ExceptionsQuery,
    ) -> Result<NotificationExceptionsResponse, AppError> {
        let uid = actor.uid();
        let page = list_notification_exceptions(
            conn,
            uid,
            query.kind,
            query.after,
            validate_limit(query.limit, 100),
        )?;
        let peers = page
            .rows
            .iter()
            .filter(|row| row.kind == GroupKind::Dm)
            .filter_map(|row| {
                if row.dm_uid1 == Some(uid) {
                    row.dm_uid2
                } else {
                    row.dm_uid1
                }
            })
            .collect::<Vec<_>>();
        let peers = build_member_summary_map(conn, &self.avatars, &peers)?;
        let defaults = load_notification_defaults(conn, uid)?;
        let now = chrono::Utc::now();
        let exceptions = page
            .rows
            .into_iter()
            .map(|row| {
                let peer_uid = if row.dm_uid1 == Some(uid) {
                    row.dm_uid2
                } else {
                    row.dm_uid1
                };
                NotificationException {
                    setting: ChatNotificationSettingResponse {
                        chat_id: row.chat_id,
                        kind: row.kind,
                        archived: row.archived,
                        muted_until: row.setting.muted_until,
                        mute_override: row.setting.mute_override,
                        is_muted: row.setting.is_muted(row.kind, defaults, now),
                    },
                    name: row.name,
                    avatar: row
                        .avatar_key
                        .as_deref()
                        .map(|key| self.media.public_url(key)),
                    peer: peer_uid.and_then(|uid| peers.get(&uid).cloned()),
                }
            })
            .collect();
        Ok(NotificationExceptionsResponse {
            exceptions,
            total_count: page.total_count,
            next_cursor: page.next_cursor,
        })
    }

    pub fn clear_exceptions(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: ClearExceptionsQuery,
    ) -> Result<NotificationExceptionsCleared, AppError> {
        let uid = actor.uid();
        let _update = lock_notification_update(uid);
        let chat_ids = clear_notification_exceptions(conn, uid, query.kind)?;
        let cleared = NotificationExceptionsCleared {
            kind: query.kind,
            chat_ids: chat_ids.into_iter().map(|id| id.to_string()).collect(),
        };
        self.ws_registry.broadcast_to_uids(
            &[uid],
            Arc::new(ServerWsMessage::NotificationExceptionsCleared(
                cleared.clone(),
            )),
        );
        Ok(cleared)
    }
}
