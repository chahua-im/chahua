use serde::Deserialize;
use utoipa::ToSchema;

use crate::features::messages::dto::{
    BulkDeleteMessagesBody, CreateMessageBody, ForwardMessageBody, ForwardMessagesBody,
    ListMessagesQuery, UpdateMessageBody,
};

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesListParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(flatten)]
    pub query: ListMessagesQuery,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesSendParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    /// False when sending from a surface that is not reading the destination.
    pub mark_read: Option<bool>,
    #[serde(flatten)]
    pub body: CreateMessageBody,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesGetParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesEditParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
    #[serde(flatten)]
    pub body: UpdateMessageBody,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesDeleteParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesDeleteManyParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(flatten)]
    pub body: BulkDeleteMessagesBody,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesForwardParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(flatten)]
    pub body: ForwardMessagesBody,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesForwardOneParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
    #[serde(flatten)]
    pub body: ForwardMessageBody,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesListForwardedMessagesParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesListForwardedBundleMessagesParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub bundle_id: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesSendInThreadParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub thread_id: i64,
    /// False when sending from a surface that is not reading the destination.
    pub mark_read: Option<bool>,
    #[serde(flatten)]
    pub body: CreateMessageBody,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagesPreviewLinksParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    pub urls: Vec<String>,
}
