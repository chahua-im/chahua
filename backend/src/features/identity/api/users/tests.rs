use super::{normalize_user_search_limit, split_excluded_member_summaries};
use crate::features::identity::dto::users::MemberSummary;

fn make_summary(uid: i32) -> MemberSummary {
    MemberSummary {
        uid,
        username: Some(format!("user{uid}")),
        avatar_url: None,
        gender: 0,
        user_group: None,
    }
}

#[tokio::test]
async fn chat_settings_broadcast_both_preferences_without_count_only_visibility_work() {
    use crate::{
        features::identity::dto::users::UpdateChatSettings, services::events::ServerWsMessage,
    };
    use diesel::{Connection, PgConnection};
    use futures::FutureExt;
    use std::sync::Arc;
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    let registry = crate::services::ws_registry::ConnectionRegistry::new(Arc::new(
        crate::services::ws_registry::WsMetrics::new(&prometheus::Registry::new()),
    ));
    let uid = 987_675_100;
    let (first, mut first_rx) = registry.register(uid, "settings-first".into());
    let (second, mut second_rx) = registry.register(uid, "settings-second".into());
    let (_, mut other_rx) = registry.register(uid + 1, "settings-other".into());
    while first_rx.try_recv().is_ok() {}
    while second_rx.try_recv().is_ok() {}
    while other_rx.try_recv().is_ok() {}
    conn.test_transaction::<_, crate::errors::AppError, _>(|conn| {
        for (patch, expected_membership, expected_count, visibility_changed) in [
            (UpdateChatSettings { show_unread_message_count: Some(true), ..Default::default() }, true, true, false),
            (UpdateChatSettings { show_membership_messages: Some(false), ..Default::default() }, false, true, true),
            (UpdateChatSettings { show_membership_messages: Some(false), ..Default::default() }, false, true, false),
            (UpdateChatSettings { show_unread_message_count: Some(false), ..Default::default() }, false, false, false),
        ] {
            let saved = super::save_and_publish_chat_settings(conn, uid, patch, &registry)?;
            assert_eq!(saved.show_membership_messages, expected_membership);
            assert_eq!(saved.show_unread_message_count, expected_count);
            for rx in [&mut first_rx, &mut second_rx] {
                let event = rx.try_recv().unwrap();
                assert!(matches!(&*event, ServerWsMessage::ChatSettingsChanged(settings) if *settings == saved));
            }
            assert!(other_rx.try_recv().is_err());
            for entry in [&first, &second] {
                assert!(entry.unread_changed.notified().now_or_never().is_some());
                assert_eq!(entry.states_changed.notified().now_or_never().is_some(), visibility_changed);
            }
        }
        Ok(())
    });
}

#[test]
fn normalize_user_search_limit_clamps_to_max() {
    assert_eq!(normalize_user_search_limit(None), 20);
    assert_eq!(normalize_user_search_limit(Some(999)), 50);
    assert_eq!(normalize_user_search_limit(Some(5)), 5);
    assert_eq!(normalize_user_search_limit(Some(0)), 1);
}

#[test]
fn split_excluded_uses_membership_flag() {
    let summaries = vec![
        (make_summary(1), false),
        (make_summary(2), true),
        (make_summary(3), true),
    ];
    let result = split_excluded_member_summaries(summaries);

    assert_eq!(
        result
            .0
            .iter()
            .map(|summary| summary.uid)
            .collect::<Vec<_>>(),
        vec![1]
    );
    assert_eq!(
        result
            .1
            .iter()
            .map(|summary| summary.uid)
            .collect::<Vec<_>>(),
        vec![2, 3]
    );
}
