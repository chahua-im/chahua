use diesel::connection::SimpleConnection;

use super::*;
use crate::{
    errors::AppError,
    features::{
        authorization::Actor,
        inbox::{dto::chats::SearchChatsQuery, InboxApi},
    },
    metrics::Metrics,
};

#[test]
fn chat_search_matches_membership_names_but_never_dm_placeholders() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    PgConnection::establish(&url).unwrap().test_transaction::<_, AppError, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO discuz.common_member (uid, username, loginname) VALUES
                 (49731, 'Copper Owner', 'chat-search-owner'),
                 (49732, 'Desk Älpha', 'chat-search-peer');
             INSERT INTO groups (id, name) VALUES
                 (9876762100, 'Älpha'), (9876762101, 'Älpha Board'),
                 (9876762103, 'Älpha Outside'), (9876762105, 'Älpha Notes 100%');
             INSERT INTO groups (id, name, kind, dm_uid1, dm_uid2) VALUES
                 (9876762102, 'Älpha Placeholder', 'dm', 49731, 49732),
                 (9876762104, 'Desk Missing Placeholder', 'dm', 49731, 49733);
             INSERT INTO group_membership (uid, chat_id, archived, joined_at) VALUES
                 (49731, 9876762100, false, '2026-01-01Z'),
                 (49731, 9876762101, true, '2026-01-02Z'),
                 (49731, 9876762102, false, '2026-01-03Z'),
                 (49732, 9876762102, false, '2026-01-03Z'),
                 (49733, 9876762103, false, '2026-01-05Z'),
                 (49731, 9876762104, false, '2026-01-04Z'),
                 (49731, 9876762105, false, '2026-01-02Z');"
        )?;
        let metrics = Metrics::new();
        let inbox = InboxApi::for_tests(&metrics);
        let query = |conn: &mut PgConnection, uid, q: Option<&str>| {
            inbox.search(
                conn, &Actor::for_test(uid), SearchChatsQuery { q: q.map(str::to_owned) },
                &metrics.chat_search, metrics.api.stages("http", "chats.search"),
            )
        };

        let ranked = query(conn, 49731, Some(" äLPHA "))?;
        assert_eq!(ranked.items.iter().map(|item| item.chat_id).collect::<Vec<_>>(),
            [9876762100, 9876762105, 9876762101, 9876762102]);
        assert!(ranked.items[2].archived);
        assert_eq!(ranked.items[3].kind, GroupKind::Dm);
        assert_eq!(ranked.items[3].name.as_deref(), Some("Desk Älpha"));
        assert!(query(conn, 49731, Some("placeholder"))?.items.is_empty());
        assert!(query(conn, 49731, Some("Copper"))?.items.is_empty());
        assert_eq!(query(conn, 49732, Some("Copper"))?.items[0].name.as_deref(), Some("Copper Owner"));
        assert_eq!(query(conn, 49731, Some("%"))?.items[0].chat_id, 9876762105);
        let recent = query(conn, 49731, Some("  "))?;
        assert_eq!(recent.items[0].chat_id, 9876762104);
        assert_eq!(recent.items[0].name, None);

        conn.batch_execute(
            "INSERT INTO groups (id, name) SELECT id, 'Common' FROM generate_series(9876762201::bigint, 9876762225) id;
             INSERT INTO group_membership (uid, chat_id, joined_at)
                 SELECT 49731, id, '2026-02-01Z' FROM generate_series(9876762201::bigint, 9876762225) id;"
        )?;
        for term in [None, Some("common")] {
            let items = query(conn, 49731, term)?.items;
            assert_eq!(items.iter().map(|item| item.chat_id).collect::<Vec<_>>(),
                (9876762206..=9876762225).rev().collect::<Vec<_>>());
        }
        assert_eq!(query(conn, 49731, Some("desk"))?.items[0].chat_id, 9876762102);
        assert!(matches!(query(conn, 49731, Some(&"x".repeat(101))),
            Err(AppError::BadRequest("Chat search keyword is too long"))));

        let rendered = metrics.render().unwrap();
        for metric in [
            "chat_search_responses_total{mode=\"search\",outcome=\"empty\"} 2",
            "chat_search_responses_total{mode=\"search\",outcome=\"truncated\"} 1",
            "chat_search_responses_total{mode=\"list\",outcome=\"truncated\"} 1",
            "chat_search_candidates_per_request_sum{mode=\"list\"} 26",
            "chat_search_results_per_request_sum{mode=\"list\"} 25",
            "api_stage_duration_seconds_count{api=\"chats.search\",stage=\"rank_matches\",transport=\"http\"} 7",
        ] {
            assert!(rendered.contains(metric), "missing sample: {metric}");
        }
        Ok(())
    });
}
