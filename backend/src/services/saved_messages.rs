use chrono::Utc;
use diesel::{prelude::*, PgConnection};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::{
    dto::{
        attachments::{AttachmentResponse, AttachmentSnapshot},
        messages::MentionInfo,
        saved_messages::{
            ListSavedMessagesResponse, SavedChatSnapshot, SavedMessageResponse,
            SavedSenderSnapshot, SavedStickerSnapshot,
        },
    },
    errors::AppError,
    models::{Group, Media, Message, MessageType, NewSavedMessage, SavedMessage, Sticker},
    schema::{
        group_membership, groups, media, message_attachments, messages, saved_messages, stickers,
    },
    services::attachment_snapshots::load_attachment_responses,
    services::messages::{build_mention_info, extract_mention_uids},
    services::{avatars::AvatarService, media::MediaStore, user::lookup_user_profiles},
    utils::{ids, ids::IdGen, pagination::validate_limit},
};

pub const DEFAULT_SAVED_MESSAGES_LIMIT: i64 = 30;
pub const MAX_SAVED_MESSAGES_LIMIT: i64 = 100;
const PAGE_ENVELOPE_RESERVE: usize = 4096;
const INVALID_SAVED_MESSAGE_SNAPSHOT: &str = "Saved message snapshot is invalid";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedContentSnapshot {
    attachments: Vec<AttachmentSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    metadata: Option<crate::dto::link_previews::StoredMessageMetadata>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SavedContent {
    Envelope(SavedContentSnapshot),
    Legacy(Vec<AttachmentSnapshot>),
}

pub fn ensure_message_can_be_saved(message: &Message) -> Result<(), AppError> {
    if message.deleted_at.is_some() {
        return Err(AppError::BadRequest("Cannot save deleted message"));
    }

    if !message.is_published {
        return Err(AppError::BadRequest("Cannot save unpublished message"));
    }

    if matches!(&message.message_type, MessageType::System) {
        return Err(AppError::BadRequest("Cannot save system message"));
    }

    Ok(())
}

pub fn saved_messages_limit(limit: Option<i64>) -> i64 {
    validate_limit(
        Some(limit.unwrap_or(DEFAULT_SAVED_MESSAGES_LIMIT)),
        MAX_SAVED_MESSAGES_LIMIT,
    )
}

pub fn split_saved_messages_page<T, F>(rows: Vec<T>, limit: i64, id_for: F) -> (Vec<T>, Option<i64>)
where
    F: Fn(&T) -> i64,
{
    let has_more = rows.len() as i64 > limit;
    let page = rows.into_iter().take(limit as usize).collect::<Vec<_>>();
    let next_cursor = has_more.then(|| page.last().map(id_for)).flatten();
    (page, next_cursor)
}

#[derive(Debug)]
struct ParsedSavedMessage {
    row: SavedMessage,
    attachments: Vec<AttachmentSnapshot>,
    metadata: Option<crate::dto::link_previews::StoredMessageMetadata>,
}

fn parse_saved_message(mut row: SavedMessage) -> Result<ParsedSavedMessage, AppError> {
    let content = deserialize_snapshot::<SavedContent>(
        std::mem::take(&mut row.snapshot_attachments),
        "attachments",
    )?;
    let (attachments, metadata) = match content {
        SavedContent::Envelope(content) => (content.attachments, content.metadata),
        SavedContent::Legacy(attachments) => (attachments, None),
    };
    Ok(ParsedSavedMessage {
        row,
        attachments,
        metadata,
    })
}

fn saved_message_row_to_response(
    parsed: ParsedSavedMessage,
    can_locate_context: bool,
    media: &MediaStore,
    attachment_responses: &HashMap<i64, AttachmentResponse>,
) -> Result<SavedMessageResponse, AppError> {
    let ParsedSavedMessage {
        row,
        attachments,
        metadata,
    } = parsed;
    let attachments = attachments
        .into_iter()
        .filter_map(|snapshot| attachment_responses.get(&snapshot.id).cloned())
        .collect();
    let metadata = metadata.map(|metadata| {
        crate::services::link_previews::project_stored_metadata(metadata, media, Utc::now())
    });
    let sticker = row
        .snapshot_sticker
        .map(|value| deserialize_snapshot::<SavedStickerSnapshot>(value, "sticker"))
        .transpose()?;
    let mentions = deserialize_snapshot::<Vec<MentionInfo>>(row.snapshot_mentions, "mentions")?;
    let sender = deserialize_snapshot::<SavedSenderSnapshot>(row.snapshot_sender, "sender")?;
    let chat = deserialize_snapshot::<SavedChatSnapshot>(row.snapshot_chat, "chat")?;

    Ok(SavedMessageResponse {
        id: row.id,
        original_chat_id: row.original_chat_id,
        original_thread_root_id: row.original_thread_root_id,
        original_message_id: row.original_message_id,
        original_reply_to_message_id: row.original_reply_to_message_id,
        original_sender_uid: row.original_sender_uid,
        original_created_at: row.original_created_at,
        saved_at: row.saved_at,
        message: row.snapshot_message,
        message_type: row.snapshot_message_type,
        forwarded_bundle_id: row.forwarded_bundle_id,
        attachments,
        metadata,
        sticker,
        mentions,
        sender,
        chat,
        can_locate_context,
    })
}

fn load_saved_message_response(
    conn: &mut PgConnection,
    row: SavedMessage,
    can_locate_context: bool,
    media: &MediaStore,
) -> Result<SavedMessageResponse, AppError> {
    let parsed = parse_saved_message(row)?;
    let attachments = load_attachment_responses(
        conn,
        media,
        parsed.attachments.iter().map(|snapshot| snapshot.id),
    )?;
    saved_message_row_to_response(parsed, can_locate_context, media, &attachments)
}

fn deserialize_snapshot<T: DeserializeOwned>(
    value: serde_json::Value,
    field: &'static str,
) -> Result<T, AppError> {
    serde_json::from_value(value).map_err(|err| {
        tracing::error!(
            field,
            error = ?err,
            "failed to deserialize saved message snapshot"
        );
        AppError::Internal(INVALID_SAVED_MESSAGE_SNAPSHOT)
    })
}

fn snapshot_json<T: Serialize>(
    value: &T,
    field: &'static str,
) -> Result<serde_json::Value, AppError> {
    serde_json::to_value(value).map_err(|err| {
        tracing::error!(
            field,
            error = ?err,
            "failed to serialize saved message snapshot"
        );
        AppError::Internal(INVALID_SAVED_MESSAGE_SNAPSHOT)
    })
}

fn ensure_current_chat_membership(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
) -> Result<(), AppError> {
    let exists = diesel::select(diesel::dsl::exists(
        group_membership::table.filter(
            group_membership::chat_id
                .eq(chat_id)
                .and(group_membership::uid.eq(uid)),
        ),
    ))
    .get_result::<bool>(conn)?;

    if !exists {
        return Err(AppError::Forbidden("Not a member of this group"));
    }

    Ok(())
}

fn load_existing_saved_message(
    conn: &mut PgConnection,
    uid: i32,
    message_id: i64,
) -> Result<Option<SavedMessage>, AppError> {
    saved_messages::table
        .filter(
            saved_messages::uid
                .eq(uid)
                .and(saved_messages::original_message_id.eq(message_id)),
        )
        .select(SavedMessage::as_select())
        .first::<SavedMessage>(conn)
        .optional()
        .map_err(Into::into)
}

pub fn load_saved_forwarded_bundle_id(
    conn: &mut PgConnection,
    uid: i32,
    saved_message_id: i64,
) -> Result<i64, AppError> {
    saved_messages::table
        .filter(
            saved_messages::id
                .eq(saved_message_id)
                .and(saved_messages::uid.eq(uid)),
        )
        .select(saved_messages::forwarded_bundle_id)
        .first::<Option<i64>>(conn)
        .optional()?
        .flatten()
        .ok_or(AppError::NotFound("Forwarded messages not found"))
}

fn load_attachment_snapshots(
    conn: &mut PgConnection,
    message: &Message,
) -> Result<Vec<AttachmentSnapshot>, AppError> {
    if !message.has_attachments {
        return Ok(Vec::new());
    }

    let ids = message_attachments::table
        .filter(message_attachments::message_id.eq(message.id))
        .order(message_attachments::position.asc())
        .select(message_attachments::attachment_id)
        .load::<i64>(conn)?;

    Ok(ids
        .into_iter()
        .map(|id| AttachmentSnapshot { id })
        .collect())
}

fn load_sender_and_mentions_snapshots(
    conn: &mut PgConnection,
    avatars: &AvatarService,
    message: &Message,
) -> Result<(SavedSenderSnapshot, Vec<MentionInfo>), AppError> {
    let mention_uids = message
        .message
        .as_deref()
        .map(extract_mention_uids)
        .unwrap_or_default();

    let mut lookup_uids = Vec::with_capacity(mention_uids.len() + 1);
    lookup_uids.push(message.sender_uid);
    for uid in &mention_uids {
        if !lookup_uids.contains(uid) {
            lookup_uids.push(*uid);
        }
    }

    let user_profiles = lookup_user_profiles(conn, &lookup_uids)?;
    let user_avatars = avatars.lookup(&lookup_uids);
    let sender_profile = user_profiles.get(&message.sender_uid);
    let sender = SavedSenderSnapshot {
        uid: message.sender_uid,
        name: sender_profile.and_then(|profile| profile.username.clone()),
        avatar_url: user_avatars.get(&message.sender_uid).cloned().flatten(),
        gender: sender_profile.map(|profile| profile.gender).unwrap_or(0),
        user_group: sender_profile.and_then(|profile| profile.user_group.clone()),
    };
    let mentions = mention_uids
        .into_iter()
        .map(|uid| build_mention_info(uid, &user_avatars, &user_profiles))
        .collect();

    Ok((sender, mentions))
}

fn load_chat_snapshot(
    conn: &mut PgConnection,
    media: &MediaStore,
    chat_id: i64,
) -> Result<SavedChatSnapshot, AppError> {
    let group = groups::table
        .filter(groups::id.eq(chat_id))
        .select(Group::as_select())
        .first::<Group>(conn)?;

    let avatar_url = match group.avatar_image_id {
        Some(avatar_image_id) => media::table
            .filter(
                media::id
                    .eq(avatar_image_id)
                    .and(media::deleted_at.is_null()),
            )
            .select(media::storage_key)
            .first::<String>(conn)
            .optional()?
            .map(|storage_key| media.public_url(&storage_key)),
        None => None,
    };

    Ok(SavedChatSnapshot {
        id: group.id,
        name: group.name,
        avatar_url,
    })
}

fn load_sticker_snapshot(
    conn: &mut PgConnection,
    media: &MediaStore,
    sticker_id: Option<i64>,
) -> Result<Option<SavedStickerSnapshot>, AppError> {
    let Some(sticker_id) = sticker_id else {
        return Ok(None);
    };

    let row = stickers::table
        .inner_join(media::table)
        .filter(stickers::id.eq(sticker_id))
        .select((Sticker::as_select(), Media::as_select()))
        .first::<(Sticker, Media)>(conn)
        .optional()?;

    Ok(row.map(|(sticker, media_row)| SavedStickerSnapshot {
        id: sticker.id,
        emoji: sticker.emoji,
        name: sticker.name,
        media_url: media.public_url(&media_row.storage_key),
        media_content_type: media_row.content_type,
    }))
}

struct SavedMessageSnapshotParts {
    attachments: Vec<AttachmentSnapshot>,
    sticker: Option<SavedStickerSnapshot>,
    mentions: Vec<MentionInfo>,
    sender: SavedSenderSnapshot,
    chat: SavedChatSnapshot,
}

fn build_new_saved_message(
    id: i64,
    uid: i32,
    message: &Message,
    snapshots: SavedMessageSnapshotParts,
) -> Result<NewSavedMessage, AppError> {
    Ok(NewSavedMessage {
        id,
        uid,
        original_chat_id: message.chat_id,
        original_thread_root_id: message.reply_root_id,
        original_message_id: message.id,
        original_reply_to_message_id: message.reply_to_id,
        original_sender_uid: message.sender_uid,
        original_created_at: message.created_at,
        saved_at: Utc::now(),
        snapshot_message: message.message.clone(),
        snapshot_message_type: message.message_type.clone(),
        snapshot_attachments: snapshot_json(
            &SavedContentSnapshot {
                attachments: snapshots.attachments,
                metadata: super::messages::snapshot_link_metadata(message),
            },
            "attachments",
        )?,
        snapshot_sticker: snapshots
            .sticker
            .map(|snapshot| snapshot_json(&snapshot, "sticker"))
            .transpose()?,
        snapshot_mentions: snapshot_json(&snapshots.mentions, "mentions")?,
        snapshot_sender: snapshot_json(&snapshots.sender, "sender")?,
        snapshot_chat: snapshot_json(&snapshots.chat, "chat")?,
        forwarded_bundle_id: if matches!(&message.message_type, MessageType::Forwarded) {
            Some(
                message
                    .forwarded_bundle_id
                    .ok_or(AppError::NotFound("Forwarded messages not found"))?,
            )
        } else {
            None
        },
    })
}

fn load_locatable_chat_ids(
    conn: &mut PgConnection,
    uid: i32,
    rows: &[SavedMessage],
) -> Result<HashSet<i64>, AppError> {
    let chat_ids = rows
        .iter()
        .map(|row| row.original_chat_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();

    if chat_ids.is_empty() {
        return Ok(HashSet::new());
    }

    group_membership::table
        .filter(
            group_membership::uid
                .eq(uid)
                .and(group_membership::chat_id.eq_any(chat_ids)),
        )
        .select(group_membership::chat_id)
        .load::<i64>(conn)
        .map(|rows| rows.into_iter().collect())
        .map_err(Into::into)
}

pub async fn save_message_snapshot(
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
    id_gen: &IdGen,
    uid: i32,
    message_id: i64,
) -> Result<SavedMessageResponse, AppError> {
    let message = messages::table
        .filter(messages::id.eq(message_id))
        .select(Message::as_select())
        .first::<Message>(conn)
        .optional()?
        .ok_or(AppError::NotFound("Message not found"))?;

    ensure_message_can_be_saved(&message)?;
    ensure_current_chat_membership(conn, message.chat_id, uid)?;

    if let Some(existing) = load_existing_saved_message(conn, uid, message_id)? {
        return load_saved_message_response(conn, existing, true, media);
    }

    let attachments = load_attachment_snapshots(conn, &message)?;
    let sticker = load_sticker_snapshot(conn, media, message.sticker_id)?;
    let (sender, mentions) = load_sender_and_mentions_snapshots(conn, avatars, &message)?;
    let chat = load_chat_snapshot(conn, media, message.chat_id)?;

    if let Some(existing) = load_existing_saved_message(conn, uid, message_id)? {
        return load_saved_message_response(conn, existing, true, media);
    }

    let id = match ids::next_message_id(id_gen).await {
        Ok(id) => id,
        Err(err) => {
            tracing::error!(error = ?err, "failed to generate saved message id");
            if let Some(existing) = load_existing_saved_message(conn, uid, message_id)? {
                return load_saved_message_response(conn, existing, true, media);
            }
            return Err(AppError::Internal("ID generation failed"));
        }
    };

    let new_saved_message = build_new_saved_message(
        id,
        uid,
        &message,
        SavedMessageSnapshotParts {
            attachments,
            sticker,
            mentions,
            sender,
            chat,
        },
    )?;

    let inserted = diesel::insert_into(saved_messages::table)
        .values(&new_saved_message)
        .on_conflict((saved_messages::uid, saved_messages::original_message_id))
        .do_nothing()
        .returning(SavedMessage::as_returning())
        .get_result::<SavedMessage>(conn)
        .optional()?;

    let row = match inserted {
        Some(row) => row,
        None => load_existing_saved_message(conn, uid, message_id)?
            .ok_or(AppError::Internal("Saved message insert failed"))?,
    };

    load_saved_message_response(conn, row, true, media)
}

pub fn delete_saved_message_by_original(
    conn: &mut PgConnection,
    uid: i32,
    message_id: i64,
) -> Result<(), AppError> {
    diesel::delete(
        saved_messages::table.filter(
            saved_messages::uid
                .eq(uid)
                .and(saved_messages::original_message_id.eq(message_id)),
        ),
    )
    .execute(conn)?;

    Ok(())
}

pub fn delete_saved_message_by_id(
    conn: &mut PgConnection,
    uid: i32,
    saved_message_id: i64,
) -> Result<(), AppError> {
    diesel::delete(
        saved_messages::table.filter(
            saved_messages::uid
                .eq(uid)
                .and(saved_messages::id.eq(saved_message_id)),
        ),
    )
    .execute(conn)?;

    Ok(())
}

fn fit_saved_messages_page(response: &mut ListSavedMessagesResponse, max_frame_bytes: usize) {
    if response.saved_messages.is_empty() {
        return;
    }
    let shell_bytes = serde_json::to_vec(&ListSavedMessagesResponse {
        saved_messages: Vec::new(),
        next_cursor: Some(i64::MAX),
    })
    .expect("saved messages shell serializes")
    .len();
    let budget = max_frame_bytes.saturating_sub(PAGE_ENVELOPE_RESERVE + shell_bytes);
    let mut keep = 1;
    let mut used = serde_json::to_vec(&response.saved_messages[0])
        .expect("saved message serializes")
        .len();
    while keep < response.saved_messages.len() {
        let next = serde_json::to_vec(&response.saved_messages[keep])
            .expect("saved message serializes")
            .len();
        if used + 1 + next > budget {
            break;
        }
        used += 1 + next;
        keep += 1;
    }
    if keep < response.saved_messages.len() {
        response.saved_messages.truncate(keep);
        response.next_cursor = response.saved_messages.last().map(|message| message.id);
    }
}

pub fn list_saved_messages(
    conn: &mut PgConnection,
    media: &MediaStore,
    uid: i32,
    chat_id: Option<i64>,
    before: Option<i64>,
    limit: Option<i64>,
) -> Result<ListSavedMessagesResponse, AppError> {
    let limit = saved_messages_limit(limit);
    let mut query = saved_messages::table
        .filter(saved_messages::uid.eq(uid))
        .into_boxed();

    if let Some(chat_id) = chat_id {
        query = query.filter(saved_messages::original_chat_id.eq(chat_id));
    }

    if let Some(before) = before {
        query = query.filter(saved_messages::id.lt(before));
    }

    let rows = query
        .order(saved_messages::id.desc())
        .limit(limit + 1)
        .select(SavedMessage::as_select())
        .load::<SavedMessage>(conn)?;

    let (page_rows, next_cursor) = split_saved_messages_page(rows, limit, |row| row.id);
    let locatable_chat_ids = if chat_id.is_some() {
        page_rows
            .iter()
            .map(|row| row.original_chat_id)
            .collect::<HashSet<_>>()
    } else {
        load_locatable_chat_ids(conn, uid, &page_rows)?
    };
    let parsed_rows = page_rows
        .into_iter()
        .map(parse_saved_message)
        .collect::<Result<Vec<_>, _>>()?;
    let attachments = load_attachment_responses(
        conn,
        media,
        parsed_rows
            .iter()
            .flat_map(|row| row.attachments.iter().map(|snapshot| snapshot.id)),
    )?;
    let saved_messages = parsed_rows
        .into_iter()
        .map(|row| {
            let can_locate_context = locatable_chat_ids.contains(&row.row.original_chat_id);
            saved_message_row_to_response(row, can_locate_context, media, &attachments)
        })
        .collect::<Result<Vec<_>, _>>()?;

    let mut response = ListSavedMessagesResponse {
        saved_messages,
        next_cursor,
    };
    fit_saved_messages_page(&mut response, crate::rpc::session::MAX_FRAME_BYTES);
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_message_can_be_saved, saved_message_row_to_response, saved_messages_limit,
        split_saved_messages_page, DEFAULT_SAVED_MESSAGES_LIMIT, MAX_SAVED_MESSAGES_LIMIT,
    };
    use crate::{
        errors::AppError,
        models::{Message, MessageType, SavedMessage, TranscodeStatus},
    };
    use chrono::Utc;
    use serde_json::json;
    fn media_store(base_url: &str) -> crate::services::media::MediaStore {
        crate::services::media::MediaStore::new(
            aws_sdk_s3::Client::from_conf(
                aws_sdk_s3::Config::builder()
                    .behavior_version_latest()
                    .build(),
            ),
            std::sync::Arc::new(crate::config::MediaConfig {
                bucket: "test".into(),
                attachment_prefix: "attachments".into(),
                base_url: Some(base_url.into()),
                endpoint_url: None,
                upload_proxy_path: None,
                max_attachment_file_size_bytes: 1,
            }),
        )
    }

    fn message_for_save() -> Message {
        Message {
            system_kind: None,
            forwarded_from_message_id: None,
            id: 10,
            message: Some("hello".to_string()),
            metadata: None,
            message_type: MessageType::Text,
            reply_to_id: None,
            reply_root_id: None,
            client_generated_id: "client-id".to_string(),
            sender_uid: 7,
            chat_id: 100,
            created_at: Utc::now(),
            updated_at: None,
            deleted_at: None,
            has_attachments: false,
            has_thread: false,
            has_reactions: false,
            sticker_id: None,
            is_published: true,
            transcode_status: TranscodeStatus::None,
            forwarded_bundle_id: None,
        }
    }

    fn saved_row() -> SavedMessage {
        SavedMessage {
            id: 500,
            uid: 7,
            original_chat_id: 100,
            original_thread_root_id: None,
            original_message_id: 10,
            original_reply_to_message_id: None,
            original_sender_uid: 7,
            original_created_at: Utc::now(),
            saved_at: Utc::now(),
            snapshot_message: Some("hello".to_string()),
            snapshot_message_type: MessageType::Text,
            snapshot_attachments: json!([]),
            snapshot_sticker: None,
            snapshot_mentions: json!([]),
            snapshot_sender: json!({
                "uid": 7,
                "name": "Alice",
                "avatarUrl": "https://example.com/avatar.jpg",
                "gender": 1
            }),
            snapshot_chat: json!({
                "id": "100",
                "name": "General",
                "avatarUrl": null
            }),
            forwarded_bundle_id: None,
        }
    }

    #[test]
    fn ensure_message_can_be_saved_rejects_deleted_messages() {
        let mut message = message_for_save();
        message.deleted_at = Some(Utc::now());

        let err = ensure_message_can_be_saved(&message).expect_err("deleted message rejected");

        assert!(matches!(
            err,
            AppError::BadRequest("Cannot save deleted message")
        ));
    }

    #[test]
    fn ensure_message_can_be_saved_rejects_unpublished_messages() {
        let mut message = message_for_save();
        message.is_published = false;

        let err = ensure_message_can_be_saved(&message).expect_err("unpublished message rejected");

        assert!(matches!(
            err,
            AppError::BadRequest("Cannot save unpublished message")
        ));
    }

    #[test]
    fn ensure_message_can_be_saved_rejects_system_messages() {
        let mut message = message_for_save();
        message.message_type = MessageType::System;

        let err = ensure_message_can_be_saved(&message).expect_err("system message rejected");

        assert!(matches!(
            err,
            AppError::BadRequest("Cannot save system message")
        ));
    }

    #[test]
    fn ensure_message_can_be_saved_allows_published_non_system_messages() {
        for message_type in [
            MessageType::Text,
            MessageType::Audio,
            MessageType::File,
            MessageType::Sticker,
            MessageType::Invite,
        ] {
            let mut message = message_for_save();
            message.message_type = message_type;

            ensure_message_can_be_saved(&message).expect("message can be saved");
        }
    }

    #[test]
    fn saved_messages_limit_defaults_to_thirty_and_caps_to_max() {
        assert_eq!(saved_messages_limit(None), DEFAULT_SAVED_MESSAGES_LIMIT);
        assert_eq!(saved_messages_limit(Some(500)), MAX_SAVED_MESSAGES_LIMIT);
        assert_eq!(saved_messages_limit(Some(0)), 1);
    }

    #[test]
    fn split_saved_messages_page_has_no_cursor_without_extra_row() {
        let (page, next_cursor) = split_saved_messages_page(vec![30, 20], 2, |id| *id);

        assert_eq!(page, vec![30, 20]);
        assert_eq!(next_cursor, None);
    }

    #[test]
    fn split_saved_messages_page_uses_last_returned_id_when_extra_row_exists() {
        let (page, next_cursor) = split_saved_messages_page(vec![30, 20, 10], 2, |id| *id);

        assert_eq!(page, vec![30, 20]);
        assert_eq!(next_cursor, Some(20));
    }
    #[test]
    fn link_preview_saved_snapshot_is_immutable_and_projects_current_media() {
        let mut source = message_for_save();
        source.metadata = Some(json!({"linkPreviews": [
            {"url":"https://ready.example/", "status":"ready", "title":"Original",
             "image":{"storageKey":"link-previews/image.webp","width":32,"height":24}},
            {"url":"https://pending.example/", "status":"pending", "expiresAt":"2030-01-01T00:00:00Z"}
        ]}));
        let old = saved_row();
        let parts = super::SavedMessageSnapshotParts {
            attachments: Vec::new(),
            sticker: None,
            mentions: Vec::new(),
            sender: serde_json::from_value(old.snapshot_sender.clone()).unwrap(),
            chat: serde_json::from_value(old.snapshot_chat.clone()).unwrap(),
        };
        let captured = super::build_new_saved_message(500, 7, &source, parts).unwrap();
        source.metadata = None;
        source.message = None;
        let mut row = old;
        row.snapshot_attachments = captured.snapshot_attachments;
        let response = saved_message_row_to_response(
            super::parse_saved_message(row).unwrap(),
            true,
            &media_store("https://new.example"),
            &Default::default(),
        )
        .unwrap();
        let metadata = response.metadata.unwrap();
        assert_eq!(metadata.link_previews.len(), 1);
        assert_eq!(metadata.link_previews[0].title.as_deref(), Some("Original"));
        assert_eq!(
            metadata.link_previews[0].image.as_ref().unwrap().url,
            "https://new.example/link-previews/image.webp"
        );
        assert!(metadata.link_previews[0].expires_at.is_none());
        let legacy = saved_message_row_to_response(
            super::parse_saved_message(saved_row()).unwrap(),
            true,
            &media_store("https://new.example"),
            &Default::default(),
        )
        .unwrap();
        assert!(legacy.metadata.is_none());
        assert!(legacy.attachments.is_empty());
    }

    #[test]
    fn saved_attachment_snapshots_resolve_current_rows_in_capture_order() {
        use diesel::{connection::SimpleConnection, prelude::*, PgConnection};
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.test_transaction::<_, AppError, _>(|conn| {
            conn.batch_execute(
                "CREATE TEMP TABLE attachments (LIKE public.attachments INCLUDING ALL);
                 CREATE TEMP TABLE message_attachments (LIKE public.message_attachments INCLUDING ALL);
                 INSERT INTO attachments(id, kind, external_reference, file_name,
                    size, width, height, deleted_at, created_at) VALUES
                 (1, 'image/png', 'first', 'first.png', 123, 320, 240, now(), now()),
                 (2, 'image/jpeg', 'second', 'second.jpg', 456, 640, 480, NULL, now());
                 INSERT INTO message_attachments(message_id, attachment_id, position) VALUES
                 (10, 1, 0), (10, 2, 1);",
            )?;
            let mut source = message_for_save();
            source.has_attachments = true;
            let media = media_store("https://media.example");
            let snapshots = super::load_attachment_snapshots(conn, &source)?;
            assert_eq!(serde_json::to_value(&snapshots).unwrap(), json!([{"id":"1"}, {"id":"2"}]));
            let mut row = saved_row();
            row.snapshot_attachments = serde_json::to_value(&snapshots).unwrap();
            conn.batch_execute(
                "DELETE FROM message_attachments WHERE message_id=10;
                 UPDATE attachments SET deleted_at=now() WHERE id=2;",
            )?;
            let response = super::load_saved_message_response(conn, row.clone(), false, &media)?;
            assert_eq!(response.attachments.iter().map(|a| a.id).collect::<Vec<_>>(), [1, 2]);
            assert!(response.attachments.iter().all(|a|
                a.state == crate::dto::attachments::AttachmentState::Unavailable));
            assert_eq!((response.attachments[0].width, response.attachments[0].height), (Some(320), Some(240)));
            assert_eq!(response.attachments[0].file_name, "first.png");
            assert!(!serde_json::to_string(&response).unwrap().contains("externalReference"));

            row.snapshot_attachments = json!({"attachments": [
                {"id":"2", "externalReference":"old-key", "order":1},
                {"id":"999", "kind":"image/png"},
                {"id":"1", "url":"old-url"}
            ]});
            let legacy = super::load_saved_message_response(conn, row.clone(), false, &media)?;
            assert_eq!(legacy.attachments.iter().map(|a| a.id).collect::<Vec<_>>(), [2, 1]);
            assert!(legacy.attachments.iter().all(|a|
                a.state == crate::dto::attachments::AttachmentState::Unavailable));
            row.snapshot_attachments = json!([
                {"id":"1", "externalReference":"old-key", "url":"old-url", "order":0}
            ]);
            let legacy = super::load_saved_message_response(conn, row.clone(), false, &media)?;
            assert_eq!(legacy.attachments[0].id, 1);
            assert_eq!(legacy.attachments[0].state, crate::dto::attachments::AttachmentState::Unavailable);

            conn.batch_execute("ALTER TABLE attachments RENAME COLUMN kind TO hidden_kind;")?;
            assert!(super::load_saved_message_response(conn, row, false, &media).is_err());
            Ok(())
        });
    }

    #[test]
    fn saved_message_row_to_response_returns_internal_error_for_malformed_snapshot_json() {
        let mut row = saved_row();
        row.snapshot_attachments = json!({"not": "a list"});

        let err =
            super::parse_saved_message(row).expect_err("malformed JSON returns controlled error");

        assert!(matches!(
            err,
            AppError::Internal("Saved message snapshot is invalid")
        ));
    }

    #[test]
    fn fit_saved_messages_page_truncates_prefix_and_updates_next_cursor() {
        let media = media_store("https://media.example");
        let saved = [500_i64, 400, 300, 200]
            .into_iter()
            .map(|id| {
                let mut row = saved_row();
                row.id = id;
                row.snapshot_message = Some("x".repeat(200));
                saved_message_row_to_response(row, true, &media).unwrap()
            })
            .collect::<Vec<_>>();
        let two_item_frame = super::PAGE_ENVELOPE_RESERVE
            + serde_json::to_vec(&super::ListSavedMessagesResponse {
                saved_messages: saved[..2].to_vec(),
                next_cursor: Some(i64::MAX),
            })
            .unwrap()
            .len()
            + 32;

        let mut response = super::ListSavedMessagesResponse {
            saved_messages: saved,
            next_cursor: None,
        };
        super::fit_saved_messages_page(&mut response, two_item_frame);
        let ids: Vec<i64> = response.saved_messages.iter().map(|m| m.id).collect();
        assert_eq!(ids, vec![500, 400]);
        assert_eq!(response.next_cursor, Some(400));
        assert!(
            super::PAGE_ENVELOPE_RESERVE + serde_json::to_vec(&response).unwrap().len()
                <= two_item_frame
        );
    }
}
