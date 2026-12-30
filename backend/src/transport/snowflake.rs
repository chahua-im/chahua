//! Mark decimal string IDs consistently in both API schemas.

use serde_json::Value;

/// This manifest marks only fields that are serialized as decimal Snowflake
/// strings. It deliberately excludes user IDs, counters, and control IDs.
const SNOWFLAKE_COMPONENT_FIELDS: &[(&str, &[&str])] = &[
    ("AttachmentResponse", &["id"]),
    ("AttachmentSnapshot", &["id"]),
    ("ChatAttachmentResponse", &["id", "messageId"]),
    (
        "ListChatAttachmentsResponse",
        &["olderCursor", "newerCursor"],
    ),
    ("UploadUrlResponse", &["attachmentId"]),
    (
        "ChatListItem",
        &["id", "lastReadMessageId", "peerLastReadMessageId"],
    ),
    ("ListChatsResponse", &["nextCursor"]),
    ("ListSyncRemoval", &["chatId", "threadId"]),
    ("ListReadState", &["peerLastReadMessageId"]),
    ("ReadStateResponse", &["lastReadMessageId"]),
    ("AdvanceReadRequest", &["chatId", "threadId", "messageId"]),
    ("AdvanceReadResponse", &["lastReadMessageId"]),
    ("UnreadMentionIdsResponse", &["messageIds"]),
    ("UnreadReactionIdsResponse", &["messageIds"]),
    ("ConversationRef", &["chatId", "threadId"]),
    ("MainUnreadChat", &["chatId"]),
    ("GroupPresenceResponse", &["chatId"]),
    ("ConversationState", &["lastReadMessageId"]),
    ("UnreadState", &["lastReadMessageId"]),
    ("AcknowledgeReactionsBody", &["threadId"]),
    ("FriendRelationshipResponse", &["dmChatId"]),
    ("FriendRequestResponse", &["id", "dmChatId"]),
    ("RelationshipPendingRequest", &["id"]),
    ("RelationshipStatus", &["dmChatId"]),
    ("CreateChatResponse", &["id"]),
    ("GroupInfoResponse", &["id", "avatarImageId"]),
    ("GroupSelectorItem", &["id"]),
    ("ListGroupsResponse", &["nextCursor"]),
    ("AvatarUploadUrlResponse", &["imageId"]),
    ("ChatNotificationSettingResponse", &["chatId"]),
    ("NotificationExceptionsResponse", &["nextCursor"]),
    ("MembershipMessagePolicyChanged", &["chatId"]),
    ("InviteJoinRequestResponse", &["id", "inviteId", "chatId"]),
    ("InviteJoinRequestsChangedPayload", &["chatId"]),
    ("PendingInviteChat", &["chatId"]),
    ("InviteResponse", &["id", "chatId", "requiredChatId"]),
    ("ExternalCreateInviteRequest", &["chatId"]),
    ("ExternalInviteChatResponse", &["id", "avatarImageId"]),
    (
        "CreateMessageBody",
        &[
            "stickerId",
            "replyToId",
            "attachmentIds",
            "spoileredAttachmentIds",
        ],
    ),
    (
        "UpdateMessageBody",
        &["attachmentIds", "spoileredAttachmentIds"],
    ),
    ("BulkDeleteMessagesBody", &["messageIds"]),
    (
        "BulkDeletedPayload",
        &["chatId", "messageIds", "threadRootIds"],
    ),
    ("SystemMessageLinks", &["messageId"]),
    (
        "ForwardedFromInfo",
        &["originalChatId", "originalMessageId"],
    ),
    (
        "MessageResponse",
        &["id", "replyRootId", "chatId", "forwardedBundleId"],
    ),
    (
        "ForwardMessagesBody",
        &["sourceChatId", "messageIds", "threadId"],
    ),
    ("ForwardMessageBody", &["sourceChatId", "threadId"]),
    (
        "ForwardedMessagePreviewResponse",
        &["originalMessageId", "originalChatId"],
    ),
    (
        "ForwardedMessagePreviewSnapshot",
        &["originalMessageId", "originalChatId"],
    ),
    (
        "ForwardedMessageSnapshot",
        &["originalMessageId", "originalChatId"],
    ),
    ("ForwardedStickerSnapshot", &["id", "mediaId"]),
    ("ForwardedReplySnapshot", &["originalMessageId"]),
    ("ForwardedReplyResponse", &["originalMessageId"]),
    (
        "ForwardedBundleRefSnapshot",
        &["originalMessageId", "originalChatId", "forwardedBundleId"],
    ),
    (
        "ForwardedMessageResponse",
        &["originalMessageId", "originalChatId", "forwardedBundleId"],
    ),
    (
        "ListMessagesResponse",
        &["nextCursor", "prevCursor", "olderCursor", "newerCursor"],
    ),
    ("MessagePreview", &["id"]),
    ("CreatePinBody", &["messageId"]),
    ("PinResponse", &["id", "chatId", "threadRootId"]),
    ("ReadReceiptResponse", &["lastReadMessageId"]),
    ("SavedStickerSnapshot", &["id"]),
    ("SavedChatSnapshot", &["id"]),
    (
        "SavedMessageResponse",
        &[
            "id",
            "originalChatId",
            "originalThreadRootId",
            "originalMessageId",
            "originalReplyToMessageId",
            "forwardedBundleId",
        ],
    ),
    ("ListSavedMessagesResponse", &["nextCursor"]),
    ("NotificationExceptionsCleared", &["chatIds"]),
    ("ServiceTokenResponse", &["id"]),
    ("GroupSpeakingModeResponse", &["chatId"]),
    ("MemberSpeakingModeResponse", &["chatId"]),
    ("StickersStickerMediaResponse", &["id"]),
    ("StickerSummary", &["id"]),
    ("StickerSearchItem", &["id"]),
    ("StickerDetailResponse", &["id"]),
    ("StickerPackPreviewSticker", &["id"]),
    ("StickerPackSummary", &["id"]),
    ("StickerPackDetailResponse", &["id"]),
    ("StickerPackDiscoveryItem", &["id"]),
    ("StickerPackOrderItem", &["stickerPackId"]),
    ("UpdateStickerPackOrderItem", &["stickerPackId"]),
    (
        "ThreadListItem",
        &["chatId", "lastReadMessageId", "peerLastReadMessageId"],
    ),
    ("SearchUsersQuery", &["excludeMemberOf"]),
    ("ChatMembershipChangedPayload", &["chatId"]),
    ("MessageSyncChat", &["chatId"]),
    (
        "MessageSyncResumeParams",
        &["priorityChatId", "threadDiscoveryChatId"],
    ),
    ("ThreadDiscoveryParams", &["chatId"]),
    ("ThreadDiscoverySnapshot", &["chatId"]),
    ("ActiveThread", &["threadRootId"]),
    (
        "MessageSyncPageParams",
        &["chatId", "threadId", "before", "after", "around"],
    ),
    ("MessageSyncBatch", &["chatId"]),
    ("MessageSyncChange", &["messageId", "threadRootId"]),
    ("MessageSyncReady", &["chatId"]),
    ("MessageSyncReset", &["chatId"]),
    ("MessageSyncRevoked", &["chatId"]),
    ("MessageSyncPageResult", &["chatId"]),
    ("ReactionUpdatePayload", &["messageId", "chatId"]),
    ("ThreadUpdatePayload", &["threadRootId", "chatId"]),
    (
        "ThreadMembershipChangedPayload",
        &["threadRootId", "chatId"],
    ),
    ("ChatArchiveStateChangedPayload", &["chatId"]),
    (
        "ReadReceiptChangedPayload",
        &["chatId", "threadRootId", "peerLastReadMessageId"],
    ),
    (
        "PinUpdatePayload",
        &["chatId", "pinId", "messageId", "threadRootId"],
    ),
    ("PinOrderPayload", &["chatId", "threadRootId", "pinIds"]),
    ("ReorderPinsBody", &["pinIds"]),
    ("FriendRequestResolvedPayload", &["requestId", "dmChatId"]),
    (
        "NotificationPayload",
        &["chatId", "messageId", "threadRootId"],
    ),
];

pub fn apply_snowflake_markers(document: &mut utoipa::openapi::OpenApi) {
    let mut value = serde_json::to_value(&*document).expect("OpenAPI document is serializable");
    let schemas = value
        .pointer_mut("/components/schemas")
        .and_then(Value::as_object_mut)
        .expect("OpenAPI document has schema components");

    for (component, fields) in SNOWFLAKE_COMPONENT_FIELDS {
        if let Some(schema) = schemas.get_mut(*component) {
            mark_snowflake_component_fields(schema, fields);
        }
    }

    *document = serde_json::from_value(value).expect("marked OpenAPI document is valid");
}

fn mark_snowflake_component_fields(schema: &mut Value, fields: &[&str]) {
    fn mark_fields(schema: &mut Value, fields: &[&str]) {
        let Some(object) = schema.as_object_mut() else {
            return;
        };
        if let Some(properties) = object.get_mut("properties").and_then(Value::as_object_mut) {
            for field in fields {
                if let Some(schema) = properties.get_mut(*field) {
                    mark_snowflake_schema(schema);
                }
            }
        }
        for key in ["allOf", "oneOf", "anyOf"] {
            if let Some(variants) = object.get_mut(key).and_then(Value::as_array_mut) {
                for variant in variants {
                    mark_fields(variant, fields);
                }
            }
        }
    }

    mark_fields(schema, fields);
}

pub fn apply_snowflake_component_markers(schemas: &mut std::collections::BTreeMap<String, Value>) {
    for (component, fields) in SNOWFLAKE_COMPONENT_FIELDS {
        if let Some(schema) = schemas.get_mut(*component) {
            mark_snowflake_component_fields(schema, fields);
        }
    }
}

fn mark_snowflake_schema(schema: &mut Value) {
    let Some(object) = schema.as_object_mut() else {
        return;
    };
    if let Some(items) = object.get_mut("items") {
        mark_snowflake_schema(items);
        return;
    }
    if object.contains_key("type") {
        object.insert("x-snowflake-id".to_owned(), Value::Bool(true));
        return;
    }
    for key in ["oneOf", "anyOf"] {
        if let Some(variants) = object.get_mut(key).and_then(Value::as_array_mut) {
            for variant in variants {
                if variant.get("type") == Some(&Value::String("string".to_owned())) {
                    mark_snowflake_schema(variant);
                }
            }
        }
    }
}
