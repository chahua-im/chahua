use serde::Deserialize;
use serde::Serialize;
use utoipa::ToSchema;

#[derive(Deserialize, ToSchema)]
pub struct DevSessionRequest {
    pub uid: i32,
}

#[derive(Serialize, ToSchema)]
pub struct AuthTokenResponse {
    /// Newly issued v2 session JWT.
    pub token: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreview {
    pub uid: i32,
    pub username: String,
}
