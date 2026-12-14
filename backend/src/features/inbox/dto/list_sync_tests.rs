use super::*;
use serde_json::json;

#[test]
fn wire_shape_includes_arrays_and_omits_main_thread_id() {
    let response = ListSyncResponse {
        cursor: "token".into(),
        complete: false,
        reset: None,
        chat_settings: ChatSettings {
            show_membership_messages: true,
            show_unread_message_count: false,
        },
        notification_settings: NotificationSettingsResponse {
            mute_group_chats_by_default: false,
            mute_direct_chats_by_default: false,
        },
        chats: vec![],
        threads: vec![],
        shared_revision: 42,
        personal_revision: i64::MAX,
        unread_states: vec![],
        removed: vec![
            ListSyncRemoval {
                chat_id: i64::MAX,
                thread_id: None,
            },
            ListSyncRemoval {
                chat_id: 42,
                thread_id: Some(i64::MAX),
            },
        ],
    };
    let value = serde_json::to_value(response).unwrap();
    assert_eq!(value["reset"], json!(null));
    assert_eq!(value["sharedRevision"], "42");
    assert_eq!(value["personalRevision"], "9223372036854775807");
    for field in ["chats", "threads", "unreadStates"] {
        assert_eq!(value[field], json!([]));
    }
    assert_eq!(
        value["removed"],
        json!([{ "chatId": "9223372036854775807" }, { "chatId": "42", "threadId": "9223372036854775807" }])
    );
    assert_eq!(
        serde_json::to_value(ListSyncResetReason::NoBaseline).unwrap(),
        "noBaseline"
    );
    assert_eq!(
        serde_json::to_value(ListSyncResetReason::InvalidCursor).unwrap(),
        "invalidCursor"
    );
    assert_eq!(
        serde_json::to_value(ListSyncResetReason::EpochChanged).unwrap(),
        "epochChanged"
    );
    assert_eq!(
        serde_json::to_value(ListSyncResetReason::Expired).unwrap(),
        "expired"
    );
    assert_eq!(
        serde_json::to_value(ListSyncResetReason::AccountChanged).unwrap(),
        "accountChanged"
    );
    assert_eq!(
        serde_json::to_value(ListSyncResetReason::TooLarge).unwrap(),
        "tooLarge"
    );
}
