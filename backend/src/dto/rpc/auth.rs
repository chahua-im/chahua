use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Deserialize, ToSchema)]
pub struct AuthRefreshParams {}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthCreateDevSessionParams {
    pub uid: i32,
    pub client_id: Option<String>,
    pub message_sync: Option<u8>,
    pub unread_sync: Option<u8>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthCreateDevSessionResult {
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_sync: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread_sync: Option<u8>,
}
