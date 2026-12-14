use super::*;
#[test]
fn search_limit_defaults_to_twenty_and_caps_to_message_max() {
    assert_eq!(search_limit(None), 20);
    assert_eq!(search_limit(Some(500)), 100);
    assert_eq!(search_limit(Some(0)), 1);
}

#[test]
fn search_offset_rejects_requests_outside_result_window() {
    assert_eq!(search_offset(None, 20).unwrap(), 0);
    assert_eq!(
        search_offset(Some(MAX_SEARCH_RESULT_WINDOW - 20), 20).unwrap(),
        980
    );
    assert!(matches!(
        search_offset(Some(MAX_SEARCH_RESULT_WINDOW - 19), 20),
        Err(AppError::BadRequest("Search offset is too large"))
    ));
}

#[test]
fn search_next_offset_stops_at_result_window() {
    assert_eq!(
        search_next_offset(Some(MAX_SEARCH_RESULT_WINDOW - 20), 20),
        Some(980)
    );
    assert_eq!(
        search_next_offset(Some(MAX_SEARCH_RESULT_WINDOW - 19), 20),
        None
    );
    assert_eq!(search_next_offset(None, 20), None);
}

#[test]
fn search_sort_rejects_unknown_values() {
    assert!(serde_json::from_str::<MessageSearchSort>("\"oldest\"").is_err());
    assert_eq!(
        serde_json::from_str::<MessageSearchSort>("\"newest\"").unwrap(),
        MessageSearchSort::Newest
    );
}

#[test]
fn search_shape_checks_thread_and_bounds_and_allows_filter_only() {
    let date = "2026-12-01T00:00:00Z".parse().unwrap();
    let invalid = [
        (
            FilteredSearchMessagesQuery {
                thread_id: Some(1),
                ..Default::default()
            },
            "threadId requires chatId",
        ),
        (
            FilteredSearchMessagesQuery {
                after: Some(date),
                before: Some(date),
                ..Default::default()
            },
            "Search time range is empty",
        ),
        (
            FilteredSearchMessagesQuery {
                after: Some(date + chrono::TimeDelta::seconds(1)),
                before: Some(date),
                ..Default::default()
            },
            "Search time range is empty",
        ),
        (
            FilteredSearchMessagesQuery::default(),
            "Search requires a keyword or filter",
        ),
    ];
    for (params, expected) in invalid {
        assert!(
            matches!(validate_search_shape(&params), Err(AppError::BadRequest(actual)) if actual == expected)
        );
    }
    validate_search_shape(&FilteredSearchMessagesQuery {
        thread_id: Some(0),
        ..Default::default()
    })
    .unwrap();
    validate_search_shape(&FilteredSearchMessagesQuery {
        has_link: true,
        ..Default::default()
    })
    .unwrap();
}

#[test]
fn search_chat_resolution_checks_membership_and_thread_ownership() {
    use diesel::connection::SimpleConnection;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    let result = conn.transaction::<(), diesel::result::Error, _>(|conn| {
        conn.batch_execute(
            "INSERT INTO groups (id, name)
                VALUES (9876730003, 'search-second-chat'), (9876730000, 'search-first-chat'),
                       (9876730004, 'search-nonmember-chat');
             INSERT INTO group_membership (chat_id, uid)
                VALUES (9876730003, 4317), (9876730000, 4317);
             INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at)
                VALUES (9876730001, 'text', 'search-auth-root', 4317, 9876730000, NOW());
             INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, reply_root_id)
                VALUES (9876730002, 'text', 'search-auth-reply', 4317, 9876730000, NOW(), 9876730001);"
        )?;

        let member = Actor::for_test(4317);
        let outsider = Actor::for_test(4318);
        let global = FilteredSearchMessagesQuery::default();
        assert_eq!(resolve_search_chats(conn, &member, &global).unwrap(), [9876730000, 9876730003]);
        assert!(resolve_search_chats(conn, &outsider, &global).unwrap().is_empty());

        let scoped = |chat_id, thread_id| FilteredSearchMessagesQuery {
            chat_id: Some(chat_id),
            thread_id,
            ..Default::default()
        };
        for thread_id in [None, Some(9876730001)] {
            assert!(matches!(
                resolve_search_chats(conn, &member, &scoped(9876730004, thread_id)),
                Err(AppError::Forbidden(_))
            ));
        }
        for (chat_id, thread_id) in [(9876730000, 9876730002), (9876730003, 9876730001)] {
            assert!(matches!(
                resolve_search_chats(conn, &member, &scoped(chat_id, Some(thread_id))),
                Err(AppError::NotFound(_))
            ));
        }
        assert_eq!(resolve_search_chats(conn, &member, &scoped(9876730000, Some(0))).unwrap(), [9876730000]);
        assert_eq!(resolve_search_chats(conn, &member, &scoped(9876730000, Some(9876730001))).unwrap(), [9876730000]);
        Err(diesel::result::Error::RollbackTransaction)
    });
    assert!(matches!(
        result,
        Err(diesel::result::Error::RollbackTransaction)
    ));
}
