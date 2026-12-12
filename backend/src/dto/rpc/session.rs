use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::dto::ws::OnlineClientStatus;
use crate::services::auth_token::VerifiedSession;

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionOpenParams {
    pub protocol_version: u8,
    pub token: Option<String>,
    pub app_version: Option<String>,
    #[serde(default)]
    pub message_sync: Option<u8>,
    #[serde(default)]
    pub unread_sync: Option<u8>,
}

#[derive(Deserialize, ToSchema)]
pub struct SessionPingParams {
    pub state: Option<OnlineClientStatus>,
}

#[derive(Deserialize, ToSchema)]
pub struct SessionSetAppStateParams {
    pub state: Option<OnlineClientStatus>,
}

#[derive(Serialize, ToSchema)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum SessionOpenResult {
    Authenticated {
        #[serde(rename = "protocolVersion")]
        protocol_version: u8,
        #[schema(schema_with = authenticated_schema)]
        authenticated: bool,
        uid: i32,
        #[serde(rename = "clientId")]
        client_id: String,
        #[serde(rename = "messageSync", skip_serializing_if = "Option::is_none")]
        message_sync: Option<u8>,
        #[serde(rename = "unreadSync", skip_serializing_if = "Option::is_none")]
        unread_sync: Option<u8>,
    },
    Anonymous {
        #[serde(rename = "protocolVersion")]
        protocol_version: u8,
        #[schema(schema_with = anonymous_schema)]
        authenticated: bool,
    },
}

impl SessionOpenResult {
    pub fn authenticated(
        session: &VerifiedSession,
        message_sync: Option<u8>,
        unread_sync: Option<u8>,
    ) -> Self {
        Self::Authenticated {
            protocol_version: 1,
            authenticated: true,
            uid: session.uid,
            client_id: session.client_id.clone(),
            message_sync,
            unread_sync,
        }
    }

    pub fn anonymous() -> Self {
        Self::Anonymous {
            protocol_version: 1,
            authenticated: false,
        }
    }
}

fn authenticated_schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
    serde_json::from_value(serde_json::json!({"type": "boolean", "enum": [true]}))
        .expect("valid authenticated result schema")
}

fn anonymous_schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
    serde_json::from_value(serde_json::json!({"type": "boolean", "enum": [false]}))
        .expect("valid anonymous result schema")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::auth_token::TokenVersion;
    use serde_json::{json, Value};

    #[test]
    fn handshake_union_schema_matches_both_wire_shapes() {
        let session = VerifiedSession {
            uid: 7,
            client_id: "client-7".into(),
            generation: 0,
            version: TokenVersion::V2,
        };
        let authenticated =
            serde_json::to_value(SessionOpenResult::authenticated(&session, None, None)).unwrap();
        let anonymous = serde_json::to_value(SessionOpenResult::anonymous()).unwrap();
        assert_eq!(
            serde_json::to_value(SessionOpenResult::authenticated(&session, Some(1), Some(1)))
                .unwrap(),
            json!({"protocolVersion": 1, "authenticated": true, "uid": 7, "clientId": "client-7", "messageSync": 1, "unreadSync": 1})
        );
        assert_eq!(
            authenticated,
            json!({"protocolVersion": 1, "authenticated": true, "uid": 7, "clientId": "client-7"})
        );
        assert_eq!(
            anonymous,
            json!({"protocolVersion": 1, "authenticated": false})
        );
        let schema =
            serde_json::to_value(<SessionOpenResult as utoipa::PartialSchema>::schema()).unwrap();
        for (index, wire) in [authenticated, anonymous].into_iter().enumerate() {
            let variant = &schema["oneOf"][index];
            let declared = variant["properties"].as_object().unwrap();
            for key in wire.as_object().unwrap().keys() {
                assert!(declared.contains_key(key));
            }
            let required = variant["required"].as_array().unwrap();
            assert_eq!(required.len(), wire.as_object().unwrap().len());
            assert!(!required
                .iter()
                .any(|key| key == "messageSync" || key == "unreadSync"));
            assert_eq!(declared.contains_key("unreadSync"), index == 0);
            assert_eq!(
                declared["authenticated"]["enum"],
                Value::Array(vec![wire["authenticated"].clone()])
            );
        }
    }
}

#[derive(Serialize, ToSchema)]
pub struct EmptyResult {}
