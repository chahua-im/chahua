use super::{encode_event, encode_session_notification};
use crate::transport::rpc::dto::notifications::{
    SessionInvalidatedReason, SessionNotification, SessionUnavailableReason,
};
use crate::{features::presence::dto::PresenceUpdatePayload, services::events::ServerWsMessage};
use serde_json::json;

#[test]
fn encodes_legacy_events_with_their_flat_payload() {
    let encoded = encode_event(&ServerWsMessage::PresenceUpdate(PresenceUpdatePayload {
        active_connections: 3,
    }))
    .expect("encode event");

    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&encoded).expect("event JSON"),
        json!({
            "jsonrpc": "2.0",
            "method": "events.presenceUpdate",
            "params": {"activeConnections": 3},
        })
    );
}

#[test]
fn chat_settings_event_carries_both_absolute_preferences() {
    let settings = crate::features::identity::dto::users::ChatSettings {
        show_membership_messages: false,
        show_unread_message_count: true,
    };
    let event = ServerWsMessage::ChatSettingsChanged(settings);
    let params = json!({"showMembershipMessages": false, "showUnreadMessageCount": true});
    assert_eq!(
        serde_json::to_value(&event).unwrap(),
        json!({"type": "chatSettingsChanged", "payload": params})
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&encode_event(&event).unwrap()).unwrap(),
        json!({"jsonrpc": "2.0", "method": "events.chatSettingsChanged", "params": params})
    );
}

#[test]
fn encodes_safe_session_lifecycle_reasons() {
    let invalidated = encode_session_notification(&SessionNotification::Invalidated {
        reason: SessionInvalidatedReason::Revoked,
    })
    .expect("encode invalidated");
    let unavailable = encode_session_notification(&SessionNotification::Unavailable {
        reason: SessionUnavailableReason::AuthLookupUnavailable,
    })
    .expect("encode unavailable");

    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&invalidated).expect("invalidated JSON"),
        json!({"jsonrpc":"2.0","method":"session.invalidated","params":{"reason":"revoked"}})
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&unavailable).expect("unavailable JSON"),
        json!({"jsonrpc":"2.0","method":"session.unavailable","params":{"reason":"authLookupUnavailable"}})
    );
}
