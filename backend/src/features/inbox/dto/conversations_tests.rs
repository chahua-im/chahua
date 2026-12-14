use super::*;
use serde_json::json;

#[test]
fn unread_snapshot_preserves_large_ids_and_distinguishes_null_from_absence() {
    let response = UnreadSnapshotResponse {
        shared_revision: 9_007_199_254_740_993,
        personal_revision: 9_007_199_254_740_994,
        complete: false,
        next_after: Some(ConversationRef {
            chat_id: 9_007_199_254_740_995,
            thread_id: Some(9_007_199_254_740_996),
        }),
        collections: None,
        contributions: vec![UnreadState {
            conversation: ConversationRef {
                chat_id: 9_007_199_254_740_995,
                thread_id: Some(9_007_199_254_740_996),
            },
            category: UnreadCategory::Thread,
            archived: false,
            muted: false,
            muted_until: None,
            mute_override: None,
            subscribed: Some(false),
            last_read_message_id: Some(9_007_199_254_740_997),
            reactions_read_at: None,
            unread_message_count: 1,
            has_unread_mention: false,
            has_unread_reaction: true,
        }],
    };
    assert_eq!(
        serde_json::to_value(response).unwrap(),
        json!({
            "sharedRevision": "9007199254740993",
            "personalRevision": "9007199254740994",
            "complete": false,
            "nextAfter": {"chatId": "9007199254740995", "threadId": "9007199254740996"},
            "contributions": [{
                "chatId": "9007199254740995",
                "threadId": "9007199254740996",
                "category": "thread",
                "archived": false,
                "muted": false,
                "subscribed": false,
                "lastReadMessageId": "9007199254740997",
                "reactionsReadAt": null,
                "unreadMessageCount": 1,
                "hasUnreadMention": false,
                "hasUnreadReaction": true
            }]
        })
    );
}
