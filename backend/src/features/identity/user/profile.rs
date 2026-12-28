use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::sql_query;
use diesel::sql_types::{Array, BigInt, Integer, Nullable, Text};
use std::collections::HashSet;
use url::Url;

use super::{quoted_discuz_schema, DiscuzUserProfileRow};
use crate::features::chats::groups::common_groups;
use crate::features::identity::dto::users::{
    MemberSummary, ProfileGroupMembership, ProfileMedal, ProfileMemberManagement,
    ProfileMembershipResponse, UserProfileResponse,
};
use crate::models::{GroupKind, GroupRole, SpeakingMode};
use crate::schema::{group_membership, groups};

pub(in crate::features) fn active_medals(medals: &str, now: i64) -> HashSet<i32> {
    // Discuz stores permanent medals as IDs and timed medals as ID|UnixSeconds.
    medals
        .split('\t')
        .filter_map(|entry| {
            let (id, expiry) = entry.split_once('|').unwrap_or((entry, ""));
            let id: i32 = id.parse().ok()?;
            let expiry: i64 = if expiry.is_empty() {
                0
            } else {
                expiry.parse().ok()?
            };
            (id > 0 && (expiry == 0 || expiry > now)).then_some(id)
        })
        .collect()
}

#[derive(QueryableByName)]
struct ProfileRow {
    #[diesel(embed)]
    identity: DiscuzUserProfileRow,
    #[diesel(sql_type = BigInt)]
    regdate: i64,
    #[diesel(sql_type = Nullable<Text>)]
    sightml: Option<String>,
    #[diesel(sql_type = Nullable<Text>)]
    customstatus: Option<String>,
    #[diesel(sql_type = Nullable<Text>)]
    medals: Option<String>,
}

#[derive(QueryableByName)]
struct MedalRow {
    #[diesel(sql_type = Integer)]
    medalid: i32,
    #[diesel(sql_type = Text)]
    name: String,
    #[diesel(sql_type = Text)]
    image: String,
}

fn image_url(path: &str, base: &Url) -> Option<String> {
    let path = path.trim();
    if path.is_empty() {
        return None;
    }
    base.join(path)
        .ok()
        .filter(|url| matches!(url.scheme(), "https" | "http"))
        .map(String::from)
}

// Check both memberships in the same snapshot, including when viewing oneself.
pub(in crate::features::identity) fn membership(
    conn: &mut PgConnection,
    viewer: i32,
    uid: i32,
    id: i64,
) -> QueryResult<Option<ProfileGroupMembership>> {
    let viewer_membership = diesel::alias!(crate::schema::group_membership as viewer_membership);
    let Some((name, joined_at, viewer_role, role, speaking_mode, group_speaking_mode)) =
        groups::table
            .inner_join(group_membership::table.on(group_membership::chat_id.eq(groups::id)))
            .inner_join(
                viewer_membership.on(viewer_membership
                    .field(group_membership::chat_id)
                    .eq(groups::id)),
            )
            .filter(groups::id.eq(id))
            .filter(groups::kind.eq(GroupKind::Group))
            .filter(group_membership::uid.eq(uid))
            .filter(viewer_membership.field(group_membership::uid).eq(viewer))
            .select((
                groups::name,
                group_membership::joined_at,
                viewer_membership.field(group_membership::role),
                group_membership::role,
                group_membership::speaking_mode,
                groups::speaking_mode,
            ))
            .first::<(
                String,
                DateTime<Utc>,
                GroupRole,
                GroupRole,
                SpeakingMode,
                SpeakingMode,
            )>(conn)
            .optional()?
    else {
        return Ok(None);
    };
    // Management is a display hint. Writes still authorize against current membership.
    let management =
        (viewer != uid && viewer_role == GroupRole::Admin).then_some(ProfileMemberManagement {
            role,
            speaking_mode,
            group_speaking_mode,
        });
    Ok(Some(ProfileGroupMembership {
        name,
        joined_at,
        management,
    }))
}

pub(in crate::features::identity) fn profile_membership(
    conn: &mut PgConnection,
    viewer: i32,
    uid: i32,
    group_id: Option<i64>,
) -> QueryResult<ProfileMembershipResponse> {
    Ok(ProfileMembershipResponse {
        group_membership: group_id
            .map(|id| membership(conn, viewer, uid, id))
            .transpose()?
            .flatten(),
        common_group_count: if viewer == uid {
            0
        } else {
            common_groups(viewer, uid).count().get_result(conn)?
        },
    })
}

pub(in crate::features::identity) fn load_profile(
    conn: &mut PgConnection,
    viewer: i32,
    uid: i32,
    group_id: Option<i64>,
    medal_base: &Url,
) -> QueryResult<Option<UserProfileResponse>> {
    // The Discuz schema is connection-specific. Keep card-only fields out of batch lookups.
    let schema = quoted_discuz_schema(conn);
    let Some(row) = sql_query(format!(
        "SELECT m.uid, m.username, p.gender, m.groupid AS group_id, g.grouptitle AS group_name,
                e.chat_group_color, e.chat_group_color_dark, m.regdate, f.sightml, f.customstatus, f.medals
         FROM {schema}.common_member m
         LEFT JOIN {schema}.common_member_profile p USING (uid)
         LEFT JOIN {schema}.common_member_field_forum f USING (uid)
         LEFT JOIN {schema}.common_usergroup g ON g.groupid = m.groupid
         LEFT JOIN usergroup_extra e ON e.groupid = m.groupid
         WHERE m.uid = $1"
    )).bind::<Integer, _>(uid).get_result::<ProfileRow>(conn).optional()? else {
        return Ok(None);
    };
    let profile = row.identity.into_profile();
    let ids = active_medals(
        row.medals.as_deref().unwrap_or_default(),
        Utc::now().timestamp(),
    );
    let medals = if ids.is_empty() {
        Vec::new()
    } else {
        sql_query(format!(
            "SELECT medalid, name, image FROM {schema}.forum_medal
             WHERE available = 1 AND medalid = ANY($1) ORDER BY displayorder, medalid"
        ))
        .bind::<Array<Integer>, _>(ids.into_iter().collect::<Vec<_>>())
        .load::<MedalRow>(conn)?
        .into_iter()
        .map(|medal| ProfileMedal {
            id: medal.medalid,
            name: medal.name,
            image_url: image_url(&medal.image, medal_base),
        })
        .collect()
    };
    let membership = profile_membership(conn, viewer, uid, group_id)?;
    Ok(Some(UserProfileResponse {
        user: MemberSummary {
            uid,
            username: profile.username,
            gender: profile.gender,
            user_group: profile.user_group,
            avatar_url: None,
        },
        registered_at: (row.regdate > 0)
            .then(|| DateTime::from_timestamp(row.regdate, 0))
            .flatten(),
        signature: row.sightml.filter(|text| !text.trim().is_empty()),
        custom_status: row.customstatus.filter(|text| !text.trim().is_empty()),
        medals,
        group_membership: membership.group_membership,
        common_group_count: membership.common_group_count,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn medal_image_resolves_relative_and_absolute_urls_only() {
        let base = Url::parse("https://forum.example/medals/").unwrap();
        assert_eq!(
            image_url("badge 3.gif", &base).as_deref(),
            Some("https://forum.example/medals/badge%203.gif")
        );
        assert_eq!(
            image_url("https://cdn.example/4.png", &base).as_deref(),
            Some("https://cdn.example/4.png")
        );
        assert_eq!(image_url(" ", &base), None);
        assert_eq!(image_url("data:text/plain,1", &base), None);
    }
}
