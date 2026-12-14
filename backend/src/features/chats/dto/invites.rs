use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    features::{chats::dto::groups::GroupInfoResponse, messages::dto::MessageResponse},
    models::{InviteJoinRequestStatus, InviteType},
};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum InviteRequirement {
    /// Exactly two or three distinct, non-composite conditions must all hold.
    AllOf {
        #[schema(no_recursion, min_items = 2, max_items = 3)]
        rules: Vec<InviteRequirement>,
    },
    /// At least one of two or three distinct, non-composite conditions must hold.
    AnyOf {
        #[schema(no_recursion, min_items = 2, max_items = 3)]
        rules: Vec<InviteRequirement>,
    },
    ChatMembership {
        #[serde(rename = "chatId", with = "crate::serde_i64_string")]
        #[schema(schema_with = crate::serde_i64_string::schema)]
        chat_id: i64,
    },
    MinimumReadAccess {
        #[schema(minimum = 0, maximum = 10)]
        minimum: i32,
    },
    Medals {
        /// Holding any one of these unexpired medals qualifies.
        #[serde(rename = "medalIds")]
        #[schema(min_items = 1)]
        medal_ids: Vec<i32>,
    },
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InviteResponse {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub id: i64,
    pub code: String,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    pub invite_type: InviteType,
    pub creator_uid: Option<i32>,
    pub target_uid: Option<i32>,
    pub target_name: Option<String>,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub required_chat_id: Option<i64>,
    pub required_chat_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requirement: Option<InviteRequirement>,
    pub requires_approval: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_question: Option<String>,
    pub created_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub used_at: Option<DateTime<Utc>>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListInvitesResponse {
    pub invites: Vec<InviteResponse>,
    pub next_cursor: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InviteCardResponse {
    pub name: String,
    pub description: Option<String>,
    pub avatar: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitePreviewResponse {
    pub invite: InviteResponse,
    pub chat: GroupInfoResponse,
    pub already_member: bool,
    /// Whether the current user can redeem this invitation. Independent of preview availability.
    pub can_join: bool,
    /// Whether the current user can create a join request for this invitation.
    pub can_apply: bool,
    pub request_status: Option<InviteJoinRequestStatus>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RedeemInviteResponse {
    pub chat: GroupInfoResponse,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SendInviteMessageResponse {
    pub invite: InviteResponse,
    pub message: MessageResponse,
}
#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateInviteBody {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    pub invite_type: InviteType,
    pub target_uid: Option<i32>,
    /// A single condition or one allOf/anyOf group, with each condition type used at most once.
    pub requirement: Option<InviteRequirement>,
    /// Generic invite holders who meet the requirement must apply for administrator approval.
    #[serde(default)]
    pub requires_approval: bool,
    /// Custom question for applicants when approval is required. Maximum 100 characters.
    pub approval_question: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Deserialize, ToSchema, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct InviteCatalogQuery {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    #[param(value_type = String)]
    pub chat_id: i64,
}

#[derive(Serialize, ToSchema, diesel::QueryableByName)]
#[serde(rename_all = "camelCase")]
pub struct InviteMedal {
    #[diesel(sql_type = diesel::sql_types::Integer)]
    pub id: i32,
    #[diesel(sql_type = diesel::sql_types::Text)]
    pub name: String,
}

#[derive(Serialize, ToSchema)]
pub struct InviteReadAccessGroupsResponse {
    pub groups: Vec<InviteReadAccessGroup>,
}

#[derive(Serialize, ToSchema, diesel::QueryableByName)]
#[serde(rename_all = "camelCase")]
pub struct InviteReadAccessGroup {
    #[diesel(sql_type = diesel::sql_types::Integer)]
    pub id: i32,
    #[diesel(sql_type = diesel::sql_types::Text)]
    pub name: String,
    #[diesel(sql_type = diesel::sql_types::Integer)]
    pub read_access: i32,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Text>)]
    pub chat_group_color: Option<String>,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Text>)]
    pub chat_group_color_dark: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct InviteMedalCatalogResponse {
    pub medals: Vec<InviteMedal>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InviteJoinRequestResponse {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub invite_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    pub applicant_uid: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub applicant_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub applicant_avatar_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_question: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_message: Option<String>,
    pub status: InviteJoinRequestStatus,
    pub created_at: DateTime<Utc>,
    pub resolved_at: Option<DateTime<Utc>>,
    pub reviewer_uid: Option<i32>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MyInviteJoinRequestResponse {
    pub request: Option<InviteJoinRequestResponse>,
}

#[derive(Deserialize, ToSchema, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct MyInviteJoinRequestQuery {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
}

#[derive(Deserialize, ToSchema, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct ListInviteJoinRequestsQuery {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    pub limit: Option<i64>,
    pub after: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListInviteJoinRequestsResponse {
    pub requests: Vec<InviteJoinRequestResponse>,
    pub next_cursor: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PendingInviteChat {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    pub chat_name: String,
    pub count: i64,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PendingInviteChatsResponse {
    pub chats: Vec<PendingInviteChat>,
}

#[derive(Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum InviteJoinRequestDecision {
    Approve,
    Reject,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DecideInviteJoinRequestBody {
    pub decision: InviteJoinRequestDecision,
}

#[derive(Deserialize, ToSchema, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct ListInvitesQuery {
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub group_id: Option<i64>,
    pub limit: Option<i64>,
    pub active_only: Option<bool>,
    pub after: Option<String>,
}

#[derive(Deserialize, ToSchema, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct GetInviteByCodeQuery {
    pub invite_code: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PatchInviteBody {
    #[serde(default, deserialize_with = "double_opt_datetime::deserialize")]
    #[schema(value_type = Option<String>)]
    pub expires_at: Option<Option<DateTime<Utc>>>,
}

#[derive(Deserialize, ToSchema)]
pub struct RedeemInviteBody {
    pub code: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApplyInviteBody {
    pub code: String,
    /// Optional verification message, or a required answer when the invite has an approval question. Maximum 200 characters.
    pub verification_message: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SendInviteMessageBody {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub source_chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub destination_chat_id: i64,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub invite_id: Option<i64>,
    pub expires_at: Option<DateTime<Utc>>,
    pub client_generated_id: String,
}
mod double_opt_datetime {
    use chrono::{DateTime, Utc};
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<Option<DateTime<Utc>>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        Option::<DateTime<Utc>>::deserialize(deserializer).map(Some)
    }
}

#[cfg(test)]
#[path = "invites_tests.rs"]
mod tests;

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InviteJoinRequestsChangedPayload {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
}
