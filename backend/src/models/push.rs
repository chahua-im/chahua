use crate::db::schema;
use diesel::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Copy,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::PushProvider"]
#[serde(rename_all = "snake_case")]
pub enum PushProvider {
    WebPush,
    Apns,
}

impl PushProvider {
    pub fn as_metrics_label(&self) -> &'static str {
        match self {
            Self::WebPush => "web_push",
            Self::Apns => "apns",
        }
    }
}

#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Copy,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::PushEnvironment"]
#[serde(rename_all = "snake_case")]
pub enum PushEnvironment {
    Sandbox,
    Production,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WebPushSubscriptionData {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApnsSubscriptionData {
    pub environment: PushEnvironment,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::push_subscriptions)]
pub struct PushSubscription {
    pub id: i64,
    pub user_id: i32,
    pub provider: PushProvider,
    pub endpoint: Option<String>,
    pub device_token: Option<String>,
    pub apns_environment: Option<PushEnvironment>,
    pub provider_data: serde_json::Value,
    pub created_at: chrono::NaiveDateTime,
    pub client_id: Option<String>,
    pub delivery_failure_count: i32,
    pub last_delivery_error: Option<String>,
    pub last_delivery_error_at: Option<chrono::DateTime<chrono::Utc>>,
}

impl PushSubscription {
    pub fn web_push_data(&self) -> Result<WebPushSubscriptionData, serde_json::Error> {
        serde_json::from_value(self.provider_data.clone())
    }

    pub fn apns_data(&self) -> Result<ApnsSubscriptionData, serde_json::Error> {
        serde_json::from_value(self.provider_data.clone())
    }
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::push_subscriptions)]
pub struct NewPushSubscription {
    pub id: i64,
    pub user_id: i32,
    pub provider: PushProvider,
    pub endpoint: Option<String>,
    pub device_token: Option<String>,
    pub apns_environment: Option<PushEnvironment>,
    pub provider_data: serde_json::Value,
    pub created_at: chrono::NaiveDateTime,
    pub client_id: Option<String>,
    pub delivery_failure_count: i32,
    pub last_delivery_error: Option<String>,
    pub last_delivery_error_at: Option<chrono::DateTime<chrono::Utc>>,
}
