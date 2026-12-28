use serde::Deserialize;
use utoipa::ToSchema;

use crate::features::{
    identity::dto::users::{
        SearchUsersQuery, UpdateChatSettings, UpdateNotificationSettingsRequest,
        UpdateStickerPackOrderRequest,
    },
    notifications::dto::notification_preferences::{ClearExceptionsQuery, ExceptionsQuery},
};

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersGetParams {
    pub uid: i32,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub group_id: Option<i64>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersGetGroupMembershipParams {
    pub uid: i32,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub group_id: Option<i64>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersListCommonGroupsParams {
    pub uid: i32,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub after: Option<i64>,
    pub limit: Option<i64>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersGetMeParams {}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersUpdateStickerPackOrderParams {
    #[serde(flatten)]
    pub body: UpdateStickerPackOrderRequest,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersUpdateChatSettingsParams {
    #[serde(flatten)]
    pub body: UpdateChatSettings,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersSearchParams {
    #[serde(flatten)]
    pub query: SearchUsersQuery,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersGetNotificationSettingsParams {}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersUpdateNotificationSettingsParams {
    #[serde(flatten)]
    pub body: UpdateNotificationSettingsRequest,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersListNotificationExceptionsParams {
    #[serde(flatten)]
    pub query: ExceptionsQuery,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsersClearNotificationExceptionsParams {
    #[serde(flatten)]
    pub query: ClearExceptionsQuery,
}
