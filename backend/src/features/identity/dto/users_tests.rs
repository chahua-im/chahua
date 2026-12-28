use super::{MeResponse, UserGroupTagInfo};
use serde_json::json;

#[test]
fn chat_settings_patch_preserves_omitted_fields() {
    let empty: super::UpdateChatSettings = serde_json::from_value(json!({})).unwrap();
    assert_eq!(empty.show_membership_messages, None);
    assert_eq!(empty.show_unread_message_count, None);
    let count: super::UpdateChatSettings =
        serde_json::from_value(json!({"showUnreadMessageCount": false})).unwrap();
    assert_eq!(count.show_membership_messages, None);
    assert_eq!(count.show_unread_message_count, Some(false));
}

#[test]
fn me_response_serializes_sender_metadata() {
    let response = MeResponse {
        uid: 1,
        username: "alice".to_owned(),
        forum_space_url: "https://forum.example/wetty3/profile/".to_owned(),
        avatar_url: None,
        gender: 2,
        user_group: Some(UserGroupTagInfo {
            group_id: 3,
            name: Some("Moderator".to_owned()),
            chat_group_color: None,
            chat_group_color_dark: None,
        }),
        sticker_pack_order: vec![],
        permissions: vec![],
        mute_group_chats_by_default: true,
        mute_direct_chats_by_default: false,
        show_membership_messages: false,
        show_unread_message_count: false,
        group_chat_write_restricted: true,
    };

    let value = serde_json::to_value(response).unwrap();
    assert_eq!(
        value["forumSpaceUrl"],
        "https://forum.example/wetty3/profile/"
    );
    assert_eq!(value["showMembershipMessages"], json!(false));
    assert_eq!(value["showUnreadMessageCount"], json!(false));
    assert_eq!(value["groupChatWriteRestricted"], json!(true));
    assert_eq!(value["gender"], json!(2));
    assert_eq!(value["userGroup"]["groupId"], json!(3));
    assert_eq!(value["userGroup"]["name"], json!("Moderator"));
}
