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
    use crate::features::identity::dto::users::UpdateChatSettings;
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
        let bootstrap_sql = include_str!("../../../../../runspace/discuz_bootstrap.sql")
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
                 INSERT INTO {schema}.common_member_profile (uid, gender) VALUES (16665201, 2);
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

        conn.batch_execute(&format!(
            "UPDATE {schema}.common_member SET regdate = 1704067200 WHERE uid = 16665201;
             INSERT INTO {schema}.common_member_field_forum (uid, sightml, customstatus, medals)
             VALUES (16665201, '<b>Hello</b>', 'Photographer', E'4\t17\t4\t18|1\t7\t8'),
                    (16665202, '   ', '', '');
             INSERT INTO {schema}.forum_medal (medalid, name, available, displayorder, image)
             VALUES (4, 'Star', 1, 2, 'star.gif'), (17, 'Moon', 1, 1, ''),
                    (18, 'Expired', 1, 1, ''), (7, 'Disabled', 0, 1, '');
             INSERT INTO groups (id, name, kind, dm_uid1, dm_uid2)
             VALUES (987665201, 'Not a group', 'dm', 16665201, 16665202);
             INSERT INTO group_membership (chat_id, uid)
             VALUES (987665201, 16665201), (987665201, 16665202);"
        ))?;
        let base = url::Url::parse("https://forum.example/main/static/image/common/").unwrap();
        let profile = |conn: &mut PgConnection, viewer, target, group| {
            super::profile::load_profile(conn, viewer, target, group, &base).map(Option::unwrap)
        };
        let group = Some(987665200);
        let card = profile(conn, 16665202, 16665201, group)?;
        let wire = serde_json::to_value(card).unwrap();
        assert_eq!(wire["username"], "CustomPrefixAlice");
        assert_eq!(wire["userGroup"]["chatGroupColor"], "#112233");
        assert_eq!(wire["customStatus"], "Photographer");
        assert_eq!(wire["registeredAt"], "2024-01-01T00:00:00Z");
        assert_eq!(wire["signature"], "<b>Hello</b>");
        assert_eq!(wire["medals"].as_array().unwrap().len(), 2);
        assert_eq!(wire["medals"][0]["id"], 17);
        assert!(wire["medals"][0]["imageUrl"].is_null());
        assert_eq!(wire["medals"][1]["imageUrl"], "https://forum.example/main/static/image/common/star.gif");
        assert_eq!(wire["groupMembership"]["name"], "Custom Schema Chat");
        assert_eq!(wire["commonGroupCount"], 1);
        assert_eq!(profile(conn, 16665202, 16665201, None)?.common_group_count, 1);
        assert_eq!(profile(conn, 999, 16665201, None)?.common_group_count, 0);
        assert!(wire["groupMembership"]["joinedAt"].is_string());
        assert!(wire["groupMembership"].get("management").is_none());
        conn.batch_execute(
            "UPDATE group_membership SET role = 'admin' WHERE chat_id = 987665200 AND uid = 16665202;
             UPDATE group_membership SET speaking_mode = 'read_only' WHERE chat_id = 987665200 AND uid = 16665201;
             UPDATE groups SET speaking_mode = 'threads_only' WHERE id = 987665200;"
        )?;
        let admin = serde_json::to_value(profile(conn, 16665202, 16665201, group)?).unwrap();
        assert_eq!(admin["groupMembership"]["management"], serde_json::json!({
            "role": "member", "speakingMode": "readOnly", "groupSpeakingMode": "threadsOnly"
        }));
        let own = profile(conn, 16665202, 16665202, group)?;
        assert_eq!(own.common_group_count, 0);
        assert!(own.group_membership.as_ref().unwrap().management.is_none());
        let refresh = |conn: &mut PgConnection| super::profile::membership(conn, 16665202, 16665201, 987665200);
        assert_eq!(serde_json::to_value(refresh(conn)?).unwrap(), admin["groupMembership"]);
        conn.batch_execute("UPDATE group_membership SET role = 'member' WHERE chat_id = 987665200 AND uid = 16665202;")?;
        assert_eq!(serde_json::to_value(refresh(conn)?).unwrap(), wire["groupMembership"]);
        assert!(super::profile::membership(conn, 16665202, 999, 987665200)?.is_none());
        assert!(own.group_membership.is_some());
        assert!(own.registered_at.is_none() && own.signature.is_none() && own.custom_status.is_none() && own.medals.is_empty());
        for (viewer, source) in [(16665202, None), (999, group), (16665202, Some(987665201))] {
            assert!(profile(conn, viewer, 16665201, source)?.group_membership.is_none());
        }
        assert!(super::profile::load_profile(conn, 16665201, 16665299, group, &base)?.is_none());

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
