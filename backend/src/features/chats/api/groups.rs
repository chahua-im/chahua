use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use super::super::dto::groups::{
    AvatarUploadUrlRequest, AvatarUploadUrlResponse, ChatMembershipChangeKind,
    ChatNotificationSettingResponse, CommonGroup, CreateChatBody, CreateChatResponse,
    GroupInfoResponse, GroupSearchMode, GroupSelectorItem, GroupSelectorScope,
    ListCommonGroupsResponse, ListGroupsQuery, ListGroupsResponse, MuteBody, MuteResponse,
    UpdateChatBody, UpdateNotificationSettingRequest,
};
use super::super::dto::speaking::{GroupSpeakingModeResponse, UpdateSpeakingModeRequest};
use crate::errors::AppError;
use crate::features::authorization::{
    Action as AuthzAction, Actor, ChatAdmin, ChatMember, Resource as AuthzResource,
};
use crate::features::notifications::preferences::{
    load_chat_notification_setting, publish_chat_notification_setting,
    update_chat_notification_setting, ChatNotificationCommand,
};
use crate::metrics::Metrics;
use crate::models::{GroupKind, GroupVisibility, MediaPurpose, NewGroup, NewMedia};
use crate::utils::ids;
use crate::utils::pagination::validate_limit;

use super::super::{db, groups, policy, speaking};
use super::ChatsApi;

const MAX_GROUP_SELECTOR_LIMIT: i64 = 50;

impl ChatsApi {
    /// Creates a public group with its creator as the first admin, then wakes sync.
    pub async fn create_group(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        body: CreateChatBody,
    ) -> Result<CreateChatResponse, AppError> {
        let uid = actor.uid();
        self.authz_service.require_permission(
            conn,
            uid,
            AuthzAction::ChatCreate,
            AuthzResource::Global,
        )?;

        let id = ids::next_gid(&self.id_gen).await.map_err(|error| {
            tracing::error!("ferroid next_gid: {:?}", error);
            AppError::Internal("ID generation failed")
        })?;
        let now = Utc::now();
        let name = body
            .name
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_default();

        let group = NewGroup {
            id,
            name,
            description: None,
            avatar_image_id: None,
            created_at: now,
            visibility: GroupVisibility::Public,
            kind: GroupKind::Group,
            dm_uid1: None,
            dm_uid2: None,
        };
        db::insert_group(conn, &group, uid)?;
        super::super::chat::publish_membership_changed(
            &self.ws_registry,
            uid,
            id,
            ChatMembershipChangeKind::GroupCreated,
        );

        Ok(CreateChatResponse {
            id,
            name: (!group.name.is_empty()).then_some(group.name),
            created_at: now,
        })
    }

    /// Lists selector results within the requested membership or visibility scope.
    pub fn list_groups(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: ListGroupsQuery,
    ) -> Result<ListGroupsResponse, AppError> {
        let uid = actor.uid();
        let limit = validate_limit(query.limit, MAX_GROUP_SELECTOR_LIMIT);
        let scope = query.scope.unwrap_or(GroupSelectorScope::Joined);
        let search = policy::parse_group_search_query(
            query.q.as_deref(),
            query.mode.unwrap_or(GroupSearchMode::Autocomplete),
        );

        let mut rows = db::load_groups(conn, uid, scope, query.after, search, limit)?;
        let has_more = rows.len() as i64 > limit;
        rows.truncate(limit as usize);
        let next_cursor = has_more
            .then(|| rows.last().map(|(id, _, _, _, _, _)| *id))
            .flatten();

        Ok(ListGroupsResponse {
            groups: rows
                .into_iter()
                .map(
                    |(id, name, description, avatar_key, visibility, role)| GroupSelectorItem {
                        id,
                        name,
                        description,
                        avatar: avatar_key.map(|key| self.media.public_url(&key)),
                        visibility,
                        role,
                    },
                )
                .collect(),
            next_cursor,
        })
    }

    pub fn list_common_groups(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        uid: i32,
        after: Option<i64>,
        limit: Option<i64>,
    ) -> Result<ListCommonGroupsResponse, AppError> {
        let limit = validate_limit(limit, MAX_GROUP_SELECTOR_LIMIT);
        let mut rows = groups::common_group_page(conn, actor.uid(), uid, after, limit)?;
        let next_cursor = (rows.len() > limit as usize).then(|| rows[limit as usize - 1].0);
        rows.truncate(limit as usize);
        Ok(ListCommonGroupsResponse {
            groups: rows
                .into_iter()
                .map(|(id, name, key)| CommonGroup {
                    id,
                    name,
                    avatar: key.map(|key| self.media.public_url(&key)),
                })
                .collect(),
            next_cursor,
        })
    }

    pub fn get_group(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
    ) -> Result<GroupInfoResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        groups::load_group_info(
            conn,
            &self.media,
            &self.avatars,
            member.chat_id(),
            member.uid(),
        )
    }

    /// Signs an avatar upload for a chat admin before storing its media record.
    pub async fn create_avatar_upload_url(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        payload: AvatarUploadUrlRequest,
    ) -> Result<AvatarUploadUrlResponse, AppError> {
        policy::validate_avatar(&payload)?;
        let admin = ChatAdmin::authorize(conn, actor, chat_id)?;
        let chat_id = admin.chat_id();

        let id = ids::next_message_id(&self.id_gen).await.map_err(|error| {
            tracing::error!("next_message_id for group avatar: {:?}", error);
            AppError::Internal("Failed to generate ID")
        })?;
        let s3_item_id = uuid::Uuid::new_v4().to_string();
        let storage_key = self.media.attachment_key(&payload.filename, &s3_item_id);
        let presigned_upload = self
            .media
            .presign_upload(
                &storage_key,
                &payload.content_type,
                payload.size,
                None,
                chrono::Duration::minutes(15),
            )
            .await?;

        db::insert_avatar(
            conn,
            &NewMedia {
                id,
                content_type: payload.content_type,
                storage_key,
                size: payload.size,
                created_at: Utc::now(),
                deleted_at: None,
                file_name: payload.filename,
                width: payload.width,
                height: payload.height,
                purpose: MediaPurpose::Avatar,
                reference: Some(chat_id.to_string()),
            },
        )?;

        Ok(AvatarUploadUrlResponse {
            image_id: id.to_string(),
            upload_url: presigned_upload.upload_url,
            upload_headers: presigned_upload.upload_headers,
        })
    }

    /// Applies an admin edit and broadcasts membership policy changes only after commit.
    pub fn update_group(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        body: UpdateChatBody,
    ) -> Result<GroupInfoResponse, AppError> {
        let admin = ChatAdmin::authorize(conn, actor, chat_id)?;
        let (chat_id, uid) = (admin.chat_id(), admin.uid());
        let policy_changed = body.membership_message_visibility.is_some();
        db::update_group(conn, chat_id, body)?;

        if policy_changed {
            crate::features::messages::system_messages::broadcast_policy(
                conn,
                &self.ws_registry,
                chat_id,
            )?;
        }
        groups::load_group_info(conn, &self.media, &self.avatars, chat_id, uid)
    }

    pub fn mute(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        body: MuteBody,
    ) -> Result<MuteResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let (chat_id, uid) = (member.chat_id(), member.uid());
        let _update = crate::features::notifications::preferences::lock_notification_update(uid);
        let setting = conn.transaction::<_, AppError, _>(|conn| {
            update_chat_notification_setting(
                conn,
                chat_id,
                uid,
                ChatNotificationCommand::LegacyMute {
                    duration_seconds: body.duration_seconds,
                },
                Utc::now(),
            )?;
            load_chat_notification_setting(conn, chat_id, uid)
        })?;
        let muted_until = setting
            .muted_until
            .expect("legacy mute always writes an expiry or permanent timestamp");
        publish_chat_notification_setting(&self.ws_registry, uid, setting);
        Ok(MuteResponse { muted_until })
    }

    pub fn unmute(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
    ) -> Result<(), AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let (chat_id, uid) = (member.chat_id(), member.uid());
        let _update = crate::features::notifications::preferences::lock_notification_update(uid);
        let setting = conn.transaction::<_, AppError, _>(|conn| {
            update_chat_notification_setting(
                conn,
                chat_id,
                uid,
                ChatNotificationCommand::LegacyUnmuteAndUnarchive,
                Utc::now(),
            )?;
            load_chat_notification_setting(conn, chat_id, uid)
        })?;
        publish_chat_notification_setting(&self.ws_registry, uid, setting);
        Ok(())
    }

    /// Holds the per-user notification lock through the committed setting's publication.
    pub fn update_notification_setting(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        body: UpdateNotificationSettingRequest,
    ) -> Result<ChatNotificationSettingResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let (chat_id, uid) = (member.chat_id(), member.uid());
        let _update = crate::features::notifications::preferences::lock_notification_update(uid);
        let command = body.try_into()?;
        let setting = conn.transaction::<_, AppError, _>(|conn| {
            update_chat_notification_setting(conn, chat_id, uid, command, Utc::now())?;
            load_chat_notification_setting(conn, chat_id, uid)
        })?;
        publish_chat_notification_setting(&self.ws_registry, uid, setting.clone());
        Ok(setting)
    }

    pub async fn update_speaking_mode(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        body: UpdateSpeakingModeRequest,
        metrics: &Arc<Metrics>,
    ) -> Result<GroupSpeakingModeResponse, AppError> {
        let updated = self
            .apply_speaking_update(conn, metrics, |conn| {
                speaking::update_group_mode(conn, chat_id, actor, body.speaking_mode)
            })
            .await?;
        speaking::broadcast_group_mode(conn, &self.ws_registry, chat_id)?;
        Ok(updated)
    }
}
