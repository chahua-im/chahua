use crate::db::schema;
use chrono::{DateTime, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(
    diesel_derive_enum::DbEnum, Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::PolicySubjectType"]
#[serde(rename_all = "snake_case")]
pub enum PolicySubjectType {
    User,
    DiscuzGroup,
    ServiceToken,
}

#[derive(
    diesel_derive_enum::DbEnum, Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::PermissionResourceType"]
#[serde(rename_all = "snake_case")]
pub enum PermissionResourceType {
    Global,
    Chat,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::policies)]
pub struct Policy {
    pub id: i64,
    pub name: String,
    pub metadata: serde_json::Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::policies)]
pub struct NewPolicy {
    pub id: i64,
    pub name: String,
    pub metadata: serde_json::Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::policy_permissions)]
pub struct PolicyPermission {
    pub id: i64,
    pub policy_id: i64,
    pub action: String,
    pub resource_type: PermissionResourceType,
    pub resource_id: Option<i64>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::policy_permissions)]
pub struct NewPolicyPermission {
    pub id: i64,
    pub policy_id: i64,
    pub action: String,
    pub resource_type: PermissionResourceType,
    pub resource_id: Option<i64>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::policy_assignments)]
pub struct PolicyAssignment {
    pub id: i64,
    pub subject_type: PolicySubjectType,
    pub subject_id: i64,
    pub policy_id: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::policy_assignments)]
pub struct NewPolicyAssignment {
    pub id: i64,
    pub subject_type: PolicySubjectType,
    pub subject_id: i64,
    pub policy_id: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::service_tokens)]
pub struct ServiceToken {
    pub id: i64,
    pub token: String,
    pub secret_hash: String,
    pub name: String,
    pub created_by_uid: i32,
    pub revoked_at: Option<DateTime<Utc>>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub metadata: serde_json::Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::service_tokens)]
pub struct NewServiceToken {
    pub id: i64,
    pub token: String,
    pub secret_hash: String,
    pub name: String,
    pub created_by_uid: i32,
    pub revoked_at: Option<DateTime<Utc>>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub metadata: serde_json::Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}
