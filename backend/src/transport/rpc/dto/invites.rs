use serde::Deserialize;
use utoipa::ToSchema;

use crate::features::chats::dto::invites::{
    ApplyInviteBody, DecideInviteJoinRequestBody, GetInviteByCodeQuery,
    ListInviteJoinRequestsQuery, ListInvitesQuery, MyInviteJoinRequestQuery, PatchInviteBody,
    RedeemInviteBody, SendInviteMessageBody,
};

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesListParams {
    #[serde(flatten)]
    pub query: ListInvitesQuery,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesSendParams {
    #[serde(flatten)]
    pub body: SendInviteMessageBody,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesGetParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub invite_id: i64,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesGetByCodeParams {
    #[serde(flatten)]
    pub query: GetInviteByCodeQuery,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesUpdateParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub invite_id: i64,
    #[serde(flatten)]
    pub body: PatchInviteBody,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesDeleteParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub invite_id: i64,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesRedeemParams {
    #[serde(flatten)]
    pub body: RedeemInviteBody,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesApplyParams {
    #[serde(flatten)]
    pub body: ApplyInviteBody,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesMyJoinRequestParams {
    #[serde(flatten)]
    pub query: MyInviteJoinRequestQuery,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesListJoinRequestsParams {
    #[serde(flatten)]
    pub query: ListInviteJoinRequestsQuery,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesDecideJoinRequestParams {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub request_id: i64,
    #[serde(flatten)]
    pub body: DecideInviteJoinRequestBody,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitesPendingChatsParams {}
