use super::{FilteredSearchMessagesQuery, ForwardMessagesBody, ListMessagesResponse};
use serde_json::json;

#[test]
fn list_messages_response_serializes_directional_cursor_aliases() {
    let response = ListMessagesResponse {
        membership_message_policy: crate::features::chats::dto::groups::MembershipMessagePolicy {
            visibility: crate::models::MembershipMessageVisibility::Members,
            can_view: true,
        },
        chat_settings: crate::features::identity::dto::users::ChatSettings {
            show_membership_messages: true,
            show_unread_message_count: false,
        },
        messages: vec![],
        next_cursor: Some(10),
        prev_cursor: Some(20),
        older_cursor: Some(10),
        newer_cursor: Some(20),
    };

    let value = serde_json::to_value(response).expect("serialize response");

    assert_eq!(
        value,
        json!({
            "chatSettings": {"showMembershipMessages": true, "showUnreadMessageCount": false},
            "membershipMessagePolicy": {"visibility": "members", "canView": true},
            "messages": [],
            "nextCursor": "10",
            "prevCursor": "20",
            "olderCursor": "10",
            "newerCursor": "20"
        })
    );
}

#[test]
fn forward_request_requires_the_client_generated_id() {
    let body = serde_json::from_value::<ForwardMessagesBody>(serde_json::json!({
        "sourceChatId": "42",
        "messageIds": ["10"],
        "clientGeneratedId": "forward-retry-42"
    }))
    .expect("forward request should retain the caller-generated id");

    assert_eq!(body.client_generated_id, "forward-retry-42");
    assert!(
        serde_json::from_value::<ForwardMessagesBody>(serde_json::json!({
            "sourceChatId": "42",
            "messageIds": ["10"]
        }))
        .is_err()
    );
}

#[test]
fn merged_forward_request_accepts_an_optional_string_thread_id() {
    let mut json = serde_json::json!({
        "sourceChatId": "42",
        "messageIds": ["10", "20"],
        "clientGeneratedId": "forward-thread-42"
    });
    let body: ForwardMessagesBody = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(body.thread_id, None);
    json["threadId"] = serde_json::Value::Null;
    let body: ForwardMessagesBody = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(body.thread_id, None);
    json["threadId"] = i64::MAX.to_string().into();
    let body: ForwardMessagesBody = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(body.thread_id, Some(i64::MAX));
    json["threadId"] = "invalid".into();
    assert!(serde_json::from_value::<ForwardMessagesBody>(json).is_err());
}

#[test]
fn filtered_search_json_accepts_string_ids_and_omitted_fields() {
    let params: FilteredSearchMessagesQuery = serde_json::from_value(json!({
        "chatId": "1", "threadId": "0", "q": "hi", "hasLink": true
    }))
    .unwrap();
    assert_eq!(params.chat_id, Some(1));
    assert_eq!(params.thread_id, Some(0));
    assert_eq!(params.q.as_deref(), Some("hi"));
    assert!(params.has_link);

    let params: FilteredSearchMessagesQuery = serde_json::from_value(json!({})).unwrap();
    assert!(params.q.is_none() && params.chat_id.is_none() && params.thread_id.is_none());
    assert!(!params.has_attachment && !params.has_link);
}
