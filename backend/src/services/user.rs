use crate::dto::users::UserGroupTagInfo;
use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::sql_query;
use diesel::sql_types::{BigInt, Integer, Nullable, Text};
use diesel::PgConnection;
use serde::Deserialize;
use std::collections::HashMap;

use crate::{
    dto::{groups::MembershipMessagePolicy, users::ChatSettings},
    models::{GroupKind, GroupRole, MembershipMessageVisibility, SpeakingMode},
};

pub fn quoted_discuz_schema(conn: &mut PgConnection) -> String {
    let schema = crate::metrics::queries::connection_discuz_schema(conn);
    debug_assert!(crate::config::validate_discuz_schema(&schema).is_ok());
    format!("\"{schema}\"")
}

#[derive(QueryableByName)]
struct GroupIdRow {
    #[diesel(sql_type = diesel::sql_types::Integer)]
    groupid: i32,
}

pub(super) fn lookup_discuz_group_id(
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

pub fn load_chat_settings(
    conn: &mut PgConnection,
    uid: i32,
) -> QueryResult<crate::dto::users::ChatSettings> {
    use crate::schema::user_extra;
    let (show_membership_messages, show_unread_message_count) = user_extra::table
        .find(uid)
        .select((
            user_extra::show_membership_messages,
            user_extra::show_unread_message_count,
        ))
        .first::<(bool, bool)>(conn)
        .optional()?
        .unwrap_or((true, false));
    Ok(crate::dto::users::ChatSettings {
        show_membership_messages,
        show_unread_message_count,
    })
}

/// Read the account preference, group policy and current role in one query.
pub fn load_chat_settings_for_chat(
    conn: &mut PgConnection,
    uid: i32,
    chat_id: i64,
) -> QueryResult<(ChatSettings, GroupKind, MembershipMessagePolicy)> {
    let viewer = load_chat_viewer(conn, uid, chat_id)?.ok_or(diesel::result::Error::NotFound)?;
    Ok((viewer.settings, viewer.kind, viewer.policy))
}

pub(crate) struct ChatViewer {
    pub settings: ChatSettings,
    pub kind: GroupKind,
    pub policy: MembershipMessagePolicy,
    pub role: Option<GroupRole>,
    pub joined_at: Option<DateTime<Utc>>,
}

pub(crate) fn load_chat_viewer(
    conn: &mut PgConnection,
    uid: i32,
    chat_id: i64,
) -> QueryResult<Option<ChatViewer>> {
    use crate::schema::{group_membership, groups, user_extra};
    let row = groups::table
        .left_join(user_extra::table.on(user_extra::uid.eq(uid)))
        .left_join(
            group_membership::table.on(group_membership::chat_id
                .eq(groups::id)
                .and(group_membership::uid.eq(uid))),
        )
        .filter(groups::id.eq(chat_id))
        .select((
            groups::kind,
            user_extra::show_membership_messages.nullable(),
            user_extra::show_unread_message_count.nullable(),
            groups::membership_message_visibility,
            group_membership::role.nullable(),
            group_membership::joined_at.nullable(),
        ))
        .first::<(
            GroupKind,
            Option<bool>,
            Option<bool>,
            MembershipMessageVisibility,
            Option<GroupRole>,
            Option<DateTime<Utc>>,
        )>(conn)
        .optional()?;
    Ok(row.map(
        |(kind, show, show_unread_message_count, visibility, role, joined_at)| ChatViewer {
            settings: ChatSettings {
                show_membership_messages: show.unwrap_or(true),
                show_unread_message_count: show_unread_message_count.unwrap_or(false),
            },
            kind,
            policy: MembershipMessagePolicy {
                visibility,
                can_view: kind == GroupKind::Dm || visibility.allows(role.as_ref()),
            },
            role,
            joined_at,
        },
    ))
}

pub fn save_chat_settings(
    conn: &mut PgConnection,
    uid: i32,
    settings: crate::dto::users::UpdateChatSettings,
) -> QueryResult<crate::dto::users::ChatSettings> {
    use crate::models::NewUserExtra;
    use crate::schema::user_extra;
    conn.transaction(|conn| {
        diesel::insert_into(user_extra::table)
            .values(NewUserExtra::new(uid, chrono::Utc::now().naive_utc()))
            .on_conflict(user_extra::uid)
            .do_nothing()
            .execute(conn)?;
        // Diesel's optional changeset writes only supplied fields, never a stale sibling.
        if settings.show_membership_messages.is_some()
            || settings.show_unread_message_count.is_some()
        {
            diesel::update(user_extra::table.find(uid))
                .set(settings)
                .execute(conn)?;
        }
        load_chat_settings(conn, uid)
    })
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
    #[diesel(sql_type = crate::schema::sql_types::GroupRole)]
    role: GroupRole,
    #[diesel(sql_type = diesel::sql_types::Timestamptz)]
    joined_at: DateTime<Utc>,
    #[diesel(sql_type = crate::schema::sql_types::SpeakingMode)]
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

// Lowercase using the column's ICU collation, then compare in UTF-8 byte order.
const NORMALIZED_USERNAME: &str = r#"(lower(btrim(cm.username::text)) COLLATE "C")"#;

fn next_utf8_prefix(low: &str) -> Option<String> {
    let (byte_idx, ch) = low.char_indices().rev().find(|&(_, ch)| ch < char::MAX)?;
    let code = ch as u32;
    let next = char::from_u32(if code == 0xD7FF { 0xE000 } else { code + 1 }).unwrap();
    let mut high = String::with_capacity(byte_idx + next.len_utf8());
    high.push_str(&low[..byte_idx]);
    high.push(next);
    Some(high)
}

fn username_prefix_range(raw_prefix: &str) -> Option<(String, Option<String>)> {
    let low = raw_prefix.trim().to_lowercase();
    if low.is_empty() || low.contains('\0') {
        return None;
    }
    let high = next_utf8_prefix(&low);
    Some((low, high))
}

pub fn search_group_members(
    conn: &mut PgConnection,
    chat_id: i64,
    after: Option<i32>,
    limit: i64,
    search: Option<&ParsedUserSearch>,
) -> QueryResult<Vec<GroupMemberProfileRow>> {
    let prefix = search.and_then(|search| username_prefix_range(&search.username_prefix));
    let exact_uid = search.and_then(|search| search.exact_uid);
    let filter = match (&prefix, search) {
        (Some((_, Some(_))), _) => format!(
            "AND (gm.uid = $4 OR ({NORMALIZED_USERNAME} >= $5 AND {NORMALIZED_USERNAME} < $6))"
        ),
        (Some((_, None)), _) => format!("AND (gm.uid = $4 OR {NORMALIZED_USERNAME} >= $5)"),
        (None, Some(_)) if exact_uid.is_some() => "AND gm.uid = $4".into(),
        (None, Some(_)) => return Ok(Vec::new()),
        (None, None) => String::new(),
    };

    let schema = quoted_discuz_schema(conn);
    let mut query = sql_query(format!(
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
               {filter}
             ORDER BY gm.uid ASC
             LIMIT $3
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
    .into_boxed()
    .bind::<BigInt, _>(chat_id)
    .bind::<Nullable<Integer>, _>(after)
    .bind::<BigInt, _>(limit);
    if search.is_some() {
        query = query.bind::<Nullable<Integer>, _>(exact_uid);
    }
    if let Some((low, high)) = prefix {
        query = query.bind::<Text, _>(low);
        if let Some(high) = high {
            query = query.bind::<Text, _>(high);
        }
    }
    let rows = query.load::<DiscuzGroupMemberRow>(conn)?;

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

fn matched_prefix_uids_sql(schema: &str, bounded: bool) -> String {
    // Keep the upper bound unconditional so it remains an index condition in generic plans.
    let upper_bound = if bounded {
        format!("AND {NORMALIZED_USERNAME} < $5")
    } else {
        String::new()
    };
    format!(
        "SELECT cm.uid, {NORMALIZED_USERNAME} AS normalized_name
         FROM {schema}.common_member AS cm
         WHERE {NORMALIZED_USERNAME} >= $3
           {upper_bound}
         ORDER BY normalized_name ASC, cm.uid ASC
         LIMIT $4"
    )
}

pub fn search_users_with_profiles(
    conn: &mut PgConnection,
    username_prefix: &str,
    allow_prefix_search: bool,
    exact_uid: Option<i32>,
    limit: i64,
    exclude_chat_id: Option<i64>,
) -> QueryResult<Vec<UserSearchRow>> {
    let prefix = allow_prefix_search
        .then(|| username_prefix_range(username_prefix))
        .flatten();
    if prefix.is_none() && exact_uid.is_none() {
        return Ok(Vec::new());
    }

    let schema = quoted_discuz_schema(conn);
    let (candidates, order) = match &prefix {
        Some((_, high)) => {
            let matched = matched_prefix_uids_sql(&schema, high.is_some());
            (
                format!(
                    "SELECT $1::int4 AS uid, 0 AS sort_rank, 0::bigint AS prefix_ord
                     WHERE $1::int4 IS NOT NULL
                     UNION ALL
                     SELECT uid, 1 AS sort_rank, prefix_ord
                     FROM (
                         SELECT uid, ROW_NUMBER() OVER (
                             ORDER BY normalized_name ASC, uid ASC
                         ) AS prefix_ord
                         FROM ({matched}) AS matched
                     ) AS prefix_uids
                     WHERE $1::int4 IS NULL OR uid <> $1"
                ),
                "ORDER BY c.sort_rank ASC, c.prefix_ord ASC",
            )
        }
        None => ("SELECT $1::int4 AS uid".into(), ""),
    };
    let mut query = sql_query(format!(
        "SELECT
             cm.uid,
             cm.username,
             cmp.gender,
             cm.groupid AS group_id,
             cug.grouptitle AS group_name,
             uge.chat_group_color,
             uge.chat_group_color_dark,
             (gm.uid IS NOT NULL) AS is_excluded
         FROM ({candidates}) AS c
         JOIN {schema}.common_member AS cm
           ON cm.uid = c.uid
         LEFT JOIN {schema}.common_member_profile AS cmp
           ON cm.uid = cmp.uid
         LEFT JOIN {schema}.common_usergroup AS cug
           ON cm.groupid = cug.groupid
         LEFT JOIN usergroup_extra AS uge
           ON cm.groupid = uge.groupid
         LEFT JOIN group_membership AS gm
           ON gm.chat_id = $2 AND gm.uid = cm.uid
         {order}",
    ))
    .into_boxed()
    .bind::<Nullable<Integer>, _>(exact_uid)
    .bind::<Nullable<BigInt>, _>(exclude_chat_id);
    if let Some((low, high)) = prefix {
        query = query.bind::<Text, _>(low).bind::<BigInt, _>(limit);
        if let Some(high) = high {
            query = query.bind::<Text, _>(high);
        }
    }
    let rows = query.load::<DiscuzUserSearchRow>(conn)?;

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
    let metrics = crate::metrics::queries::connection_metrics(conn);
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
mod tests {
    use super::normalize_discuz_username;

    #[test]
    fn profile_lookup_records_empty_success_and_database_failure() {
        use diesel::connection::SimpleConnection;
        use diesel::prelude::*;
        use std::sync::Arc;

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        let registry = prometheus::Registry::new();
        crate::metrics::queries::attach_connection_metrics(
            &mut conn,
            Arc::new(crate::metrics::queries::QueryMetrics::new(&registry)),
        );
        assert!(super::lookup_user_profiles(&mut conn, &[])
            .unwrap()
            .is_empty());
        conn.batch_execute("BEGIN").unwrap();
        assert!(conn.batch_execute("SELECT 1 / 0").is_err());
        assert!(super::lookup_user_profiles(&mut conn, &[42, 42]).is_err());
        conn.batch_execute("ROLLBACK").unwrap();

        let rendered = crate::metrics::encode(&registry).unwrap();
        assert!(rendered.contains("profile_lookup_duration_seconds_count{outcome=\"success\"} 1"));
        assert!(rendered.contains("profile_lookup_duration_seconds_count{outcome=\"error\"} 1"));
        assert!(rendered.contains("profile_lookup_batch_size_count 2"));
        assert!(rendered.contains("profile_lookup_batch_size_sum 2"));
    }

    #[test]
    fn account_chat_settings_persist_without_changing_other_accounts_or_settings() {
        use crate::dto::users::UpdateChatSettings;
        use crate::schema::user_extra as u;
        use diesel::prelude::*;
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
            let uid = 987_665_100;
            assert!(super::load_chat_settings(conn, uid)?.show_membership_messages);
            assert!(!super::load_chat_settings(conn, uid)?.show_unread_message_count);
            // Existing accounts acquire the migration's default; a new row also defaults to visible.
            let now = chrono::Utc::now().naive_utc();
            diesel::insert_into(u::table)
                .values((
                    u::uid.eq(uid),
                    u::first_seen_at.eq(now),
                    u::last_seen_at.eq(now),
                ))
                .execute(conn)?;
            assert!(u::table
                .find(uid)
                .select(u::show_membership_messages)
                .first::<bool>(conn)?);
            assert!(!u::table
                .find(uid)
                .select(u::show_unread_message_count)
                .first::<bool>(conn)?);
            diesel::update(u::table.find(uid))
                .set((u::mute_group_chats_by_default.eq(true), u::token_gen.eq(7)))
                .execute(conn)?;
            assert!(
                !super::save_chat_settings(
                    conn,
                    uid,
                    UpdateChatSettings {
                        show_membership_messages: Some(false),
                        ..Default::default()
                    }
                )?
                .show_membership_messages
            );
            assert!(
                !super::save_chat_settings(
                    conn,
                    uid + 1,
                    UpdateChatSettings {
                        show_membership_messages: Some(false),
                        ..Default::default()
                    }
                )?
                .show_membership_messages
            );
            assert!(
                super::save_chat_settings(
                    conn,
                    uid,
                    UpdateChatSettings {
                        show_membership_messages: Some(true),
                        ..Default::default()
                    }
                )?
                .show_membership_messages
            );
            let saved = super::save_chat_settings(
                conn,
                uid,
                UpdateChatSettings {
                    show_unread_message_count: Some(true),
                    ..Default::default()
                },
            )?;
            assert!(saved.show_membership_messages && saved.show_unread_message_count);
            let saved = super::save_chat_settings(
                conn,
                uid,
                UpdateChatSettings {
                    show_membership_messages: Some(false),
                    ..Default::default()
                },
            )?;
            assert!(!saved.show_membership_messages && saved.show_unread_message_count);
            assert_eq!(
                super::save_chat_settings(conn, uid, UpdateChatSettings::default())?,
                saved
            );
            let saved: (bool, bool, i32) = u::table
                .find(uid)
                .select((
                    u::show_membership_messages,
                    u::mute_group_chats_by_default,
                    u::token_gen,
                ))
                .first(conn)?;
            assert_eq!(saved, (false, true, 7));
            assert!(!u::table
                .find(uid + 1)
                .select(u::show_membership_messages)
                .first::<bool>(conn)?);
            assert!(!super::load_chat_settings(conn, uid + 1)?.show_unread_message_count);
            Ok(())
        });
    }

    #[test]
    fn normalize_discuz_username_leaves_plain_values_unchanged() {
        assert_eq!(normalize_discuz_username("alice"), "alice");
    }

    #[test]
    fn normalize_discuz_username_removes_trailing_spaces() {
        assert_eq!(normalize_discuz_username("alice   "), "alice");
    }

    #[test]
    fn normalize_discuz_username_keeps_leading_spaces() {
        assert_eq!(normalize_discuz_username("  alice   "), "  alice");
    }

    #[test]
    fn normalize_discuz_username_handles_all_space_values() {
        assert_eq!(normalize_discuz_username("     "), "");
    }

    #[test]
    fn utf8_prefix_successor_increments_the_last_available_scalar() {
        for (low, high) in [
            ("alice", Some("alicf")),
            ("中文", Some("中斈")),
            ("alice ", Some("alice!")),
            ("100%", Some("100&")),
            ("a_b", Some("a_c")),
            ("a_", Some("a`")),
            ("\u{d7ff}", Some("\u{e000}")),
            ("a\u{10ffff}", Some("b")),
            ("\u{10ffff}\u{10ffff}", None),
        ] {
            assert_eq!(super::next_utf8_prefix(low).as_deref(), high, "{low:?}");
        }
    }

    #[test]
    fn username_prefix_range_normalizes_searchable_input() {
        assert_eq!(
            super::username_prefix_range("  ÄLPHA \t"),
            Some(("älpha".into(), Some("älphb".into())))
        );
        for invalid in ["", " \t\n", "a\0b"] {
            assert_eq!(super::username_prefix_range(invalid), None);
        }
    }

    #[test]
    fn queries_read_from_configured_discuz_schema() {
        use diesel::connection::SimpleConnection;
        use diesel::prelude::*;

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
            let schema = "custom_discuz_test_schema";
            let bootstrap_sql = include_str!("../../../runspace/discuz_bootstrap.sql")
                .replace("discuz.", &format!("{schema}."))
                .replace("SCHEMA IF NOT EXISTS discuz", &format!("SCHEMA IF NOT EXISTS {schema}"))
                .replace("nspname = 'discuz'", &format!("nspname = '{schema}'"));
            conn.batch_execute(&bootstrap_sql)?;
            conn.batch_execute(&format!(
                "INSERT INTO {schema}.common_usergroup (groupid, grouptitle)
                 VALUES (65201, 'Custom Schema Group');
                 INSERT INTO {schema}.common_member (uid, username, loginname, groupid)
                 VALUES (16665201, 'CustomPrefixAlice   ', 'custom-alice', 65201),
                        (16665202, 'CustomPrefixBob', 'custom-bob', 65201);
                 INSERT INTO {schema}.common_member (uid, username, loginname)
                 VALUES (10, 'alice0', 'alice0'), (20, 'Alice   ', 'alice'),
                        (30, '100%real', 'literal-percent'), (31, '1000', 'digits'),
                        (40, 'a_b', 'literal-underscore'), (41, 'axb', 'axb'),
                        (50, 'Älpha', 'accented'), (60, '中文', 'cjk'),
                        (70, '\u{10ffff}suffix', 'max-scalar');
                 INSERT INTO {schema}.common_member_profile (uid, gender, bio, interest, field1, field2, field3, field4, field5, field6, field7, field8)
                 VALUES (16665201, 2, '', '', '', '', '', '', '', '', '', '');
                 INSERT INTO usergroup_extra (groupid, chat_group_color, chat_group_color_dark)
                 VALUES (65201, '#112233', '#445566')
                 ON CONFLICT (groupid) DO UPDATE SET
                     chat_group_color = EXCLUDED.chat_group_color,
                     chat_group_color_dark = EXCLUDED.chat_group_color_dark;
                 INSERT INTO groups (id, name)
                 VALUES (987665200, 'Custom Schema Chat')
                 ON CONFLICT (id) DO NOTHING;
                 INSERT INTO group_membership (chat_id, uid)
                 VALUES (987665200, 16665201), (987665200, 16665202),
                        (987665200, 10), (987665200, 20), (987665200, 30),
                        (987665200, 31), (987665200, 40), (987665200, 41),
                        (987665200, 50), (987665200, 60), (987665200, 70);"
            ))?;

            crate::metrics::queries::attach_connection_discuz_schema(conn, schema);

            assert_eq!(
                super::lookup_discuz_group_id(conn, 16665201)?,
                Some(65201)
            );
            assert_eq!(super::lookup_discuz_group_id(conn, 16665299)?, None);

            let usernames = super::lookup_usernames(conn, &[16665201, 16665299])?;
            assert_eq!(usernames.len(), 1);
            assert_eq!(
                usernames.get(&16665201).map(String::as_str),
                Some("CustomPrefixAlice")
            );

            let profiles = super::lookup_user_profiles(conn, &[16665201, 16665202])?;
            let alice = profiles.get(&16665201).expect("alice profile");
            assert_eq!(alice.username.as_deref(), Some("CustomPrefixAlice"));
            assert_eq!(alice.gender, 2);
            let group = alice.user_group.as_ref().expect("user group");
            assert_eq!(group.group_id, 65201);
            assert_eq!(group.name.as_deref(), Some("Custom Schema Group"));
            assert_eq!(group.chat_group_color.as_deref(), Some("#112233"));
            assert_eq!(group.chat_group_color_dark.as_deref(), Some("#445566"));

            let bob = profiles.get(&16665202).expect("bob profile");
            assert_eq!(bob.username.as_deref(), Some("CustomPrefixBob"));
            assert_eq!(bob.gender, 0);

            let searched = super::search_users_with_profiles(
                conn,
                "customprefix",
                true,
                Some(16665202),
                10,
                Some(987665200),
            )?;
            assert_eq!(
                searched.iter().map(|row| row.uid).collect::<Vec<_>>(),
                vec![16665202, 16665201]
            );
            assert!(searched.iter().all(|row| row.is_excluded));

            let parsed = super::parse_user_search_query(
                Some("customprefixa"),
                super::UserSearchMode::Autocomplete,
            );
            let members =
                super::search_group_members(conn, 987665200, None, 10, parsed.as_ref())?;
            assert_eq!(members.len(), 1);
            assert_eq!(members[0].uid, 16665201);
            assert_eq!(
                members[0].profile.username.as_deref(),
                Some("CustomPrefixAlice")
            );
            assert_eq!(members[0].profile.gender, 2);

            for (prefix, expected) in [
                (" ALICE ", &[20, 10][..]),
                ("100%", &[30]),
                ("a_b", &[40]),
                ("ÄLPHA", &[50]),
                ("alpha", &[]),
                ("中文", &[60]),
                ("\u{10ffff}", &[70]),
                ("ali\0ce", &[]),
                ("   ", &[]),
            ] {
                let users = super::search_users_with_profiles(conn, prefix, true, None, 10, None)?;
                assert_eq!(
                    users.into_iter().map(|row| row.uid).collect::<Vec<_>>(),
                    expected,
                    "{prefix:?}"
                );
                let search = super::ParsedUserSearch {
                    username_prefix: prefix.into(),
                    exact_uid: None,
                };
                let members = super::search_group_members(conn, 987665200, None, 10, Some(&search))?;
                let mut expected = expected.to_vec();
                expected.sort_unstable();
                assert_eq!(
                    members.into_iter().map(|row| row.uid).collect::<Vec<_>>(),
                    expected,
                    "{prefix:?}"
                );
            }

            let search = super::ParsedUserSearch {
                username_prefix: "alice".into(),
                exact_uid: None,
            };
            let members = super::search_group_members(conn, 987665200, Some(10), 1, Some(&search))?;
            assert_eq!(members.into_iter().map(|row| row.uid).collect::<Vec<_>>(), [20]);
            let members = super::search_group_members(conn, 987665200, Some(10), 1, None)?;
            assert_eq!(members.into_iter().map(|row| row.uid).collect::<Vec<_>>(), [20]);

            let search = super::ParsedUserSearch {
                username_prefix: "ali\0ce".into(),
                exact_uid: Some(10),
            };
            let members = super::search_group_members(conn, 987665200, None, 10, Some(&search))?;
            assert_eq!(members.into_iter().map(|row| row.uid).collect::<Vec<_>>(), [10]);
            for (prefix, enabled) in [("ali\0ce", true), ("alice", false)] {
                let users = super::search_users_with_profiles(conn, prefix, enabled, Some(10), 10, None)?;
                assert_eq!(users.into_iter().map(|row| row.uid).collect::<Vec<_>>(), [10]);
            }
            let users = super::search_users_with_profiles(conn, "alice", true, Some(20), 1, None)?;
            assert_eq!(users.into_iter().map(|row| row.uid).collect::<Vec<_>>(), [20]);

            #[derive(QueryableByName)]
            struct ExplainRow {
                #[diesel(sql_type = diesel::sql_types::Text, column_name = "QUERY PLAN")]
                plan: String,
            }

            let matched = super::matched_prefix_uids_sql(schema, true);
            conn.batch_execute(&format!(
                "SET LOCAL enable_seqscan = off;
                 SET LOCAL plan_cache_mode = force_generic_plan;
                 PREPARE username_prefix_plan (int4, int8, text, int8, text) AS {matched};"
            ))?;
            let plan = diesel::sql_query(
                "EXPLAIN (FORMAT JSON) EXECUTE username_prefix_plan (NULL, NULL, 'alice', 10, 'alicf')",
            )
            .get_result::<ExplainRow>(conn)?
            .plan;
            conn.batch_execute("DEALLOCATE username_prefix_plan")?;
            assert!(plan.contains(r#""Index Name": "wetty_common_member_username_prefix_c""#), "{plan}");
            let index_cond = plan.lines().find(|line| line.contains("\"Index Cond\"")).expect(&plan);
            assert!(index_cond.contains(">= $3") && index_cond.contains("< $5"), "{plan}");
            Ok(())
        });
    }
}
