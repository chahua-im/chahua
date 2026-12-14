use std::collections::HashMap;

use serde::Deserialize;
use utoipa::ToSchema;

use crate::models::ForwardPlaceholder;

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardTarget {
    pub client_generated_id: String,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(default, with = "crate::serde_i64_string::opt")]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub thread_id: Option<i64>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesSendForwardParams {
    #[serde(flatten)]
    pub target: ForwardTarget,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub source_chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::vec::deserialize")]
    #[schema(schema_with = forward_message_ids_schema)]
    pub message_ids: Vec<i64>,
    /// Approved replacements keyed by the decimal source message ID.
    #[serde(default)]
    #[schema(value_type = HashMap<String, ForwardPlaceholder>)]
    pub confirmed_placeholders: HashMap<i64, ForwardPlaceholder>,
}

fn forward_message_ids_schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
    serde_json::from_value(serde_json::json!({"type":"array", "items":{"type":"string", "x-snowflake-id":true}, "minItems":1, "maxItems":100})).expect("forward message IDs schema")
}

#[derive(Debug, serde::Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SendForwardResponse {
    /// Absent on replay. The committed ID remains available even after recall.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<super::MessageResponse>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
}
