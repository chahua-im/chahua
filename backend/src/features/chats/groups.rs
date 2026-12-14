use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use super::dto::groups::{
    AvatarUploadUrlRequest, AvatarUploadUrlResponse, ChatNotificationSettingResponse,
    CreateChatBody, CreateChatResponse, GroupInfoResponse, GroupSearchMode, GroupSelectorItem,
    GroupSelectorScope, ListGroupsQuery, ListGroupsResponse, MuteBody, MuteResponse,
    UpdateChatBody, UpdateNotificationSettingRequest,
};
use super::dto::speaking::{GroupSpeakingModeResponse, UpdateSpeakingModeRequest};
use crate::errors::AppError;
use crate::features::authorization::{Action as AuthzAction, Resource as AuthzResource};
use crate::features::notifications::preferences::{
    load_chat_notification_setting, load_notification_defaults, publish_chat_notification_setting,
    update_chat_notification_setting, ChatNotificationCommand, ChatNotificationSetting,
};
use crate::models::{GroupKind, GroupRole, GroupVisibility, MediaPurpose, NewGroup, NewMedia};
use crate::schema::group_membership;
use crate::utils::ids;
use crate::utils::pagination::validate_limit;

use super::members::{check_membership, require_admin_role};
use super::{db, policy, speaking, Chats};

const MAX_GROUP_SELECTOR_LIMIT: i64 = 50;

pub fn load_requester_group_role(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
) -> Result<Option<GroupRole>, AppError> {
    use crate::schema::group_membership::dsl as gm_dsl;

    Ok(group_membership::table
        .filter(gm_dsl::chat_id.eq(chat_id).and(gm_dsl::uid.eq(uid)))
        .select(gm_dsl::role)
        .first(conn)
        .optional()?)
}

impl Chats {
    /// Builds group details for members and invite previews. Callers authorize access.
    pub(super) fn load_group_info(
        &self,
        conn: &mut PgConnection,
        chat_id: i64,
        requester_uid: i32,
    ) -> Result<GroupInfoResponse, AppError> {
        let group = db::load_chat(conn, chat_id)?;
        let avatar_image = match group.avatar_image_id {
            Some(image_id) => db::load_group_avatar(conn, image_id)?,
            None => None,
        };

        let my_role = load_requester_group_role(conn, chat_id, requester_uid)?;
        let (archived, notification_setting, my_speaking_mode) = group_membership::table
            .filter(
                group_membership::chat_id
                    .eq(chat_id)
                    .and(group_membership::uid.eq(requester_uid)),
            )
            .select((
                group_membership::archived,
                (
                    group_membership::muted_until,
                    group_membership::mute_override,
                ),
                group_membership::speaking_mode.nullable(),
            ))
            .first::<(
                bool,
                ChatNotificationSetting,
                Option<crate::models::SpeakingMode>,
            )>(conn)
            .optional()?
            .unwrap_or((
                false,
                ChatNotificationSetting {
                    muted_until: None,
                    mute_override: None,
                },
                None,
            ));
        let defaults = load_notification_defaults(conn, requester_uid)?;

        let peer = if group.kind == GroupKind::Dm {
            let peer_uid = if group.dm_uid1 == Some(requester_uid) {
                group.dm_uid2
            } else {
                group.dm_uid1
            };
            if let Some(peer_uid) = peer_uid {
                let mut summaries = crate::features::identity::users::build_member_summary_map(
                    conn,
                    &self.avatars,
                    &[peer_uid],
                )?;
                summaries.remove(&peer_uid)
            } else {
                None
            }
        } else {
            None
        };

        Ok(GroupInfoResponse {
            id: group.id,
            name: group.name,
            description: group.description,
            avatar_image_id: group.avatar_image_id,
            avatar: avatar_image
                .as_ref()
                .map(|image| self.media.public_url(&image.storage_key)),
            visibility: group.visibility,
            created_at: group.created_at,
            archived,
            muted_until: notification_setting.muted_until,
            mute_override: notification_setting.mute_override,
            is_muted: notification_setting.is_muted(group.kind, defaults, Utc::now()),
            membership_message_policy: super::dto::groups::MembershipMessagePolicy {
                visibility: group.membership_message_visibility,
                can_view: group.kind == GroupKind::Dm
                    || group.membership_message_visibility.allows(my_role.as_ref()),
            },
            speaking_mode: group.speaking_mode,
            my_speaking_mode,
            effective_speaking_mode: my_role
                .as_ref()
                .zip(my_speaking_mode)
                .map(|(role, mode)| speaking::effective_mode(role, group.speaking_mode, mode)),
            my_role,
            kind: group.kind,
            peer,
        })
    }

    /// Creates a public group with its creator as the first admin, then wakes sync.
    pub async fn create_group(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        body: CreateChatBody,
    ) -> Result<CreateChatResponse, AppError> {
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
        self.ws_registry.wake_message_sync(&[uid], id);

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
        uid: i32,
        query: ListGroupsQuery,
    ) -> Result<ListGroupsResponse, AppError> {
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

    pub fn get_group(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
    ) -> Result<GroupInfoResponse, AppError> {
        check_membership(conn, chat_id, uid)?;
        self.load_group_info(conn, chat_id, uid)
    }

    /// Signs an avatar upload for a chat admin before storing its media record.
    pub async fn create_avatar_upload_url(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        payload: AvatarUploadUrlRequest,
    ) -> Result<AvatarUploadUrlResponse, AppError> {
        policy::validate_avatar(&payload)?;
        require_admin_role(conn, chat_id, uid)?;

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
        uid: i32,
        chat_id: i64,
        body: UpdateChatBody,
    ) -> Result<GroupInfoResponse, AppError> {
        require_admin_role(conn, chat_id, uid)?;
        let current_group = db::load_chat(conn, chat_id)?;
        if body.membership_message_visibility.is_some() && current_group.kind != GroupKind::Group {
            return Err(AppError::BadRequest(
                "Membership message visibility is only available for groups",
            ));
        }
        if let Some(Some(image_id)) = body.avatar_image_id {
            if !db::avatar_exists(conn, image_id)? {
                return Err(AppError::BadRequest("Invalid avatar image"));
            }
        }

        let policy_changed = body.membership_message_visibility.is_some();
        db::update_group(conn, &current_group, body)?;

        if policy_changed {
            crate::features::messages::system_messages::broadcast_policy(
                conn,
                &self.ws_registry,
                chat_id,
            )?;
        }
        self.load_group_info(conn, chat_id, uid)
    }

    pub fn mute(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        body: MuteBody,
    ) -> Result<MuteResponse, AppError> {
        check_membership(conn, chat_id, uid)?;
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

    pub fn unmute(&self, conn: &mut PgConnection, uid: i32, chat_id: i64) -> Result<(), AppError> {
        check_membership(conn, chat_id, uid)?;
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
        uid: i32,
        chat_id: i64,
        body: UpdateNotificationSettingRequest,
    ) -> Result<ChatNotificationSettingResponse, AppError> {
        check_membership(conn, chat_id, uid)?;
        let _update = crate::features::notifications::preferences::lock_notification_update(uid);
        let command = body.try_into()?;
        let setting = conn.transaction::<_, AppError, _>(|conn| {
            update_chat_notification_setting(conn, chat_id, uid, command, Utc::now())?;
            load_chat_notification_setting(conn, chat_id, uid)
        })?;
        publish_chat_notification_setting(&self.ws_registry, uid, setting.clone());
        Ok(setting)
    }

    pub fn update_speaking_mode(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        chat_id: i64,
        body: UpdateSpeakingModeRequest,
    ) -> Result<GroupSpeakingModeResponse, AppError> {
        let updated = speaking::update_group_mode(conn, chat_id, uid, body.speaking_mode)?;
        speaking::broadcast_group_mode(conn, &self.ws_registry, chat_id)?;
        Ok(updated)
    }
}
