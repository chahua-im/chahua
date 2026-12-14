use diesel::prelude::*;
use diesel::PgConnection;
use unicode_segmentation::UnicodeSegmentation;

use crate::errors::AppError;
use crate::features::authorization::ChatMember;
use crate::features::identity::avatars::AvatarService;
use crate::features::messages::core::load_usernames_by_uids;
use crate::schema::{group_membership, message_reactions};
use crate::services::ws_registry::ConnectionRegistry;
use crate::{
    features::messages::dto::{ReactionReactor, ReactionSummary, ReactionUpdatePayload},
    services::events::ServerWsMessage,
};

pub(super) fn validate_emoji(input: &str) -> Result<String, AppError> {
    if input.is_empty() {
        return Err(AppError::BadRequest("Invalid emoji"));
    }

    let graphemes: Vec<&str> = input.graphemes(true).collect();

    if graphemes.len() != 1 {
        return Err(AppError::BadRequest("Invalid emoji"));
    }

    if !graphemes.iter().all(|g| emojis::get(g).is_some()) {
        return Err(AppError::BadRequest("Invalid emoji"));
    }

    Ok(input.to_string())
}

pub(super) fn broadcast_reaction_update(
    conn: &mut PgConnection,
    avatars: &AvatarService,
    registry: &ConnectionRegistry,
    member: &ChatMember<'_>,
    message_id: i64,
    actor: Option<i32>,
) -> (Vec<i32>, Option<String>) {
    let chat_id = member.chat_id();
    let counts: Vec<(String, i64)> = message_reactions::table
        .filter(message_reactions::message_id.eq(message_id))
        .group_by(message_reactions::emoji)
        .select((message_reactions::emoji, diesel::dsl::count_star()))
        .order((
            diesel::dsl::count_star().desc(),
            diesel::dsl::min(message_reactions::created_at).asc(),
            message_reactions::emoji.asc(),
        ))
        .load(conn)
        .unwrap_or_default();

    // Load reactor UIDs (capped at 5 per emoji)
    let raw_reactors: Vec<(String, i32)> = message_reactions::table
        .filter(message_reactions::message_id.eq(message_id))
        .select((message_reactions::emoji, message_reactions::user_uid))
        .load(conn)
        .unwrap_or_default();

    let mut reactor_uids_map: std::collections::HashMap<String, Vec<i32>> =
        std::collections::HashMap::new();
    for (emoji, uid) in &raw_reactors {
        let entry = reactor_uids_map.entry(emoji.clone()).or_default();
        if entry.len() < 5 {
            entry.push(*uid);
        }
    }

    let all_uids: Vec<i32> = reactor_uids_map
        .values()
        .flatten()
        .copied()
        .chain(actor)
        .collect::<std::collections::HashSet<i32>>()
        .into_iter()
        .collect();
    let mut names = load_usernames_by_uids(conn, &all_uids);
    let avatars = avatars.lookup(&all_uids);

    let reactions: Vec<ReactionSummary> = counts
        .into_iter()
        .map(|(emoji, count)| {
            let reactors = reactor_uids_map.get(&emoji).map(|uids| {
                uids.iter()
                    .map(|&uid| ReactionReactor {
                        uid,
                        name: names.get(&uid).cloned().flatten(),
                        avatar_url: avatars.get(&uid).cloned().flatten(),
                        sort_index: None,
                    })
                    .collect()
            });
            ReactionSummary {
                emoji,
                count,
                reacted_by_me: None,
                reactors,
            }
        })
        .collect();

    let member_uids: Vec<i32> = group_membership::table
        .filter(group_membership::chat_id.eq(chat_id))
        .select(group_membership::uid)
        .load(conn)
        .unwrap_or_default();

    let ws_msg = std::sync::Arc::new(ServerWsMessage::ReactionUpdated(ReactionUpdatePayload {
        message_id,
        chat_id,
        reactions,
    }));
    registry.broadcast_to_uids(&member_uids, ws_msg);
    (
        member_uids,
        actor.and_then(|uid| names.remove(&uid).flatten()),
    )
}
#[cfg(test)]
mod tests;
