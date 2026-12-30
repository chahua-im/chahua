//! Persist link destinations alongside system text without changing legacy client text.
use serde::{Deserialize, Serialize};

use crate::{
    features::messages::dto::SystemMessageLinks,
    models::{GroupKind, MessageType, SpeakingMode, SystemMessageKind},
};

/// Keep this literal identical to the partial-index predicate.
pub const NON_MEMBERSHIP_PREDICATE: &str = "(system_kind IS NULL OR system_kind NOT IN ('member_joined', 'member_left', 'member_added', 'member_removed'))";

/// Shared by chat policy projection and realtime recipient selection.
pub fn membership_allowed() -> diesel::expression::SqlLiteral<diesel::sql_types::Bool> {
    diesel::dsl::sql("(groups.kind = 'dm' OR groups.membership_message_visibility = 'members' OR (groups.membership_message_visibility = 'admins' AND group_membership.role = 'admin'))")
}

pub fn hides_membership_messages(
    show_membership_messages: bool,
    kind: GroupKind,
    thread_id: Option<i64>,
) -> bool {
    !show_membership_messages && kind == GroupKind::Group && thread_id.is_none()
}

#[derive(Serialize, Deserialize)]
struct StoredSystemMessage {
    text: String,
    links: SystemMessageLinks,
}

pub fn with_user(text: String, uid: i32) -> String {
    serde_json::json!({ "text": text, "links": { "uid": uid } }).to_string()
}

pub fn speaking_change(
    mode: SpeakingMode,
    target: Option<(i32, String)>,
) -> (SystemMessageKind, String) {
    let label = match mode {
        SpeakingMode::Unrestricted => "Unrestricted",
        SpeakingMode::ThreadsOnly => "Threads only",
        SpeakingMode::RepliesOnly => "Existing thread replies only",
        SpeakingMode::ReadOnly => "Read only",
    };
    let mut links = SystemMessageLinks {
        speaking_mode: Some(mode),
        ..Default::default()
    };
    let (kind, text) = match target {
        Some((uid, name)) => {
            let text = format!("set {name}'s individual posting permissions to “{label}”");
            links.uid = Some(uid);
            links.target_name = Some(name);
            (SystemMessageKind::MemberSpeakingModeChanged, text)
        }
        None => (
            SystemMessageKind::GroupSpeakingModeChanged,
            format!("set group posting permissions to “{label}”"),
        ),
    };
    (
        kind,
        serde_json::json!({ "text": text, "links": links }).to_string(),
    )
}

pub fn with_message(text: &str, message_id: i64) -> String {
    serde_json::json!({ "text": text, "links": { "messageId": message_id.to_string() } })
        .to_string()
}

pub fn with_thread(text: &str, root: i64, days: i64) -> String {
    serde_json::json!({
        "text": text,
        "links": { "messageId": root.to_string(), "threadIntervalDays": days }
    })
    .to_string()
}

/// Legacy system strings and ordinary user text pass through unchanged.
pub fn decode(
    message_type: &MessageType,
    message: Option<String>,
) -> (Option<String>, Option<SystemMessageLinks>) {
    if *message_type == MessageType::System {
        if let Some(stored) = message
            .as_deref()
            .and_then(|text| serde_json::from_str::<StoredSystemMessage>(text).ok())
        {
            return (Some(stored.text), Some(stored.links));
        }
    }
    (message, None)
}

/// Notify members to reload the current policy; event delivery order carries no state.
pub fn broadcast_policy(
    conn: &mut diesel::PgConnection,
    registry: &crate::services::ws_registry::ConnectionRegistry,
    chat_id: i64,
) -> diesel::QueryResult<()> {
    use crate::schema::group_membership;
    use diesel::prelude::*;
    let uids = group_membership::table
        .filter(group_membership::chat_id.eq(chat_id))
        .select(group_membership::uid)
        .load::<i32>(conn)?;
    publish_policy(registry, chat_id, &uids);
    Ok(())
}

pub fn publish_policy(
    registry: &crate::services::ws_registry::ConnectionRegistry,
    chat_id: i64,
    uids: &[i32],
) {
    use crate::{
        features::chats::dto::groups::MembershipMessagePolicyChanged,
        services::events::ServerWsMessage,
    };
    registry.broadcast_to_uids(
        uids,
        std::sync::Arc::new(ServerWsMessage::MembershipMessagePolicyChanged(
            MembershipMessagePolicyChanged { chat_id },
        )),
    );
}

#[cfg(test)]
mod tests;
