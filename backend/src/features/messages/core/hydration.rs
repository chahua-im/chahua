//! Batch message hydration for conversations, sends, and forward source projections.

use std::collections::HashMap;

use chrono::Utc;
use diesel::prelude::*;

use super::{
    attachment_previews, build_mention_info, build_message_preview, build_sender,
    bundles::{
        collect_forwarded_preview_item_uids, forwarded_messages_preview_response,
        load_forwarded_bundle_previews,
    },
    extract_mention_uids,
    projection::{build_message_sticker_response, load_favorited_sticker_ids, load_sticker_rows},
    redact_deleted_message_response, reply_in_scope,
    snapshots::{load_thread_info, stored_forwarded_thread_reply_count},
    MessagePreviewInput, PreparedForwardOrigin,
};
use crate::{
    errors::AppError,
    features::{
        identity::{avatars::AvatarService, user::lookup_user_profiles},
        media::{attachments::dto::AttachmentResponse, link_previews, storage::MediaStore},
        messages::{
            dto::{
                ForwardedFromInfo, ForwardedMessagesPreviewSnapshot, MessageResponse,
                ReactionReactor, ReactionSummary,
            },
            message_previews,
            single_forwarding::ForwardOrigins,
            system_messages,
        },
    },
    models::{Attachment, Message, MessageType},
    schema::{attachments, message_attachments, message_reactions, messages as messages_schema},
};

fn load_reply_messages(conn: &mut PgConnection, reply_ids: &[i64]) -> QueryResult<Vec<Message>> {
    if reply_ids.is_empty() {
        return Ok(Vec::new());
    }

    messages_schema::table
        .filter(messages_schema::id.eq_any(reply_ids))
        .filter(messages_schema::is_published.eq(true))
        .select(Message::as_select())
        .load::<Message>(conn)
}

struct ReactionDetails {
    message_id: i64,
    emoji: String,
    count: i64,
    reacted_by_me: bool,
    reactor_uids: Vec<i32>,
}

#[derive(diesel::QueryableByName)]
struct SampledReactor {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pair_ordinal: i64,
    #[diesel(sql_type = diesel::sql_types::Integer)]
    user_uid: i32,
}

/// Count every reaction but fetch only the first five reactors for each message and emoji.
fn load_reaction_details(
    conn: &mut PgConnection,
    message_ids: &[i64],
    current_user_uid: i32,
) -> Vec<ReactionDetails> {
    if message_ids.is_empty() {
        return Vec::new();
    }

    let counts: Vec<(i64, String, i64)> = message_reactions::table
        .filter(message_reactions::message_id.eq_any(message_ids))
        .group_by((message_reactions::message_id, message_reactions::emoji))
        .select((
            message_reactions::message_id,
            message_reactions::emoji,
            diesel::dsl::count_star(),
        ))
        .order((
            message_reactions::message_id.asc(),
            diesel::dsl::count_star().desc(),
            diesel::dsl::min(message_reactions::created_at).asc(),
            message_reactions::emoji.asc(),
        ))
        .load(conn)
        .unwrap_or_default();

    if counts.is_empty() {
        return Vec::new();
    }

    let mut my_reactions: std::collections::HashSet<(i64, String)> = message_reactions::table
        .filter(message_reactions::message_id.eq_any(message_ids))
        .filter(message_reactions::user_uid.eq(current_user_uid))
        .select((message_reactions::message_id, message_reactions::emoji))
        .load::<(i64, String)>(conn)
        .unwrap_or_default()
        .into_iter()
        .collect();

    // LATERAL lets each pair use the ordered (message_id, emoji, created_at,
    // user_uid) index and stop after five rows rather than ranking all reactors.
    let pair_message_ids: Vec<i64> = counts.iter().map(|(id, _, _)| *id).collect();
    let pair_emojis: Vec<&str> = counts.iter().map(|(_, emoji, _)| emoji.as_str()).collect();
    let samples: Vec<SampledReactor> = diesel::sql_query(
        "SELECT pairs.ordinality AS pair_ordinal, sample.user_uid
         FROM unnest($1::bigint[], $2::text[]) WITH ORDINALITY AS pairs(message_id, emoji, ordinality)
         CROSS JOIN LATERAL (
             SELECT r.user_uid, r.created_at
             FROM message_reactions r
             WHERE r.message_id = pairs.message_id AND r.emoji = pairs.emoji
             ORDER BY r.created_at ASC, r.user_uid ASC
             LIMIT 5
         ) sample
         ORDER BY pairs.ordinality, sample.created_at ASC, sample.user_uid ASC",
    )
    .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(&pair_message_ids)
    .bind::<diesel::sql_types::Array<diesel::sql_types::Text>, _>(&pair_emojis)
    .load(conn)
    .unwrap_or_default();

    let mut details: Vec<ReactionDetails> = counts
        .into_iter()
        .map(|(message_id, emoji, count)| {
            let reacted_by_me = my_reactions.remove(&(message_id, emoji.clone()));
            ReactionDetails {
                message_id,
                emoji,
                count,
                reacted_by_me,
                reactor_uids: Vec::new(),
            }
        })
        .collect();
    for sample in samples {
        details[(sample.pair_ordinal - 1) as usize]
            .reactor_uids
            .push(sample.user_uid);
    }
    details
}

/// Attach reply_to_message to a list of messages by fetching referenced messages in one query.
pub async fn attach_metadata(
    conn: &mut PgConnection,
    messages_to_process: Vec<Message>,
    media: &MediaStore,
    avatars: &AvatarService,
    current_user_uid: i32,
) -> Result<Vec<MessageResponse>, AppError> {
    hydrate_messages(
        conn,
        messages_to_process,
        media,
        avatars,
        current_user_uid,
        None,
        HydrationMode::Conversation,
    )
    .await
}

pub enum HydrationMode {
    Conversation,
    Discovery,
    ForwardSources,
    Sent {
        message_id: i64,
        attachments: Vec<(Attachment, bool)>,
        origin: Option<PreparedForwardOrigin>,
    },
    ForwardOrigin,
}

/// Resolve shared references in batches, respecting the caller’s projection mode and the viewer’s access.
pub async fn hydrate_messages(
    conn: &mut PgConnection,
    messages_to_process: Vec<Message>,
    media: &MediaStore,
    avatars: &AvatarService,
    current_user_uid: i32,
    bundle_preview: Option<(i64, ForwardedMessagesPreviewSnapshot)>,
    mode: HydrationMode,
) -> Result<Vec<MessageResponse>, AppError> {
    let mut reply_target_contexts: std::collections::HashMap<
        i64,
        std::collections::HashSet<(i64, Option<i64>)>,
    > = std::collections::HashMap::new();
    let mut notice_roots = HashMap::new();
    for message in &messages_to_process {
        if message
            .system_kind
            .is_some_and(|kind| kind.is_thread_notice())
            && message.deleted_at.is_none()
        {
            if let Some(root) =
                system_messages::decode(&message.message_type, message.message.clone())
                    .1
                    .and_then(|links| links.message_id)
            {
                notice_roots.insert(message.id, root);
            }
        }
        if let Some(reply_to_id) = message
            .reply_to_id
            .or_else(|| notice_roots.get(&message.id).copied())
        {
            reply_target_contexts
                .entry(reply_to_id)
                .or_default()
                .insert((message.chat_id, message.reply_root_id));
        }
    }
    let mut reply_messages_map = HashMap::new();
    if matches!(mode, HydrationMode::ForwardSources) || !notice_roots.is_empty() {
        for row in &messages_to_process {
            if row.is_published && reply_target_contexts.contains_key(&row.id) {
                reply_messages_map.insert(row.id, row.clone());
            }
        }
    }
    let missing_ids: Vec<_> = reply_target_contexts
        .keys()
        .copied()
        .filter(|id| !reply_messages_map.contains_key(id))
        .collect();
    for row in load_reply_messages(conn, &missing_ids).unwrap_or_default() {
        reply_messages_map.insert(row.id, row);
    }
    reply_messages_map.retain(|reply_id, reply_msg| {
        if reply_msg
            .system_kind
            .is_some_and(|kind| kind.is_membership())
        {
            return false;
        }
        reply_target_contexts.get(reply_id).is_some_and(|contexts| {
            contexts.iter().any(|(chat_id, thread_id)| {
                reply_msg.chat_id == *chat_id
                    && reply_in_scope(reply_msg.id, reply_msg.reply_root_id, *thread_id)
            })
        })
    });
    let pin_targets = message_previews::load_pin_targets(
        conn,
        messages_to_process
            .iter()
            .chain(reply_messages_map.values()),
    )?;
    let discovery = matches!(mode, HydrationMode::Discovery);
    let origin_only = matches!(mode, HydrationMode::ForwardOrigin);
    let interactive = !matches!(
        mode,
        HydrationMode::ForwardSources | HydrationMode::ForwardOrigin
    );
    let (sent_attachments, sent_origin) = match mode {
        HydrationMode::Sent {
            message_id,
            attachments,
            origin,
        } => (Some((message_id, attachments)), origin),
        _ => (None, None),
    };
    let mut forward_origins = ForwardOrigins::default();
    if let Err(error) = forward_origins.load(
        conn,
        if sent_origin.is_some() {
            &[]
        } else {
            &messages_to_process
        },
        reply_messages_map.values(),
        interactive,
    ) {
        tracing::error!(?error, "failed to load single-forward origins");
    }
    let forwarded_bundle_ids: Vec<i64> = messages_to_process
        .iter()
        .filter(|message| {
            message.deleted_at.is_none() && matches!(&message.message_type, MessageType::Forwarded)
        })
        .filter_map(|message| message.forwarded_bundle_id)
        .filter(|id| bundle_preview.as_ref().is_none_or(|(known, _)| known != id))
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    // Forwarded-list metadata needs only immutable preview JSON, not bundle payloads.
    let mut forwarded_bundle_previews =
        load_forwarded_bundle_previews(conn, &forwarded_bundle_ids)?;

    forwarded_bundle_previews.extend(bundle_preview);

    // Collect reaction details and mentions before resolving profiles/avatars so
    // all referenced UIDs (senders, replies, forwards, reactors, mentions) are
    // fetched in a single batch.
    let reacted_message_ids: Vec<i64> = messages_to_process
        .iter()
        .filter(|m| interactive && m.has_reactions)
        .map(|m| m.id)
        .collect();
    let reaction_details = load_reaction_details(conn, &reacted_message_ids, current_user_uid);

    let mut per_message_mentions: Vec<Vec<i32>> = Vec::with_capacity(messages_to_process.len());
    let mut all_uids = std::collections::HashSet::new();
    for m in &messages_to_process {
        all_uids.insert(m.sender_uid);
        if m.deleted_at.is_none() {
            if let Some(ref text) = m.message {
                let uids = extract_mention_uids(text);
                all_uids.extend(uids.iter().copied());
                per_message_mentions.push(uids);
                continue;
            }
        }
        per_message_mentions.push(Vec::new());
    }
    for reply_msg in reply_messages_map.values() {
        all_uids.insert(reply_msg.sender_uid);
        if reply_msg.deleted_at.is_none() {
            if let Some(ref text) = reply_msg.message {
                all_uids.extend(extract_mention_uids(text));
            }
        }
    }
    for preview in forwarded_bundle_previews.values() {
        collect_forwarded_preview_item_uids(&preview.messages, &mut all_uids);
    }
    forward_origins.collect_uids(&mut all_uids);
    if let Some(PreparedForwardOrigin::Source { sender_uid, .. }) = &sent_origin {
        all_uids.insert(*sender_uid);
    }
    for detail in &reaction_details {
        all_uids.extend(detail.reactor_uids.iter().copied());
    }
    let target_uids: Vec<i32> = all_uids.into_iter().collect();
    let user_avatars = avatars.lookup(&target_uids);
    let user_profiles = lookup_user_profiles(conn, &target_uids).unwrap_or_default();
    let mut resolved_origin = sent_origin.map(|origin| match origin {
        PreparedForwardOrigin::Source {
            chat_id,
            message_id,
            sender_uid,
        } => ForwardedFromInfo {
            original_chat_id: chat_id,
            original_message_id: message_id,
            sender: build_sender(sender_uid, &user_avatars, &user_profiles),
            original_reply_to: None,
        },
        PreparedForwardOrigin::Resolved(info) => info,
    });

    let mut message_attachments_map: std::collections::HashMap<i64, Vec<(Attachment, bool)>> =
        std::collections::HashMap::new();
    if let Some((message_id, attachments)) = sent_attachments {
        if !attachments.is_empty() {
            message_attachments_map.insert(message_id, attachments);
        }
    }
    let attachment_message_ids: Vec<i64> = messages_to_process
        .iter()
        .filter(|_| !origin_only)
        .chain(reply_messages_map.values())
        .chain(forward_origins.replies())
        .filter(|m| {
            m.has_attachments
                && m.deleted_at.is_none()
                && !message_attachments_map.contains_key(&m.id)
        })
        .map(|m| m.id)
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    if !attachment_message_ids.is_empty() {
        let attachments: Vec<(i64, (Attachment, bool))> = match message_attachments::table
            .inner_join(attachments::table)
            .filter(message_attachments::message_id.eq_any(&attachment_message_ids))
            .order((
                message_attachments::message_id.asc(),
                message_attachments::position.asc(),
            ))
            .select((
                message_attachments::message_id,
                (Attachment::as_select(), message_attachments::spoilered),
            ))
            .load(conn)
        {
            Ok(attachments) => attachments,
            Err(err) => {
                tracing::error!(
                    error = ?err,
                    message_ids = ?attachment_message_ids,
                    "attach_metadata: failed to load attachments"
                );
                Vec::new()
            }
        };
        for (msg_id, att) in attachments {
            message_attachments_map.entry(msg_id).or_default().push(att);
        }
    }

    let sticker_ids: Vec<i64> = messages_to_process
        .iter()
        .filter(|m| m.deleted_at.is_none())
        .filter_map(|m| m.sticker_id)
        .chain(
            reply_messages_map
                .values()
                .filter_map(|reply_msg| reply_msg.sticker_id),
        )
        .chain(
            forward_origins
                .replies()
                .filter(|reply| reply.deleted_at.is_none())
                .filter_map(|reply| reply.sticker_id),
        )
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    let sticker_rows = load_sticker_rows(conn, &sticker_ids).unwrap_or_default();
    let favorited_sticker_ids = if interactive {
        load_favorited_sticker_ids(conn, current_user_uid, &sticker_ids).unwrap_or_default()
    } else {
        Default::default()
    };

    let threads = load_thread_info(conn, &messages_to_process, discovery)?;

    // --- Reactions ---
    let mut reaction_summaries_map: std::collections::HashMap<i64, Vec<ReactionSummary>> =
        std::collections::HashMap::new();
    for detail in reaction_details {
        let reactors = if detail.reactor_uids.is_empty() {
            None
        } else {
            Some(
                detail
                    .reactor_uids
                    .into_iter()
                    .map(|uid| ReactionReactor {
                        uid,
                        name: user_profiles
                            .get(&uid)
                            .and_then(|profile| profile.username.clone()),
                        avatar_url: user_avatars.get(&uid).cloned().flatten(),
                        sort_index: None,
                    })
                    .collect(),
            )
        };
        reaction_summaries_map
            .entry(detail.message_id)
            .or_default()
            .push(ReactionSummary {
                emoji: detail.emoji,
                count: detail.count,
                reacted_by_me: Some(detail.reacted_by_me),
                reactors,
            });
    }

    let sticker_previews = sticker_rows
        .iter()
        .map(|(&id, (sticker, _))| {
            (
                id,
                crate::features::messages::dto::MessagePreviewSticker {
                    emoji: sticker.emoji.clone(),
                    name: sticker.name.clone(),
                },
            )
        })
        .collect();
    let mut responses = Vec::with_capacity(messages_to_process.len());
    for (idx, m) in messages_to_process.into_iter().enumerate() {
        let notice_root = notice_roots.get(&m.id).copied();
        let preview = m
            .reply_to_id.or(notice_root)
            .and_then(|reply_id| reply_messages_map.get(&reply_id))
            .filter(|reply_msg| {
                reply_msg.chat_id == m.chat_id
                    && (notice_root.is_none() || (reply_msg.has_thread && reply_msg.message_type.can_start_thread()))
                    && reply_in_scope(reply_msg.id, reply_msg.reply_root_id, m.reply_root_id)
            })
            .map(|reply_msg| {
                if reply_msg.deleted_at.is_none()
                    && reply_msg.has_attachments
                    && message_attachments_map
                        .get(&reply_msg.id)
                        .is_none_or(|attachments| attachments.is_empty())
                {
                    tracing::warn!(
                        reply_id = reply_msg.id,
                        parent_message_id = m.id,
                        chat_id = m.chat_id,
                        "attach_metadata: reply message has_attachments=true but no attachments were hydrated"
                    );
                }

                let mut preview = build_message_preview(
                    MessagePreviewInput {
                        metadata: reply_msg.metadata.as_ref().and_then(link_previews::preview_metadata),
                        system_kind: reply_msg.system_kind,
                        forwarded_from_name: forward_origins.name_for(reply_msg, &user_profiles),
                        id: reply_msg.id,
                        client_generated_id: reply_msg.client_generated_id.clone(),
                        created_at: reply_msg.created_at,
                        sender: build_sender(reply_msg.sender_uid, &user_avatars, &user_profiles),
                        message: reply_msg.message.clone(),
                        message_type: reply_msg.message_type.clone(),
                        sticker_id: reply_msg.sticker_id,
                        attachments: attachment_previews(&message_attachments_map, reply_msg.id),
                        deleted_at: reply_msg.deleted_at,
                        mention_source: reply_msg.message.clone(),
                        mention_uids: None,
                    },
                    &sticker_previews,
                    &user_avatars,
                    &user_profiles,
                );
                preview.pin_target_preview = pin_targets.get(&reply_msg.id).cloned().map(Box::new);
                Box::new(preview)
            });

        let (thread_target_preview, reply_to_message) = if notice_root.is_some() {
            (preview, None)
        } else {
            (None, preview)
        };
        let mut attachments = Vec::new();
        if m.deleted_at.is_none() {
            if let Some(atts) = message_attachments_map.get(&m.id) {
                for (att, spoilered) in atts {
                    attachments.push(AttachmentResponse {
                        id: att.id,
                        spoilered: *spoilered,
                        url: media.public_url(&att.external_reference),
                        state: att.deleted_at.is_some().into(),
                        kind: att.kind.clone(),
                        size: att.size,
                        file_name: att.file_name.clone(),
                        width: att.width,
                        height: att.height,
                    });
                }
            }
        }

        let is_deleted = m.deleted_at.is_some();
        let forwarded_bundle_id =
            if !is_deleted && matches!(&m.message_type, MessageType::Forwarded) {
                m.forwarded_bundle_id
            } else {
                None
            };
        let forwarded_preview = forwarded_bundle_id
            .and_then(|bundle_id| forwarded_bundle_previews.get(&bundle_id))
            .map(|preview| {
                forwarded_messages_preview_response(
                    preview.total,
                    preview.contains_forwarded_messages,
                    &preview.messages,
                    &user_avatars,
                    &user_profiles,
                )
            });
        let forwarded_from = resolved_origin.take().or_else(|| {
            forward_origins.info_for(
                &m,
                &user_avatars,
                &user_profiles,
                &sticker_previews,
                &message_attachments_map,
            )
        });
        let can_jump_to_original_reply = forwarded_from
            .as_ref()
            .is_some_and(|origin| {
                interactive && forward_origins.can_jump_to_original_reply(&m, origin)
            })
            .then_some(true);
        let metadata =
            m.metadata.as_ref().and_then(|value| {
                match link_previews::project_metadata(value, media, Utc::now()) {
                    Ok(metadata) => Some(metadata),
                    Err(_) => {
                        tracing::warn!(message_id = m.id, "Invalid stored message metadata");
                        None
                    }
                }
            });
        let forwarded_thread_reply_count = stored_forwarded_thread_reply_count(&m);
        let audio_pending = !is_deleted && m.audio_pending();
        let (message, system_links) = system_messages::decode(&m.message_type, m.message);
        let mut response = MessageResponse {
            pin_target_preview: pin_targets.get(&m.id).cloned().map(Box::new),
            system_kind: m.system_kind,
            system_links,
            forwarded_from,
            can_jump_to_original_reply,
            id: m.id,
            message: if is_deleted { None } else { message },
            metadata,
            audio_pending,
            message_type: m.message_type,
            sticker: m.sticker_id.filter(|_| !is_deleted).and_then(|id| {
                sticker_rows.get(&id).map(|(sticker, row)| {
                    build_message_sticker_response(
                        media,
                        sticker,
                        row,
                        favorited_sticker_ids.contains(&id),
                    )
                })
            }),
            reply_root_id: m.reply_root_id,
            client_generated_id: m.client_generated_id,
            sender: build_sender(m.sender_uid, &user_avatars, &user_profiles),
            chat_id: m.chat_id,
            created_at: m.created_at,
            is_edited: m.updated_at.is_some(),
            is_deleted,
            has_attachments: !is_deleted && m.has_attachments,
            thread_info: threads.get(&m.id).cloned(),
            forwarded_thread_reply_count,
            thread_target_preview,
            reply_to_message,
            attachments,
            reactions: reaction_summaries_map.remove(&m.id).unwrap_or_default(),
            mentions: {
                per_message_mentions[idx]
                    .iter()
                    .map(|&uid| build_mention_info(uid, &user_avatars, &user_profiles))
                    .collect()
            },
            forwarded_bundle_id,
            forwarded_preview,
        };
        redact_deleted_message_response(&mut response);
        responses.push(response);
    }
    Ok(responses)
}

#[cfg(test)]
mod tests;
