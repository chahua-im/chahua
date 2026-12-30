use chrono::{TimeZone, Utc};

use crate::{
    features::{
        identity::dto::users::User,
        media::attachments::dto::{AttachmentResponse, AttachmentState},
        stickers::dto::{StickerMediaResponse, StickerSummary},
    },
    models::{Attachment, Message, MessageType, TranscodeStatus},
};

pub(super) fn attachment(kind: &str) -> Attachment {
    Attachment {
        id: 1,
        uploader_uid: Some(7),
        file_name: "file.bin".to_string(),
        kind: kind.to_string(),
        external_reference: "attachments/file.bin".to_string(),
        size: 10,
        created_at: Utc
            .timestamp_millis_opt(1_700_000_000_000)
            .single()
            .unwrap(),
        deleted_at: None,
        width: None,
        height: None,
    }
}

pub(super) fn message(id: i64, patch: impl FnOnce(&mut Message)) -> Message {
    let mut message = Message {
        system_kind: None,
        forwarded_from_message_id: None,
        id,
        message: Some(format!("message {id}")),
        metadata: None,
        message_type: MessageType::Text,
        reply_to_id: None,
        reply_root_id: None,
        client_generated_id: format!("client-{id}"),
        sender_uid: 7,
        chat_id: 10,
        created_at: Utc
            .timestamp_millis_opt(1_700_000_000_000 + id)
            .single()
            .unwrap(),
        updated_at: None,
        deleted_at: None,
        has_attachments: false,
        has_thread: false,
        has_reactions: false,
        sticker_id: None,
        is_published: true,
        transcode_status: TranscodeStatus::None,
        forwarded_bundle_id: None,
    };
    patch(&mut message);
    message
}

pub(super) fn sender() -> User {
    User {
        uid: 7,
        avatar_url: None,
        name: Some("Alice".to_string()),
        gender: 0,
        user_group: None,
    }
}

pub(super) fn attachment_response() -> AttachmentResponse {
    AttachmentResponse {
        spoilered: false,
        id: 1,
        url: "https://example.com/secret.png".to_string(),
        state: AttachmentState::Available,
        kind: "image/png".to_string(),
        size: 123,
        file_name: "secret.png".to_string(),
        width: Some(100),
        height: Some(100),
    }
}

pub(super) fn sticker_response() -> StickerSummary {
    StickerSummary {
        id: 1,
        emoji: Some("🙂".to_string()),
        name: Some("smile".into()),

        created_at: Utc::now(),
        is_favorited: false,
        media: StickerMediaResponse {
            id: 2,
            url: "https://example.com/sticker.webp".to_string(),
            content_type: "image/webp".to_string(),
            size: 456,
            width: Some(128),
            height: Some(128),
        },
    }
}
