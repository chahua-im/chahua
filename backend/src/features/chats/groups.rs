use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use crate::errors::AppError;
use crate::features::identity::avatars::AvatarService;
use crate::features::media::storage::MediaStore;
use crate::features::notifications::preferences::{
    load_notification_defaults, ChatNotificationSetting,
};
use crate::models::{GroupKind, GroupRole};
use crate::schema::{group_membership, groups, media};

use super::dto::groups::{GroupInfoResponse, MembershipMessagePolicy};
use super::{db, speaking};

/// Count and list the same intersection, including archived and private groups.
pub(in crate::features) fn common_groups(
    viewer: i32,
    uid: i32,
) -> groups::BoxedQuery<'static, diesel::pg::Pg> {
    let mine = diesel::alias!(crate::schema::group_membership as mine);
    let shared = group_membership::table
        .inner_join(
            mine.on(mine
                .field(group_membership::chat_id)
                .eq(group_membership::chat_id)),
        )
        .filter(mine.field(group_membership::uid).eq(viewer))
        .filter(group_membership::uid.eq(uid))
        .select(group_membership::chat_id);
    groups::table
        .filter(groups::kind.eq(GroupKind::Group))
        .filter(groups::id.eq_any(shared))
        .into_boxed()
}

pub(super) fn common_group_page(
    conn: &mut PgConnection,
    viewer: i32,
    uid: i32,
    after: Option<i64>,
    limit: i64,
) -> QueryResult<Vec<(i64, String, Option<String>)>> {
    if viewer == uid {
        return Ok(Vec::new());
    }
    let mut query = common_groups(viewer, uid);
    if let Some(cursor) = after {
        query = query.filter(groups::id.gt(cursor));
    }
    query
        .left_join(
            media::table.on(groups::avatar_image_id
                .eq(media::id.nullable())
                .and(media::deleted_at.is_null())),
        )
        .select((groups::id, groups::name, media::storage_key.nullable()))
        .order_by(groups::id.asc())
        .limit(limit + 1)
        .load(conn)
}

pub(in crate::features) fn load_requester_group_role(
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

/// Builds group details for members and invite previews. Callers authorize access.
pub(super) fn load_group_info(
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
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
                avatars,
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
            .map(|image| media.public_url(&image.storage_key)),
        visibility: group.visibility,
        created_at: group.created_at,
        archived,
        muted_until: notification_setting.muted_until,
        mute_override: notification_setting.mute_override,
        is_muted: notification_setting.is_muted(group.kind, defaults, Utc::now()),
        membership_message_policy: MembershipMessagePolicy {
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
