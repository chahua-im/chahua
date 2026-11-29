use crate::dto::users::UserGroupTagInfo;
use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::sql_query;
use diesel::PgConnection;
use serde::Deserialize;
use std::collections::HashMap;

use crate::models::{GroupRole, SpeakingMode};

fn quoted_discuz_schema(conn: &mut PgConnection) -> String {
    let schema = crate::infra::metrics::queries::connection_discuz_schema(conn);
    debug_assert!(crate::config::validate_discuz_schema(&schema).is_ok());
    format!("\"{schema}\"")
}

#[derive(QueryableByName)]
struct GroupIdRow {
    #[diesel(sql_type = diesel::sql_types::Integer)]
    groupid: i32,
}

pub(crate) fn lookup_discuz_group_id(
    conn: &mut PgConnection,
    uid: i32,
) -> QueryResult<Option<i32>> {
    let schema = quoted_discuz_schema(conn);
    sql_query(format!(
        "SELECT groupid FROM {schema}.common_member WHERE uid = $1"
    ))
    .bind::<diesel::sql_types::Integer, _>(uid)
    .get_result::<GroupIdRow>(conn)
    .optional()
    .map(|row| row.map(|row| row.groupid))
}

#[derive(Debug, Clone)]
pub struct UserProfile {
    pub username: Option<String>,
    pub gender: i32,
    pub user_group: Option<UserGroupTagInfo>,
}

pub fn normalize_discuz_username(username: &str) -> String {
    username.trim_end().to_string()
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum UserSearchMode {
    Autocomplete,
    Submitted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUserSearch {
    pub username_prefix: String,
    pub exact_uid: Option<i32>,
}

#[derive(QueryableByName)]
struct UsernameRow {
    #[diesel(sql_type = diesel::sql_types::Integer)]
    uid: i32,
    #[diesel(sql_type = diesel::sql_types::Text)]
    username: String,
}

#[derive(QueryableByName)]
struct DiscuzUserProfileRow {
    #[diesel(sql_type = diesel::sql_types::Integer)]
    uid: i32,
    #[diesel(sql_type = diesel::sql_types::Text)]
    username: String,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Integer>)]
    gender: Option<i32>,
    #[diesel(sql_type = diesel::sql_types::Integer)]
    group_id: i32,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Text>)]
    group_name: Option<String>,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Text>)]
    chat_group_color: Option<String>,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Text>)]
    chat_group_color_dark: Option<String>,
}

impl DiscuzUserProfileRow {
    fn into_profile(self) -> UserProfile {
        UserProfile {
            username: Some(normalize_discuz_username(&self.username)),
            gender: self.gender.unwrap_or(0),
            user_group: Some(UserGroupTagInfo {
                group_id: self.group_id,
                name: self.group_name,
                chat_group_color: self.chat_group_color,
                chat_group_color_dark: self.chat_group_color_dark,
            }),
        }
    }
}

pub struct GroupMemberProfileRow {
    pub uid: i32,
    pub role: GroupRole,
    pub joined_at: DateTime<Utc>,
    pub speaking_mode: SpeakingMode,
    pub profile: UserProfile,
}

#[derive(QueryableByName)]
struct DiscuzGroupMemberRow {
    #[diesel(embed)]
    profile: DiscuzUserProfileRow,
    #[diesel(sql_type = crate::db::schema::sql_types::GroupRole)]
    role: GroupRole,
    #[diesel(sql_type = diesel::sql_types::Timestamptz)]
    joined_at: DateTime<Utc>,
    #[diesel(sql_type = crate::db::schema::sql_types::SpeakingMode)]
    speaking_mode: SpeakingMode,
}

pub struct UserSearchRow {
    pub uid: i32,
    pub profile: UserProfile,
    pub is_excluded: bool,
}

#[derive(QueryableByName)]
struct DiscuzUserSearchRow {
    #[diesel(embed)]
    profile: DiscuzUserProfileRow,
    #[diesel(sql_type = diesel::sql_types::Bool)]
    is_excluded: bool,
}

pub fn parse_user_search_query(
    raw_query: Option<&str>,
    mode: UserSearchMode,
) -> Option<ParsedUserSearch> {
    let query = raw_query?.trim();
    if query.is_empty() {
        return None;
    }

    let exact_uid = (mode == UserSearchMode::Submitted)
        .then(|| query.parse::<i32>().ok())
        .flatten();

    Some(ParsedUserSearch {
        username_prefix: query.to_string(),
        exact_uid,
    })
}

pub fn lookup_usernames(
    conn: &mut PgConnection,
    uids: &[i32],
) -> QueryResult<HashMap<i32, String>> {
    if uids.is_empty() {
        return Ok(HashMap::new());
    }
    let schema = quoted_discuz_schema(conn);
    let rows = sql_query(format!(
        "SELECT uid, username
         FROM {schema}.common_member
         WHERE uid = ANY($1)",
    ))
    .bind::<diesel::sql_types::Array<diesel::sql_types::Integer>, _>(uids)
    .load::<UsernameRow>(conn)?;

    Ok(rows
        .into_iter()
        .map(|row| (row.uid, normalize_discuz_username(&row.username)))
        .collect())
}

pub fn search_group_members(
    conn: &mut PgConnection,
    chat_id: i64,
    after: Option<i32>,
    limit: i64,
    search: Option<&ParsedUserSearch>,
) -> QueryResult<Vec<GroupMemberProfileRow>> {
    let username_prefix = search.map(|search| search.username_prefix.clone());
    let exact_uid = search.and_then(|search| search.exact_uid);

    let schema = quoted_discuz_schema(conn);
    let rows = sql_query(format!(
        "WITH page AS (
             SELECT
                 gm.uid,
                 gm.role,
                 gm.joined_at,
                 gm.speaking_mode,
                 cm.username,
                 cm.groupid AS group_id
             FROM group_membership AS gm
             JOIN {schema}.common_member AS cm
               ON cm.uid = gm.uid
             WHERE gm.chat_id = $1
               AND ($2::int4 IS NULL OR gm.uid > $2)
               AND (
                 $3::text IS NULL
                 OR LOWER(BTRIM(cm.username::text)) LIKE LOWER($3) || '%'
                 OR ($4::bool AND gm.uid = $5)
               )
             ORDER BY gm.uid ASC
             LIMIT $6
         )
         SELECT
             page.uid,
             page.role,
             page.joined_at,
             page.speaking_mode,
             page.username,
             cmp.gender,
             page.group_id,
             cug.grouptitle AS group_name,
             uge.chat_group_color,
             uge.chat_group_color_dark
         FROM page
         LEFT JOIN {schema}.common_member_profile AS cmp
           ON page.uid = cmp.uid
         LEFT JOIN {schema}.common_usergroup AS cug
           ON page.group_id = cug.groupid
         LEFT JOIN usergroup_extra AS uge
           ON page.group_id = uge.groupid
         ORDER BY page.uid ASC",
    ))
    .bind::<diesel::sql_types::BigInt, _>(chat_id)
    .bind::<diesel::sql_types::Nullable<diesel::sql_types::Integer>, _>(after)
    .bind::<diesel::sql_types::Nullable<diesel::sql_types::Text>, _>(username_prefix)
    .bind::<diesel::sql_types::Bool, _>(exact_uid.is_some())
    .bind::<diesel::sql_types::Nullable<diesel::sql_types::Integer>, _>(exact_uid)
    .bind::<diesel::sql_types::BigInt, _>(limit)
    .load::<DiscuzGroupMemberRow>(conn)?;

    Ok(rows
        .into_iter()
        .map(|row| GroupMemberProfileRow {
            uid: row.profile.uid,
            role: row.role,
            joined_at: row.joined_at,
            speaking_mode: row.speaking_mode,
            profile: row.profile.into_profile(),
        })
        .collect())
}

pub fn search_users_with_profiles(
    conn: &mut PgConnection,
    username_prefix: &str,
    allow_prefix_search: bool,
    exact_uid: Option<i32>,
    limit: i64,
    exclude_chat_id: Option<i64>,
) -> QueryResult<Vec<UserSearchRow>> {
    if !allow_prefix_search && exact_uid.is_none() {
        return Ok(Vec::new());
    }

    let schema = quoted_discuz_schema(conn);
    // Keep only cm.uid inside the OFFSET 0 subquery so PostgreSQL uses an
    // Index-Only Scan on idx_common_member_username_prefix before LIMIT.
    let rows = sql_query(format!(
        "WITH prefix_uids AS (
             SELECT matches.uid
             FROM (
                 SELECT cm.uid
                 FROM {schema}.common_member AS cm
                 WHERE $1::bool
                   AND LOWER(BTRIM(cm.username::text)) LIKE LOWER($2) || '%'
                 OFFSET 0
             ) AS matches
             ORDER BY matches.uid ASC
             LIMIT $3
         ),
         combined_uids AS (
             SELECT $4::int4 AS uid, 0 AS sort_rank
             WHERE $4::int4 IS NOT NULL
             UNION ALL
             SELECT uid, 1 AS sort_rank
             FROM prefix_uids
             WHERE $4::int4 IS NULL OR uid <> $4
         )
         SELECT
             cm.uid,
             cm.username,
             cmp.gender,
             cm.groupid AS group_id,
             cug.grouptitle AS group_name,
             uge.chat_group_color,
             uge.chat_group_color_dark,
             (gm.uid IS NOT NULL) AS is_excluded
         FROM combined_uids AS c
         JOIN {schema}.common_member AS cm
           ON cm.uid = c.uid
         LEFT JOIN {schema}.common_member_profile AS cmp
           ON cm.uid = cmp.uid
         LEFT JOIN {schema}.common_usergroup AS cug
           ON cm.groupid = cug.groupid
         LEFT JOIN usergroup_extra AS uge
           ON cm.groupid = uge.groupid
         LEFT JOIN group_membership AS gm
           ON $5::int8 IS NOT NULL AND gm.chat_id = $5 AND gm.uid = cm.uid
         ORDER BY c.sort_rank ASC, cm.uid ASC",
    ))
    .bind::<diesel::sql_types::Bool, _>(allow_prefix_search)
    .bind::<diesel::sql_types::Text, _>(username_prefix)
    .bind::<diesel::sql_types::BigInt, _>(limit)
    .bind::<diesel::sql_types::Nullable<diesel::sql_types::Integer>, _>(exact_uid)
    .bind::<diesel::sql_types::Nullable<diesel::sql_types::BigInt>, _>(exclude_chat_id)
    .load::<DiscuzUserSearchRow>(conn)?;

    Ok(rows
        .into_iter()
        .map(|row| UserSearchRow {
            uid: row.profile.uid,
            profile: row.profile.into_profile(),
            is_excluded: row.is_excluded,
        })
        .collect())
}

pub fn lookup_user_profiles(
    conn: &mut diesel::PgConnection,
    uids: &[i32],
) -> QueryResult<HashMap<i32, UserProfile>> {
    let started = std::time::Instant::now();
    let metrics = crate::infra::metrics::queries::connection_metrics(conn);
    let schema = quoted_discuz_schema(conn);
    let result = (|| {
        if uids.is_empty() {
            return Ok(HashMap::new());
        }

        let rows = sql_query(format!(
            "SELECT
                 cm.uid,
                 cm.username,
                 cmp.gender,
                 cm.groupid AS group_id,
                 cug.grouptitle AS group_name,
                 uge.chat_group_color,
                 uge.chat_group_color_dark
             FROM {schema}.common_member AS cm
             LEFT JOIN {schema}.common_member_profile AS cmp
               ON cm.uid = cmp.uid
             LEFT JOIN {schema}.common_usergroup AS cug
               ON cm.groupid = cug.groupid
             LEFT JOIN usergroup_extra AS uge
               ON cm.groupid = uge.groupid
             WHERE cm.uid = ANY($1)",
        ))
        .bind::<diesel::sql_types::Array<diesel::sql_types::Integer>, _>(uids)
        .load::<DiscuzUserProfileRow>(conn)?;

        Ok(rows
            .into_iter()
            .map(|row| (row.uid, row.into_profile()))
            .collect())
    })();
    if let Some(metrics) = metrics {
        metrics.record_profile_lookup(uids.len(), started, result.is_ok());
    }
    result
}

#[cfg(test)]
mod tests;
