use diesel::PgConnection;

use super::dto::friends::{
    FriendPresenceSettingsResponse, FriendReadReceiptSettingsResponse, PresenceSettingsResponse,
    PrivacyException, PrivacyExceptionKind, PrivacyExceptionsResponse, ReadReceiptSettingsResponse,
    UpdateFriendPresenceSettingsBody, UpdateFriendReadReceiptSettingsBody,
    UpdatePresenceSettingsBody, UpdateReadReceiptSettingsBody,
};
use super::{missing_user_summary, policy, privacy_exceptions, relationships, SocialApi};
use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::identity::users::build_member_summary_map;
use crate::features::inbox::read_receipts;

impl SocialApi {
    pub fn get_my_presence_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
    ) -> Result<PresenceSettingsResponse, AppError> {
        let uid = actor.uid();
        let visibility = relationships::get_presence_settings(conn, uid)?;
        Ok(PresenceSettingsResponse {
            visibility,
            exception_count: privacy_exceptions::count(conn, uid, PrivacyExceptionKind::Presence)?,
        })
    }

    pub fn update_my_presence_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        body: UpdatePresenceSettingsBody,
    ) -> Result<PresenceSettingsResponse, AppError> {
        let uid = actor.uid();
        let visibility = relationships::update_presence_settings(conn, uid, body.visibility)?;
        self.presence.user_policy_changed(uid);
        Ok(PresenceSettingsResponse {
            visibility,
            exception_count: privacy_exceptions::count(conn, uid, PrivacyExceptionKind::Presence)?,
        })
    }

    pub fn get_my_read_receipt_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
    ) -> Result<ReadReceiptSettingsResponse, AppError> {
        let uid = actor.uid();
        let visibility = relationships::get_read_receipt_settings(conn, uid)?;
        Ok(ReadReceiptSettingsResponse {
            visibility,
            exception_count: privacy_exceptions::count(
                conn,
                uid,
                PrivacyExceptionKind::ReadReceipts,
            )?,
        })
    }

    pub fn update_my_read_receipt_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        body: UpdateReadReceiptSettingsBody,
    ) -> Result<ReadReceiptSettingsResponse, AppError> {
        let uid = actor.uid();
        let previous = relationships::get_read_receipt_settings(conn, uid)?;
        let visibility = relationships::update_read_receipt_settings(conn, uid, body.visibility)?;
        if previous != visibility {
            read_receipts::broadcast_global_privacy_changed(conn, &self.ws_registry, uid)?;
        }
        Ok(ReadReceiptSettingsResponse {
            visibility,
            exception_count: privacy_exceptions::count(
                conn,
                uid,
                PrivacyExceptionKind::ReadReceipts,
            )?,
        })
    }

    pub fn get_friend_presence_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        peer_uid: i32,
    ) -> Result<FriendPresenceSettingsResponse, AppError> {
        let uid = actor.uid();
        policy::validate_peer_uid(uid, peer_uid)?;
        Ok(FriendPresenceSettingsResponse {
            override_value: relationships::get_friend_presence_settings(conn, uid, peer_uid)?,
        })
    }

    pub fn update_friend_presence_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        peer_uid: i32,
        body: UpdateFriendPresenceSettingsBody,
    ) -> Result<FriendPresenceSettingsResponse, AppError> {
        let uid = actor.uid();
        policy::validate_peer_uid(uid, peer_uid)?;
        let override_value = relationships::update_friend_presence_settings(
            conn,
            uid,
            peer_uid,
            body.override_value,
        )?;
        self.presence.pair_policy_changed(uid, peer_uid);
        Ok(FriendPresenceSettingsResponse { override_value })
    }

    pub fn get_friend_read_receipt_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        peer_uid: i32,
    ) -> Result<FriendReadReceiptSettingsResponse, AppError> {
        let uid = actor.uid();
        policy::validate_peer_uid(uid, peer_uid)?;
        Ok(FriendReadReceiptSettingsResponse {
            override_value: relationships::get_friend_read_receipt_settings(conn, uid, peer_uid)?,
        })
    }

    pub fn update_friend_read_receipt_settings(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        peer_uid: i32,
        body: UpdateFriendReadReceiptSettingsBody,
    ) -> Result<FriendReadReceiptSettingsResponse, AppError> {
        let uid = actor.uid();
        policy::validate_peer_uid(uid, peer_uid)?;
        let previous = relationships::get_friend_read_receipt_settings(conn, uid, peer_uid)?;
        let override_value = relationships::update_friend_read_receipt_settings(
            conn,
            uid,
            peer_uid,
            body.override_value,
        )?;
        if previous != override_value {
            read_receipts::broadcast_pair_privacy_changed(conn, &self.ws_registry, uid, peer_uid)?;
        }
        Ok(FriendReadReceiptSettingsResponse { override_value })
    }

    pub fn get_privacy_exceptions(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        kind: PrivacyExceptionKind,
    ) -> Result<PrivacyExceptionsResponse, AppError> {
        let uid = actor.uid();
        let rows = privacy_exceptions::list(conn, uid, kind)?;
        let uids: Vec<i32> = rows.iter().map(|(peer, _)| *peer).collect();
        let mut summaries = build_member_summary_map(conn, &self.avatars, &uids)?;
        Ok(PrivacyExceptionsResponse {
            exceptions: rows
                .into_iter()
                .map(|(peer, share)| PrivacyException {
                    user: summaries
                        .remove(&peer)
                        .unwrap_or_else(|| missing_user_summary(peer)),
                    share,
                })
                .collect(),
        })
    }

    /// Notify only after both directional updates have committed.
    pub fn clear_privacy_exceptions(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        kind: PrivacyExceptionKind,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        let peers = privacy_exceptions::clear(conn, uid, kind)?;
        if !peers.is_empty() {
            match kind {
                PrivacyExceptionKind::Presence => self.presence.user_policy_changed(uid),
                PrivacyExceptionKind::ReadReceipts => {
                    read_receipts::broadcast_privacy_changed_for_peers(
                        conn,
                        &self.ws_registry,
                        uid,
                        &peers,
                    )?;
                }
            }
        }
        Ok(())
    }
}
