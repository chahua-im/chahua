use std::collections::{HashMap, HashSet};

use diesel::prelude::*;

use crate::{
    dto::messages::{MessagePreview, MessagePreviewAttachment},
    models::{Message, SystemMessageKind},
    schema::{attachments, message_attachments, messages, stickers},
    services::{
        avatars::AvatarService,
        messages::{
            build_message_preview, build_sender, extract_mention_uids, MessagePreviewInput,
        },
        single_forwarding::ForwardOrigins,
        user::lookup_user_profiles,
    },
};

/// Batch the display fields shared by chat-list summaries and captured external quotes.
pub(crate) fn load_message_previews(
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
    let sticker_emojis = if sticker_ids.is_empty() {
        HashMap::new()
    } else {
        stickers::table
            .filter(stickers::id.eq_any(&sticker_ids))
            .select((stickers::id, stickers::emoji))
            .load::<(i64, String)>(conn)
            .unwrap_or_default()
            .into_iter()
            .collect()
    };
    let mut attachment_previews: HashMap<i64, Vec<MessagePreviewAttachment>> = HashMap::new();
    if !message_ids.is_empty() {
        let rows = message_attachments::table
            .inner_join(
                attachments::table.on(attachments::id.eq(message_attachments::attachment_id)),
            )
            .filter(message_attachments::message_id.eq_any(&message_ids))
            .order((
                message_attachments::message_id.asc(),
                message_attachments::position.asc(),
            ))
            .select((message_attachments::message_id, attachments::kind))
            .load::<(i64, String)>(conn)
            .unwrap_or_else(|error| {
                tracing::error!(?error, "failed to load message preview attachments");
                Vec::new()
            });
        for (message_id, kind) in rows {
            attachment_previews
                .entry(message_id)
                .or_default()
                .push(MessagePreviewAttachment { kind });
        }
    }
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
                            .and_then(super::link_previews::preview_metadata),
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
                    &sticker_emojis,
                    &user_avatars,
                    &profiles,
                ),
            )
        })
        .collect()
}

/// Callers supply visible notices. A target must belong to the same chat and, for
/// thread notices, the same thread. Load its display fields only once per batch.
pub(super) fn load_pin_targets<'a>(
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
                    super::messages::reply_in_scope(target.id, target.reply_root_id, Some(root))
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
mod tests {
    use super::*;
    use crate::services::system_messages::with_message;
    use diesel::connection::SimpleConnection;

    #[test]
    fn pin_targets_are_current_visible_and_one_level_deep() {
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
            conn.batch_execute(
                r#"CREATE TEMP TABLE messages (LIKE public.messages INCLUDING ALL);
                INSERT INTO messages(id, chat_id, reply_root_id, sender_uid, message_type, system_kind,
                                     message, client_generated_id, created_at, is_published) VALUES
                    (1, 10, NULL, 1, 'text', NULL, 'root', 'root', now(), true),
                    (2, 10, 1, 1, 'text', NULL, 'reply', 'reply', now(), true),
                    (3, 10, NULL, 1, 'system', 'member_joined', 'joined', 'member', now(), true),
                    (4, 10, NULL, 1, 'text', NULL, 'pending', 'pending', now(), false),
                    (5, 10, NULL, 1, 'system', 'message_pinned',
                     '{"text":"pinned","links":{"messageId":"2"}}', 'pin', now(), true);"#,
            )?;
            let template = messages::table.find(5).select(Message::as_select()).first::<Message>(conn)?;
            let notice = |id, chat_id, root: Option<i64>, target| Message {
                id,
                chat_id,
                reply_root_id: root,
                system_kind: Some(if root.is_some() {
                    SystemMessageKind::ThreadMessagePinned
                } else {
                    SystemMessageKind::MessageUnpinned
                }),
                message: Some(with_message("pin", target)),
                ..template.clone()
            };
            let notices = [
                notice(10, 10, None, 2),
                notice(11, 10, Some(1), 2),
                notice(12, 10, Some(1), 1),
                notice(13, 20, None, 2),
                notice(14, 10, Some(99), 2),
                notice(15, 10, None, 3),
                notice(16, 10, None, 4),
                notice(17, 10, None, 999),
                notice(18, 10, None, 5),
                Message { message: Some("legacy".into()), ..notice(19, 10, None, 2) },
            ];
            let previews = load_pin_targets(conn, &notices)?;
            assert_eq!(previews.len(), 4);
            assert_eq!(previews[&10].message.as_deref(), Some("reply"));
            assert_eq!(previews[&11].id, 2);
            assert_eq!(previews[&12].id, 1);
            assert_eq!(previews[&18].id, 5);
            assert!(previews[&18].pin_target_preview.is_none());
            diesel::update(messages::table.find(2)).set(messages::message.eq("edited")).execute(conn)?;
            assert_eq!(load_pin_targets(conn, &notices)?[&11].message.as_deref(), Some("edited"));
            diesel::update(messages::table.find(2)).set(messages::deleted_at.eq(diesel::dsl::now)).execute(conn)?;
            let previews = load_pin_targets(conn, &notices)?;
            assert!(!previews.contains_key(&10));
            assert!(!previews.contains_key(&11));
            Ok(())
        });
    }
}
