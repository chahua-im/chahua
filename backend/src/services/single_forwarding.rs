//! Single-message forwarding keeps message content, shared bundles and a flattened origin.

use std::collections::{HashMap, HashSet};

use diesel::prelude::*;
use serde::{Deserialize, Serialize};

use crate::{
    dto::{
        messages::{ForwardMessageBody, ForwardedFromInfo},
        rpc::messages::ForwardTarget,
    },
    errors::AppError,
    models::{Attachment, GroupKind, Message, MessageType},
    schema::{attachments, message_attachments, messages},
    services::{
        avatars::AvatarService,
        forwarding::{acquire_forward_retry_lock, load_forward_sources, source_placeholder},
        media::MediaStore,
        messages::{
            build_sender, capture_forwarded_thread_reply_counts, redact_forwarded_invite_preview,
            PreparedForwardOrigin, PreparedMessageSend, MESSAGE_ID_CONFLICT,
        },
        user::UserProfile,
    },
};

#[derive(Clone, Copy)]
pub(crate) struct SingleForwardDeps<'a> {
    pub media: &'a MediaStore,
    pub avatars: &'a AvatarService,
}

pub(crate) enum PreparedSingleForward {
    Existing(Box<Message>),
    New(Box<PreparedMessageSend>),
}

fn validate_retry(
    existing: &Message,
    uid: i32,
    destination_chat_id: i64,
    thread_id: Option<i64>,
    origin_id: i64,
    bundle_id: Option<i64>,
) -> Result<(), AppError> {
    if existing.sender_uid == uid
        && existing.chat_id == destination_chat_id
        && existing.reply_root_id == thread_id
        && existing.forwarded_from_message_id == Some(origin_id)
        && existing.forwarded_bundle_id == bundle_id
    {
        return Ok(());
    }
    Err(AppError::Conflict(MESSAGE_ID_CONFLICT))
}

/// Must run inside the caller's send transaction, after destination authorization.
/// Retries intentionally still require access to the selected source. Different
/// copies of the same flattened origin are equivalent for this API.
pub(crate) async fn prepare_single_forward(
    conn: &mut PgConnection,
    deps: SingleForwardDeps<'_>,
    uid: i32,
    destination_chat_id: i64,
    destination_kind: GroupKind,
    source_message_id: i64,
    body: &ForwardMessageBody,
) -> Result<PreparedSingleForward, AppError> {
    acquire_forward_retry_lock(conn, &body.client_generated_id)?;
    // The shared source lock prevents an edit from replacing attachments during the copy.
    let source = load_forward_sources(conn, uid, body.source_chat_id, &[source_message_id])?
        .selected
        .pop()
        .ok_or(AppError::NotFound("Message not found"))?;
    let origin_id = source.forwarded_from_message_id.unwrap_or(source.id);
    if let Some(existing) = messages::table
        .filter(messages::client_generated_id.eq(&body.client_generated_id))
        .for_update()
        .select(Message::as_select())
        .first::<Message>(conn)
        .optional()?
    {
        if source.message_type == MessageType::Sticker
            && existing.message_type == MessageType::Sticker
            && existing.forwarded_from_message_id.is_none()
            && existing.sticker_id == source.sticker_id
            && existing.sender_uid == uid
            && existing.chat_id == destination_chat_id
            && existing.reply_root_id == body.thread_id
        {
            return Ok(PreparedSingleForward::Existing(Box::new(existing)));
        }
        validate_retry(
            &existing,
            uid,
            destination_chat_id,
            body.thread_id,
            origin_id,
            source.forwarded_bundle_id,
        )?;
        return Ok(PreparedSingleForward::Existing(Box::new(existing)));
    }

    let prepared = capture_single_forward(
        conn,
        deps,
        uid,
        &ForwardTarget {
            chat_id: destination_chat_id,
            thread_id: body.thread_id,
            client_generated_id: body.client_generated_id.clone(),
        },
        destination_kind,
        &source,
        body.allow_placeholders,
    )
    .await?;
    Ok(PreparedSingleForward::New(Box::new(prepared)))
}

/// Capture content while the source row is locked against edits and recalls.
pub(super) async fn capture_single_forward(
    conn: &mut PgConnection,
    deps: SingleForwardDeps<'_>,
    uid: i32,
    target: &ForwardTarget,
    destination_kind: GroupKind,
    source: &Message,
    allow_pending_audio: bool,
) -> Result<PreparedMessageSend, AppError> {
    let origin_id = source.forwarded_from_message_id.unwrap_or(source.id);
    let placeholder = source_placeholder(source, allow_pending_audio)?;
    let thread_reply_counts =
        capture_forwarded_thread_reply_counts(conn, std::slice::from_ref(source))?;
    let mut metadata = placeholder
        .is_none()
        .then(|| super::messages::snapshot_link_metadata(source))
        .flatten()
        .map(|metadata| serde_json::to_value(metadata).expect("snapshot metadata is serializable"));
    let thread_reply_count = thread_reply_counts.get(&source.id).copied();
    let origin = capture_forward_origin(conn, deps, uid, source).await?;
    let (quoted_origin, forward_origin) = match origin {
        Some(PreparedForwardOrigin::Resolved(info))
            if info.original_reply_to.is_some()
                || info.original_reply_unavailable == Some(true) =>
        {
            (Some(info), None)
        }
        other => (None, other),
    };
    if quoted_origin.is_some() || thread_reply_count.is_some() {
        let forward = ForwardMetadata {
            origin: quoted_origin,
            thread_reply_count,
        };
        metadata.get_or_insert_with(|| serde_json::json!({}))["forward"] =
            serde_json::to_value(forward).expect("forward metadata is serializable");
    }
    if let Some(reason) = placeholder {
        let prepared = PreparedMessageSend {
            system_kind: None,
            chat_id: target.chat_id,
            chat_kind: destination_kind,
            sender_uid: uid,
            message: Some(reason.as_str().to_owned()),
            metadata,
            message_type: MessageType::Placeholder,
            sticker_id: None,
            reply_to_id: None,
            reply_root_id: target.thread_id,
            client_generated_id: target.client_generated_id.clone(),
            attachments: super::messages::PreparedAttachments::ForwardReferences(vec![]),
            publish_immediately: true,
            forwarded_from_message_id: Some(origin_id),
            forwarded_bundle_id: None,
            forwarded_preview: None,
            forward_origin,
        };
        return Ok(prepared);
    }

    let attachment_ids = message_attachments::table
        .filter(message_attachments::message_id.eq(source.id))
        .order(message_attachments::position.asc())
        .select(message_attachments::attachment_id)
        .load::<i64>(conn)?;
    let mut source_attachments = attachments::table
        .filter(attachments::id.eq_any(&attachment_ids))
        .order(attachments::id.asc())
        .for_share()
        .select(Attachment::as_select())
        .load::<Attachment>(conn)?;
    source_attachments
        .sort_unstable_by_key(|row| attachment_ids.iter().position(|id| *id == row.id));
    if source_attachments
        .iter()
        .any(|attachment| attachment.deleted_at.is_some())
    {
        return Err(AppError::BadRequest(
            "Messages with unavailable attachments cannot be forwarded",
        ));
    }
    let prepared = PreparedMessageSend {
        system_kind: None,
        chat_id: target.chat_id,
        chat_kind: destination_kind,
        sender_uid: uid,
        message: source.message.clone(),
        metadata,
        message_type: source.message_type.clone(),
        sticker_id: source.sticker_id,
        reply_to_id: None,
        reply_root_id: target.thread_id,
        client_generated_id: target.client_generated_id.clone(),
        attachments: super::messages::PreparedAttachments::ForwardReferences(source_attachments),
        publish_immediately: true,
        forwarded_from_message_id: (source.message_type != MessageType::Sticker)
            .then_some(origin_id),
        // Bundles are immutable. Reuse the selected bundle without adding a nesting level;
        // the normal message hydrator loads its compact preview for the send response.
        forwarded_bundle_id: source.forwarded_bundle_id,
        forwarded_preview: None,
        forward_origin,
    };
    Ok(prepared)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ForwardMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<ForwardedFromInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_reply_count: Option<i64>,
}

async fn capture_forward_origin(
    conn: &mut PgConnection,
    deps: SingleForwardDeps<'_>,
    uid: i32,
    source: &Message,
) -> Result<Option<PreparedForwardOrigin>, AppError> {
    if source.message_type == MessageType::Sticker {
        return Ok(None);
    }
    if let Some(origin) = frozen_origin(source) {
        return Ok(Some(PreparedForwardOrigin::Resolved(origin)));
    }
    if source.reply_to_id.is_none() && source.forwarded_from_message_id.is_none() {
        return Ok(Some(PreparedForwardOrigin::Source {
            chat_id: source.chat_id,
            message_id: source.id,
            sender_uid: source.sender_uid,
        }));
    }
    if source.message_type == MessageType::Forwarded {
        // A reforwarded card points at the first card, not the selected copy.
        return Ok(None);
    }
    // A reforward keeps the stored quote or its unavailable state.
    let attribution = Message {
        has_thread: false,
        has_reactions: false,
        message: None,
        ..source.clone()
    };
    let original = super::messages::hydrate_messages(
        conn,
        vec![attribution],
        deps.media,
        deps.avatars,
        uid,
        None,
        super::messages::HydrationMode::ForwardOrigin,
    )
    .await?
    .into_iter()
    .next()
    .ok_or(AppError::Internal("Failed to capture forward origin"))?;
    Ok(original
        .forwarded_from
        .or_else(|| {
            original.reply_to_message.map(|reply| ForwardedFromInfo {
                sender: original.sender,
                original_chat_id: original.chat_id,
                original_message_id: original.id,
                original_reply_to: Some(reply),
                original_reply_unavailable: None,
            })
        })
        .map(redact_invite_origin)
        .map(PreparedForwardOrigin::Resolved))
}

struct ForwardOriginal {
    chat_id: i64,
    sender_uid: i32,
    has_reply: bool,
}

/// Forwarded content is a snapshot. Legacy attribution needs only the source identity
/// and whether a quote is missing, never the source or quoted message text.
#[derive(Default)]
pub(crate) struct ForwardOrigins {
    frozen: HashMap<i64, ForwardedFromInfo>,
    originals: HashMap<i64, ForwardOriginal>,
    reply_scopes: HashMap<i64, (i64, Option<i64>)>,
}

impl ForwardOrigins {
    /// Lightweight previews only need attribution, without original replies.
    pub(crate) fn load_attribution<'a>(
        &mut self,
        conn: &mut PgConnection,
        sources: impl Iterator<Item = &'a Message>,
    ) -> QueryResult<()> {
        let mut ids = HashSet::new();
        for message in sources {
            if message.deleted_at.is_some()
                || message.message_type == MessageType::Sticker
                || self.frozen.contains_key(&message.id)
            {
                continue;
            }
            if let Some(origin) = frozen_origin(message) {
                self.frozen.insert(message.id, origin);
            } else if let Some(id) = message.forwarded_from_message_id {
                if !self.originals.contains_key(&id) {
                    ids.insert(id);
                }
            }
        }
        if !ids.is_empty() {
            let rows = messages::table
                .filter(messages::id.eq_any(ids))
                .select((
                    messages::id,
                    messages::chat_id,
                    messages::sender_uid,
                    messages::reply_to_id.is_not_null(),
                ))
                .load::<(i64, i64, i32, bool)>(conn)?;
            self.originals.extend(
                rows.into_iter()
                    .map(|(id, chat_id, sender_uid, has_reply)| {
                        (
                            id,
                            ForwardOriginal {
                                chat_id,
                                sender_uid,
                                has_reply,
                            },
                        )
                    }),
            );
        }
        Ok(())
    }

    pub(crate) fn load<'a>(
        &mut self,
        conn: &mut PgConnection,
        displayed: &'a [Message],
        quoted: impl Iterator<Item = &'a Message>,
        include_reply_scopes: bool,
    ) -> QueryResult<()> {
        self.load_attribution(conn, displayed.iter().chain(quoted))?;
        if !include_reply_scopes {
            return Ok(());
        }
        let scope_ids: HashSet<_> = displayed
            .iter()
            .filter_map(|message| {
                let origin = self.frozen.get(&message.id)?;
                let reply = origin.original_reply_to.as_deref()?;
                (origin.original_chat_id == message.chat_id && !reply.is_deleted)
                    .then_some(reply.id)
            })
            .collect();
        if !scope_ids.is_empty() {
            self.reply_scopes = messages::table
                .filter(messages::id.eq_any(scope_ids))
                .filter(messages::is_published.eq(true))
                .filter(messages::deleted_at.is_null())
                .select((messages::id, (messages::chat_id, messages::reply_root_id)))
                .load::<(i64, (i64, Option<i64>))>(conn)?
                .into_iter()
                .collect();
        }
        Ok(())
    }

    pub(crate) fn can_jump_to_original_reply(
        &self,
        message: &Message,
        origin: &ForwardedFromInfo,
    ) -> bool {
        let Some(reply) = origin
            .original_reply_to
            .as_deref()
            .filter(|r| !r.is_deleted)
        else {
            return false;
        };
        self.reply_scopes
            .get(&reply.id)
            .is_some_and(|&(chat_id, root)| {
                chat_id == message.chat_id
                    && (root == message.reply_root_id || message.reply_root_id == Some(reply.id))
            })
    }

    pub(crate) fn collect_uids(&self, uids: &mut HashSet<i32>) {
        uids.extend(self.originals.values().map(|original| original.sender_uid));
    }

    pub(crate) fn name_for(
        &self,
        message: &Message,
        profiles: &HashMap<i32, UserProfile>,
    ) -> Option<String> {
        if message.deleted_at.is_some() || message.message_type == MessageType::Sticker {
            return None;
        }
        if let Some(origin) = self.frozen.get(&message.id) {
            return origin.sender.name.clone();
        }
        let original = self.originals.get(&message.forwarded_from_message_id?)?;
        profiles.get(&original.sender_uid)?.username.clone()
    }

    pub(crate) fn info_for(
        &self,
        message: &Message,
        avatars: &HashMap<i32, Option<String>>,
        profiles: &HashMap<i32, UserProfile>,
    ) -> Option<ForwardedFromInfo> {
        if message.deleted_at.is_some() || message.message_type == MessageType::Sticker {
            return None;
        }
        if let Some(origin) = self.frozen.get(&message.id) {
            return Some(origin.clone());
        }
        let original_message_id = message.forwarded_from_message_id?;
        let original = self.originals.get(&original_message_id)?;
        Some(ForwardedFromInfo {
            sender: build_sender(original.sender_uid, avatars, profiles),
            original_chat_id: original.chat_id,
            original_message_id,
            original_reply_to: None,
            original_reply_unavailable: original.has_reply.then_some(true),
        })
    }
}

fn redact_invite_origin(mut origin: ForwardedFromInfo) -> ForwardedFromInfo {
    if let Some(reply) = origin.original_reply_to.as_deref_mut() {
        redact_forwarded_invite_preview(reply);
    }
    origin
}

fn frozen_origin(message: &Message) -> Option<ForwardedFromInfo> {
    let origin = message.metadata.as_ref()?.pointer("/forward/origin")?;
    ForwardedFromInfo::deserialize(origin)
        .ok()
        .map(redact_invite_origin)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ForwardPlaceholder, TranscodeStatus};
    use crate::utils::ids::{self, IdGen};
    use chrono::Utc;

    fn test_id_gen() -> &'static IdGen {
        static GENERATOR: std::sync::OnceLock<IdGen> = std::sync::OnceLock::new();
        GENERATOR.get_or_init(|| ids::new_generator(0))
    }

    fn message(id: i64) -> Message {
        Message {
            system_kind: None,
            id,
            message: Some("hello @[uid:9]".into()),
            metadata: None,
            message_type: MessageType::Text,
            reply_to_id: None,
            reply_root_id: None,
            client_generated_id: format!("single-forward-{id}"),
            sender_uid: 7,
            chat_id: 42,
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
            forwarded_from_message_id: None,
        }
    }

    #[test]
    fn only_unfinished_audio_requires_placeholder_consent() {
        let mut source = message(42);
        for (kind, status, pending) in [
            (MessageType::Text, TranscodeStatus::None, false),
            (MessageType::Audio, TranscodeStatus::None, true),
            (MessageType::Audio, TranscodeStatus::Pending, true),
            (MessageType::Audio, TranscodeStatus::Done, false),
            (MessageType::Audio, TranscodeStatus::Failed, false),
        ] {
            source.message_type = kind;
            source.transcode_status = status;
            let reason = ForwardPlaceholder::PendingAudio;
            assert_eq!(
                source_placeholder(&source, true).unwrap(),
                pending.then_some(reason)
            );
            assert_eq!(source_placeholder(&source, false).is_err(), pending);
        }
    }

    #[test]
    fn rejects_system_messages_and_single_invites() {
        let mut source = message(42);
        for kind in [MessageType::System, MessageType::Invite] {
            source.message_type = kind;
            assert!(matches!(
                source_placeholder(&source, true),
                Err(AppError::BadRequest(_))
            ));
        }
    }

    #[test]
    fn retry_matches_sender_destination_origin_and_bundle() {
        let mut existing = message(100);
        existing.forwarded_from_message_id = Some(1);
        existing.forwarded_bundle_id = Some(90);
        existing.reply_root_id = Some(80);
        assert!(validate_retry(&existing, 7, 42, Some(80), 1, Some(90)).is_ok());
        for (uid, chat, thread, origin, bundle) in [
            (8, 42, Some(80), 1, Some(90)),
            (7, 43, Some(80), 1, Some(90)),
            (7, 42, None, 1, Some(90)),
            (7, 42, Some(80), 2, Some(90)),
            (7, 42, Some(80), 1, Some(91)),
        ] {
            assert!(matches!(
                validate_retry(&existing, uid, chat, thread, origin, bundle),
                Err(AppError::Conflict(_))
            ));
        }
    }

    #[test]
    fn old_forward_keeps_attribution_and_hides_the_missing_snapshot() {
        let mut forwarded = message(100);
        forwarded.forwarded_from_message_id = Some(1);
        let mut origins = ForwardOrigins {
            originals: HashMap::from([(
                1,
                ForwardOriginal {
                    chat_id: 17,
                    sender_uid: 8,
                    has_reply: true,
                },
            )]),
            ..Default::default()
        };
        let info = origins
            .info_for(&forwarded, &HashMap::new(), &HashMap::new())
            .unwrap();
        assert_eq!(info.sender.uid, 8);
        let response = serde_json::to_value(&info).unwrap();
        assert_eq!(response["originalReplyUnavailable"], true);
        assert!(response.get("originalReplyTo").is_none());
        assert!(!origins.can_jump_to_original_reply(&forwarded, &info));

        origins.originals.get_mut(&1).unwrap().has_reply = false;
        let info = origins
            .info_for(&forwarded, &HashMap::new(), &HashMap::new())
            .unwrap();
        assert!(serde_json::to_value(info)
            .unwrap()
            .get("originalReplyUnavailable")
            .is_none());
    }

    #[test]
    fn request_accepts_string_ids_and_optional_thread() {
        let mut json = serde_json::json!({"sourceChatId": "42", "clientGeneratedId": "retry"});
        let body: ForwardMessageBody = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(body.source_chat_id, 42);
        assert_eq!(body.thread_id, None);
        json["threadId"] = "80".into();
        let body: ForwardMessageBody = serde_json::from_value(json).unwrap();
        assert_eq!(body.thread_id, Some(80));
    }

    /// Run against a migrated disposable database. Dropping the connection
    /// rolls back the fixture, including when an assertion fails.
    #[tokio::test]
    async fn database_attachment_copy_and_retry_require_live_source_access() {
        use diesel::connection::SimpleConnection;
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = PgConnection::establish(&url).expect("connect to test database");
        conn.batch_execute(
            "BEGIN;
             INSERT INTO groups(id, name) VALUES (-76000, 'single-forward-test');
             INSERT INTO group_membership(chat_id, uid) VALUES (-76000, 76000);
             INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                                  client_generated_id, created_at, has_attachments)
             VALUES (-76001, -76000, 76001, 'file', NULL, 'single-forward-source-test', NOW(), true);
             INSERT INTO attachments(id, uploader_uid, kind, external_reference, size,
                                     created_at, file_name, deleted_at)
             VALUES (-76002, 76001, 'application/pdf', 'last', 2, NOW(), 'last.pdf', NULL),
                    (-76003, 76001, 'application/pdf', 'first', 1, NOW(), 'first.pdf', NULL),
                    (-76004, 76001, 'application/pdf', 'deleted', 3, NOW(), 'deleted.pdf', NOW());
             INSERT INTO message_attachments(message_id, attachment_id, position)
             VALUES (-76001, -76003, 0), (-76001, -76004, 1), (-76001, -76002, 2);",
        ).unwrap();
        let media = crate::services::media::test_media_store("https://media.example");
        let avatars = AvatarService::new(None, crate::metrics::Metrics::new().avatars);
        let deps = SingleForwardDeps {
            media: &media,
            avatars: &avatars,
        };
        let body = ForwardMessageBody {
            allow_placeholders: false,
            source_chat_id: -76000,
            client_generated_id: "single-forward-retry-test".into(),
            thread_id: None,
        };
        assert!(matches!(
            prepare_single_forward(
                &mut conn,
                deps,
                76000,
                -76000,
                GroupKind::Group,
                -76001,
                &body,
            )
            .await,
            Err(AppError::BadRequest(
                "Messages with unavailable attachments cannot be forwarded"
            ))
        ));
        let source = messages::table
            .find(-76001_i64)
            .select(Message::as_select())
            .first::<Message>(&mut conn)
            .unwrap();
        assert!(matches!(
            crate::services::messages::capture_forwarded_bundle_items(
                &mut conn,
                super::super::forwarding::ForwardSources {
                    selected: vec![source],
                    external_replies: Vec::new(),
                },
                |_, _| true,
            ),
            Err(AppError::BadRequest(
                "Messages with unavailable attachments cannot be forwarded"
            ))
        ));
        // Removing a tombstone from the source permits forwarding the remaining
        // available attachments, without resurrecting the removed upload.
        conn.batch_execute(
            "DELETE FROM message_attachments WHERE attachment_id=-76004 AND message_id=-76001;",
        )
        .unwrap();
        let PreparedSingleForward::New(prepared) = prepare_single_forward(
            &mut conn,
            deps,
            76000,
            -76000,
            GroupKind::Group,
            -76001,
            &body,
        )
        .await
        .unwrap() else {
            panic!("first attempt must prepare a new copy")
        };
        let copies = prepared.attachments.forward_references();
        assert_eq!(copies.len(), 2);
        assert_eq!(
            copies
                .iter()
                .map(|a| a.external_reference.as_str())
                .collect::<Vec<_>>(),
            ["first", "last"]
        );
        assert_eq!(
            copies.iter().map(|a| a.id).collect::<Vec<_>>(),
            [-76003, -76002]
        );
        assert!(copies.iter().all(|a| a.uploader_uid == Some(76001)));

        // Simulate the committed send, then retry the same operation.
        conn.batch_execute(
            "INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id,
                                  created_at, forwarded_from_message_id)
             VALUES (-76005, -76000, 76000, 'file', 'single-forward-retry-test', NOW(), -76001);
             INSERT INTO message_attachments(message_id, attachment_id, position)
             VALUES (-76005, -76003, 0), (-76005, -76002, 1);",
        )
        .unwrap();
        let PreparedSingleForward::Existing(existing) = prepare_single_forward(
            &mut conn,
            deps,
            76000,
            -76000,
            GroupKind::Group,
            -76001,
            &body,
        )
        .await
        .unwrap() else {
            panic!("retry must reuse the existing message")
        };
        assert_eq!(existing.id, -76005);
        conn.batch_execute("UPDATE messages SET deleted_at=NOW() WHERE id=-76001;")
            .unwrap();
        assert!(matches!(
            prepare_single_forward(
                &mut conn,
                deps,
                76000,
                -76000,
                GroupKind::Group,
                -76001,
                &body,
            )
            .await,
            Err(AppError::NotFound(_))
        ));
        conn.batch_execute(
            "UPDATE messages SET deleted_at=NULL WHERE id=-76001;
                            DELETE FROM group_membership WHERE chat_id=-76000;",
        )
        .unwrap();
        assert!(matches!(
            prepare_single_forward(
                &mut conn,
                deps,
                76000,
                -76000,
                GroupKind::Group,
                -76001,
                &body,
            )
            .await,
            Err(AppError::Forbidden(_))
        ));
        let target = messages::table
            .find(-76001_i64)
            .select(crate::services::message_deletion::DeletionTarget::as_select())
            .first::<crate::services::message_deletion::DeletionTarget>(&mut conn)
            .unwrap();
        crate::services::message_deletion::soft_delete_batch(&mut conn, &[target]).unwrap();
        let remaining = message_attachments::table
            .filter(message_attachments::message_id.eq(-76005_i64))
            .order(message_attachments::position.asc())
            .select(message_attachments::attachment_id)
            .load::<i64>(&mut conn)
            .unwrap();
        assert_eq!(remaining, [-76003, -76002]);
        assert_eq!(
            message_attachments::table
                .filter(message_attachments::message_id.eq(-76001_i64))
                .count()
                .get_result::<i64>(&mut conn)
                .unwrap(),
            0
        );
        assert_eq!(
            attachments::table
                .filter(attachments::id.eq_any([-76003_i64, -76002]))
                .filter(attachments::deleted_at.is_null())
                .count()
                .get_result::<i64>(&mut conn)
                .unwrap(),
            2
        );
        conn.batch_execute("ROLLBACK").unwrap();
    }

    #[tokio::test]
    async fn database_single_forward_reuses_flat_and_nested_bundles() {
        use crate::{
            dto::messages::ForwardMessagesBody,
            schema::forwarded_bundles,
            services::{
                forwarding::prepare_forward_message,
                messages::{load_chat_forwarded_bundle_id, load_target_forwarded_bundle_from_root},
            },
        };
        use diesel::connection::SimpleConnection;

        fn persist(conn: &mut PgConnection, id: i64, prepared: &PreparedMessageSend) {
            diesel::insert_into(messages::table)
                .values((
                    messages::id.eq(id),
                    messages::chat_id.eq(prepared.chat_id),
                    messages::sender_uid.eq(prepared.sender_uid),
                    messages::message.eq(&prepared.message),
                    messages::message_type.eq(&prepared.message_type),
                    messages::client_generated_id.eq(&prepared.client_generated_id),
                    messages::created_at.eq(Utc::now()),
                    messages::reply_root_id.eq(prepared.reply_root_id),
                    messages::forwarded_bundle_id.eq(prepared.forwarded_bundle_id),
                    messages::forwarded_from_message_id.eq(prepared.forwarded_from_message_id),
                ))
                .execute(conn)
                .unwrap();
        }

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = PgConnection::establish(&url).expect("connect to test database");
        conn.batch_execute(
            "BEGIN;
             INSERT INTO groups(id, name) VALUES (-76200, 'bundle-source'), (-76210, 'bundle-destination');
             INSERT INTO group_membership(chat_id, uid) VALUES (-76200, 76200), (-76210, 76200);
             INSERT INTO messages(id, chat_id, sender_uid, message_type, message, client_generated_id, created_at)
             VALUES (-76201, -76200, 76201, 'text', 'first', 'bundle-first', NOW()),
                    (-76202, -76200, 76201, 'text', 'second', 'bundle-second', NOW()),
                    (-76211, -76210, 76200, 'text', 'thread root', 'bundle-thread', NOW());",
        ).unwrap();
        let id_gen = test_id_gen();
        let media = crate::services::media::test_media_store("https://media.example");
        let avatars = AvatarService::new(None, crate::metrics::Metrics::new().avatars);
        let deps = SingleForwardDeps {
            media: &media,
            avatars: &avatars,
        };
        let mut flat_bundle_id = None;
        for (source_id, selection) in [
            (-76203, vec![-76201, -76202]),
            (-76204, vec![-76203, -76201]),
        ] {
            let merged = prepare_forward_message(
                &mut conn,
                id_gen,
                76200,
                -76200,
                GroupKind::Group,
                &ForwardMessagesBody {
                    allow_placeholders: false,
                    source_chat_id: -76200,
                    message_ids: selection,
                    client_generated_id: format!("bundle-merged-{source_id}"),
                    thread_id: None,
                },
            )
            .await
            .unwrap();
            persist(&mut conn, source_id, &merged);
            let bundle_id = merged.forwarded_bundle_id.unwrap();
            let count_before = forwarded_bundles::table
                .count()
                .get_result::<i64>(&mut conn)
                .unwrap();
            let body = ForwardMessageBody {
                allow_placeholders: false,
                source_chat_id: -76200,
                client_generated_id: format!("bundle-single-{source_id}"),
                thread_id: Some(-76211),
            };
            let PreparedSingleForward::New(prepared) = prepare_single_forward(
                &mut conn,
                deps,
                76200,
                -76210,
                GroupKind::Group,
                source_id,
                &body,
            )
            .await
            .unwrap() else {
                panic!("expected a new bundle copy")
            };
            assert_eq!(prepared.message_type, MessageType::Forwarded);
            assert_eq!(prepared.message, merged.message);
            assert_eq!(prepared.forwarded_bundle_id, Some(bundle_id));
            assert_eq!(prepared.forwarded_from_message_id, Some(source_id));
            assert_eq!(prepared.reply_root_id, Some(-76211));
            assert!(prepared.attachments.forward_references().is_empty());
            let copy_id = source_id - 10;
            persist(&mut conn, copy_id, &prepared);
            // Deleting the source wrapper leaves the destination's bundle and
            // its child details accessible through destination membership.
            diesel::update(messages::table.find(source_id))
                .set(messages::deleted_at.eq(Utc::now()))
                .execute(&mut conn)
                .unwrap();
            let root = load_chat_forwarded_bundle_id(&mut conn, -76210, copy_id, 76200).unwrap();
            assert_eq!(root, bundle_id);
            let bundle = load_target_forwarded_bundle_from_root(&mut conn, root, root).unwrap();
            assert_eq!(bundle.item_count, 2);
            assert_eq!(bundle.preview.as_array().unwrap().len(), 2);
            if let Some(child) = flat_bundle_id {
                assert_eq!(bundle.child_bundle_ids, vec![child]);
                assert_eq!(
                    load_target_forwarded_bundle_from_root(&mut conn, root, child)
                        .unwrap()
                        .id,
                    child
                );
            } else {
                assert!(bundle.child_bundle_ids.is_empty());
                flat_bundle_id = Some(root);
            }
            assert!(load_chat_forwarded_bundle_id(&mut conn, -76210, copy_id, 76201).is_err());
            // Re-forwarding a copy retains the root origin even after deletion,
            // and must not add a bundle or increase the nesting depth.
            let PreparedSingleForward::New(repeated) = prepare_single_forward(
                &mut conn,
                deps,
                76200,
                -76210,
                GroupKind::Group,
                copy_id,
                &ForwardMessageBody {
                    allow_placeholders: false,
                    source_chat_id: -76210,
                    client_generated_id: format!("bundle-repeat-{source_id}"),
                    thread_id: None,
                },
            )
            .await
            .unwrap() else {
                panic!("expected a repeated bundle copy")
            };
            assert_eq!(repeated.forwarded_bundle_id, Some(bundle_id));
            assert_eq!(repeated.forwarded_from_message_id, Some(source_id));
            assert_eq!(
                forwarded_bundles::table
                    .count()
                    .get_result::<i64>(&mut conn)
                    .unwrap(),
                count_before
            );
            // Restore the flat wrapper so the next iteration can select it.
            diesel::update(messages::table.find(source_id))
                .set(messages::deleted_at.eq(None::<chrono::DateTime<Utc>>))
                .execute(&mut conn)
                .unwrap();
        }
        conn.batch_execute("ROLLBACK").unwrap();
    }

    #[tokio::test]
    async fn database_forward_holds_source_lock_until_copy_transaction_ends() {
        use diesel::connection::SimpleConnection;
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        // Two connections need committed fixtures. Drop this after both
        // connections, so failed assertions release locks before cleanup.
        struct Fixture(String);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let mut conn = PgConnection::establish(&self.0).unwrap();
                conn.batch_execute(
                    "BEGIN;
                     DELETE FROM message_attachments WHERE message_id = -76101;
                     DELETE FROM attachments WHERE id IN (-76102, -76103);
                     DELETE FROM messages WHERE chat_id = -76100;
                     DELETE FROM group_membership WHERE chat_id = -76100;
                     DELETE FROM groups WHERE id = -76100;
                     COMMIT;",
                )
                .unwrap();
            }
        }
        let _fixture = Fixture(url.clone());
        let mut conn = PgConnection::establish(&url).unwrap();
        let mut editor = PgConnection::establish(&url).unwrap();
        conn.batch_execute(
            "BEGIN;
             INSERT INTO groups(id, name) VALUES (-76100, 'forward-lock-test');
             INSERT INTO group_membership(chat_id, uid) VALUES (-76100, 76100);
             INSERT INTO messages(id, chat_id, sender_uid, message_type, message,
                                  client_generated_id, created_at, has_attachments)
             VALUES (-76101, -76100, 76100, 'text', 'old caption', 'forward-lock-source', NOW(), true);
             INSERT INTO attachments(id, uploader_uid, kind, external_reference,
                                     size, created_at, file_name)
             VALUES (-76102, 76100, 'image/png', 'old.png', 1, NOW(), 'old.png'),
                    (-76103, 76100, 'image/png', 'new.png', 1, NOW(), 'new.png');
             INSERT INTO message_attachments(message_id, attachment_id, position) VALUES (-76101, -76102, 0);
             COMMIT;
             BEGIN;",
        ).unwrap();
        let media = crate::services::media::test_media_store("https://media.example");
        let avatars = AvatarService::new(None, crate::metrics::Metrics::new().avatars);
        let deps = SingleForwardDeps {
            media: &media,
            avatars: &avatars,
        };
        let body = ForwardMessageBody {
            allow_placeholders: false,
            source_chat_id: -76100,
            client_generated_id: "forward-lock-copy".into(),
            thread_id: None,
        };
        let PreparedSingleForward::New(prepared) = prepare_single_forward(
            &mut conn,
            deps,
            76100,
            -76100,
            GroupKind::Group,
            -76101,
            &body,
        )
        .await
        .unwrap() else {
            panic!("expected a new copy");
        };
        // A second forward can update its destination root while both hold the source.
        editor
            .batch_execute("BEGIN; SET LOCAL lock_timeout = '1s';")
            .unwrap();
        load_forward_sources(&mut editor, 76100, -76100, &[-76101]).unwrap();
        editor
            .batch_execute("UPDATE messages SET has_thread=true WHERE id=-76101; ROLLBACK;")
            .unwrap();
        // Match patch_message's lock-before-replacing-attachments protocol.
        let edit = "BEGIN;
                    SET LOCAL lock_timeout = '100ms';
                    SELECT id FROM messages WHERE id = -76101 FOR UPDATE;
                    UPDATE messages SET message = 'new caption' WHERE id = -76101;
                    DELETE FROM message_attachments WHERE message_id = -76101;
                    INSERT INTO message_attachments(message_id, attachment_id, position) VALUES (-76101, -76103, 0);
                    COMMIT;";
        let error = editor
            .batch_execute(edit)
            .expect_err("edit must wait for the source lock");
        assert!(error.to_string().contains("lock timeout"), "{error}");
        editor.batch_execute("ROLLBACK").unwrap();
        let copied_file = &prepared.attachments.forward_references()[0].file_name;
        assert_eq!(prepared.message.as_deref(), Some("old caption"));
        assert_eq!(copied_file, "old.png");
        conn.batch_execute("ROLLBACK").unwrap();

        // After the forwarding transaction ends, the edit succeeds and the
        // next copy sees the complete new version.
        editor.batch_execute(edit).unwrap();
        conn.batch_execute("BEGIN").unwrap();
        let PreparedSingleForward::New(prepared) = prepare_single_forward(
            &mut conn,
            deps,
            76100,
            -76100,
            GroupKind::Group,
            -76101,
            &body,
        )
        .await
        .unwrap() else {
            panic!("expected a new copy");
        };
        let copied_file = &prepared.attachments.forward_references()[0].file_name;
        assert_eq!(prepared.message.as_deref(), Some("new caption"));
        assert_eq!(copied_file, "new.png");
        conn.batch_execute("ROLLBACK").unwrap();

        conn.batch_execute(
            "INSERT INTO messages(id, chat_id, sender_uid, message_type, client_generated_id, created_at, reply_to_id)
             VALUES (-76099, -76100, 76100, 'text', 'forward-lock-reply', NOW(), -76101),
                    (-76098, -76100, 76100, 'text', 'forward-lock-other', NOW(), NULL);",
        ).unwrap();
        std::thread::scope(|scope| {
            let forward = editor.transaction::<_, AppError, _>(|editor| {
                editor.batch_execute("SET LOCAL statement_timeout = '5s';
                    SELECT id FROM messages WHERE id = -76101 FOR UPDATE;")?;
                let forward = scope.spawn(|| load_forward_sources(&mut conn, 76100, -76100, &[-76099, -76098]));
                // Resume the bulk recall only once the forward is waiting for its quote.
                editor.batch_execute("DO $$ BEGIN WHILE NOT EXISTS (
                    SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
                ) LOOP PERFORM pg_sleep(0.01); END LOOP; END $$;")?;
                crate::services::message_deletion::delete_selection(editor, -76100, 76100, false, &[-76101, -76099])?;
                Ok(forward)
            }).unwrap();
            let sources = forward.join().unwrap().unwrap();
            assert_eq!(
                sources.selected.iter().map(|m| m.id).collect::<Vec<_>>(),
                [-76098]
            );
            assert!(sources.external_replies.is_empty());
        });
    }
}
