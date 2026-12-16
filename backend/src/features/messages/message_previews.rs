use std::collections::{HashMap, HashSet};

use diesel::prelude::*;

use crate::{
    features::messages::dto::{MessagePreview, MessagePreviewAttachment, MessagePreviewSticker},
    features::{
        identity::{avatars::AvatarService, user::lookup_user_profiles},
        messages::{
            core::{
                build_message_preview, build_sender, extract_mention_uids, MessagePreviewInput,
            },
            single_forwarding::ForwardOrigins,
        },
    },
    models::{Message, SystemMessageKind},
    schema::{attachments, message_attachments, messages, stickers},
};

pub(super) fn load_attachment_previews(
    conn: &mut PgConnection,
    message_ids: &[i64],
) -> HashMap<i64, Vec<MessagePreviewAttachment>> {
    if message_ids.is_empty() {
        return HashMap::new();
    }
    let rows = message_attachments::table
        .inner_join(attachments::table.on(attachments::id.eq(message_attachments::attachment_id)))
        .filter(message_attachments::message_id.eq_any(message_ids))
        .order((
            message_attachments::message_id.asc(),
            message_attachments::position.asc(),
        ))
        .select((
            message_attachments::message_id,
            attachments::kind,
            attachments::file_name,
        ))
        .load(conn)
        .unwrap_or_else(|error| {
            tracing::error!(?error, "failed to load message preview attachments");
            Vec::new()
        });
    attachment_preview_map(rows)
}

fn attachment_preview_map(
    rows: Vec<(i64, String, String)>,
) -> HashMap<i64, Vec<MessagePreviewAttachment>> {
    let mut previews: HashMap<i64, Vec<MessagePreviewAttachment>> = HashMap::new();
    for (message_id, kind, file_name) in rows {
        previews
            .entry(message_id)
            .or_default()
            .push(MessagePreviewAttachment {
                kind,
                file_name: Some(file_name),
            });
    }
    previews
}

pub(super) fn load_sticker_previews(
    conn: &mut PgConnection,
    ids: impl IntoIterator<Item = i64>,
) -> HashMap<i64, MessagePreviewSticker> {
    let ids: Vec<_> = ids.into_iter().collect();
    if ids.is_empty() {
        return HashMap::new();
    }
    stickers::table
        .filter(stickers::id.eq_any(ids))
        .select((stickers::id, stickers::emoji, stickers::name))
        .load::<(i64, Option<String>, Option<String>)>(conn)
        .unwrap_or_default()
        .into_iter()
        .map(|(id, emoji, name)| (id, MessagePreviewSticker { emoji, name }))
        .collect()
}

/// Batch the display fields shared by chat-list summaries and captured external quotes.
pub fn load_message_previews(
    conn: &mut PgConnection,
    messages: Vec<Message>,
    avatars: Option<&AvatarService>,
    key: impl Fn(&Message) -> i64,
) -> HashMap<i64, MessagePreview> {
    if messages.is_empty() {
        return HashMap::new();
    }
    let mut origins = ForwardOrigins::default();
    if let Err(error) = origins.load_attribution(conn, messages.iter()) {
        tracing::error!(?error, "failed to load message preview attribution");
    }
    let mut uids = HashSet::new();
    let mut mention_uids = Vec::with_capacity(messages.len());
    let mut message_ids = Vec::with_capacity(messages.len());
    let mut sticker_ids = HashSet::new();
    for message in &messages {
        uids.insert(message.sender_uid);
        let mentions = if message.deleted_at.is_none() {
            if message.has_attachments {
                message_ids.push(message.id);
            }
            sticker_ids.extend(message.sticker_id);
            message
                .message
                .as_deref()
                .map(extract_mention_uids)
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        uids.extend(&mentions);
        mention_uids.push(mentions);
    }
    let user_avatars = avatars
        .map(|service| service.lookup(&uids.iter().copied().collect::<Vec<_>>()))
        .unwrap_or_default();
    // Attribution displays only the origin's name, not its avatar or reply context.
    origins.collect_uids(&mut uids);
    let profiles =
        lookup_user_profiles(conn, &uids.into_iter().collect::<Vec<_>>()).unwrap_or_default();
    let sticker_previews = load_sticker_previews(conn, sticker_ids);
    let mut attachment_previews = load_attachment_previews(conn, &message_ids);
    messages
        .into_iter()
        .zip(mention_uids)
        .map(|(message, mentions)| {
            let forwarded_from_name = origins.name_for(&message, &profiles);
            (
                key(&message),
                build_message_preview(
                    MessagePreviewInput {
                        metadata: message
                            .metadata
                            .as_ref()
                            .and_then(crate::features::media::link_previews::preview_metadata),
                        system_kind: message.system_kind,
                        forwarded_from_name,
                        id: message.id,
                        client_generated_id: message.client_generated_id,
                        created_at: message.created_at,
                        sender: build_sender(message.sender_uid, &user_avatars, &profiles),
                        message: message.message,
                        message_type: message.message_type,
                        sticker_id: message.sticker_id,
                        attachments: attachment_previews.remove(&message.id).unwrap_or_default(),
                        deleted_at: message.deleted_at,
                        mention_source: None,
                        mention_uids: Some(mentions),
                    },
                    &sticker_previews,
                    &user_avatars,
                    &profiles,
                ),
            )
        })
        .collect()
}

/// Callers supply visible notices. A target must belong to the same chat and, for
/// thread notices, the same thread. Load its display fields only once per batch.
pub fn load_pin_targets<'a>(
    conn: &mut PgConnection,
    notices: impl IntoIterator<Item = &'a Message>,
) -> QueryResult<HashMap<i64, MessagePreview>> {
    use SystemMessageKind::{
        MessagePinned, MessageUnpinned, ThreadMessagePinned, ThreadMessageUnpinned,
    };

    let mut references = HashMap::<i64, Vec<&Message>>::new();
    for notice in notices {
        if notice.deleted_at.is_some()
            || !matches!(
                notice.system_kind,
                Some(MessagePinned | MessageUnpinned | ThreadMessagePinned | ThreadMessageUnpinned)
            )
        {
            continue;
        }
        let (_, links) =
            super::system_messages::decode(&notice.message_type, notice.message.clone());
        if let Some(id) = links.and_then(|link| link.message_id) {
            references.entry(id).or_default().push(notice);
        }
    }
    if references.is_empty() {
        return Ok(HashMap::new());
    }
    let mut targets = messages::table
        .filter(messages::id.eq_any(references.keys().copied().collect::<Vec<_>>()))
        .filter(messages::is_published.eq(true))
        .filter(messages::deleted_at.is_null())
        .select(Message::as_select())
        .load(conn)?;
    targets.retain(|target| {
        if target
            .system_kind
            .is_some_and(SystemMessageKind::is_membership)
        {
            return false;
        }
        let notices = references.get_mut(&target.id).expect("queried target");
        notices.retain(|notice| {
            notice.chat_id == target.chat_id
                && notice.reply_root_id.is_none_or(|root| {
                    super::core::reply_in_scope(target.id, target.reply_root_id, Some(root))
                })
        });
        !notices.is_empty()
    });
    let mut result = HashMap::new();
    for (id, preview) in load_message_previews(conn, targets, None, |target| target.id) {
        for notice in &references[&id] {
            result.insert(notice.id, preview.clone());
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests;
