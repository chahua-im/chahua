use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use super::NotificationsApi;
use crate::errors::AppError;
use crate::features::identity::auth_token::VerifiedSession;
use crate::features::notifications::dto::push::{
    ApiPushProvider, SubscribeBody, SubscriptionStatusQuery, SubscriptionStatusResponse,
    UnsubscribeBody, VapidPublicKeyResponse,
};
use crate::models::{
    ApnsSubscriptionData, NewPushSubscription, PushEnvironment, PushProvider,
    WebPushSubscriptionData,
};
use crate::schema::push_subscriptions;
use crate::utils::ids;

#[derive(Debug)]
struct ValidatedSubscription {
    provider: PushProvider,
    endpoint: Option<String>,
    device_token: Option<String>,
    apns_environment: Option<PushEnvironment>,
    provider_data: serde_json::Value,
}

impl SubscribeBody {
    fn validate(self) -> Result<ValidatedSubscription, AppError> {
        match self.provider {
            ApiPushProvider::WebPush => {
                let endpoint = self
                    .endpoint
                    .filter(|value| !value.trim().is_empty())
                    .ok_or(AppError::BadRequest("endpoint is required for web push"))?;
                let keys = self
                    .keys
                    .ok_or(AppError::BadRequest("keys are required for web push"))?;

                Ok(ValidatedSubscription {
                    provider: PushProvider::WebPush,
                    endpoint: Some(endpoint),
                    device_token: None,
                    apns_environment: None,
                    provider_data: serde_json::to_value(WebPushSubscriptionData {
                        p256dh: keys.p256dh,
                        auth: keys.auth,
                    })
                    .map_err(|_| AppError::Internal("failed to serialize web push data"))?,
                })
            }
            ApiPushProvider::Apns => {
                let device_token = self
                    .device_token
                    .filter(|value| !value.trim().is_empty())
                    .ok_or(AppError::BadRequest("deviceToken is required for apns"))?;
                let environment = self
                    .environment
                    .ok_or(AppError::BadRequest("environment is required for apns"))?;

                Ok(ValidatedSubscription {
                    provider: PushProvider::Apns,
                    endpoint: None,
                    device_token: Some(device_token),
                    apns_environment: Some(environment),
                    provider_data: serde_json::to_value(ApnsSubscriptionData { environment })
                        .map_err(|_| AppError::Internal("failed to serialize APNs data"))?,
                })
            }
        }
    }
}

impl NotificationsApi {
    pub fn vapid_public_key(&self) -> VapidPublicKeyResponse {
        VapidPublicKeyResponse {
            public_key: self.push.config.vapid_public_key.clone(),
        }
    }

    /// Validate the provider before allocating an ID or changing the client's existing subscription.
    pub async fn subscribe(
        &self,
        conn: &mut PgConnection,
        session: &VerifiedSession,
        body: SubscribeBody,
    ) -> Result<(), AppError> {
        let validated = body.validate()?;

        if !self.push.supports_provider(&validated.provider) {
            return Err(AppError::BadRequest(
                "the requested push provider is not configured",
            ));
        }

        let sub_id = ids::next_message_id(&self.id_gen)
            .await
            .map_err(|_| AppError::Internal("ID generation failed"))?;

        let new_sub = NewPushSubscription {
            id: sub_id,
            user_id: session.uid(),
            provider: validated.provider,
            endpoint: validated.endpoint,
            device_token: validated.device_token,
            apns_environment: validated.apns_environment,
            provider_data: validated.provider_data,
            created_at: Utc::now().naive_utc(),
            client_id: Some(session.client_id.clone()),
            delivery_failure_count: 0,
            last_delivery_error: None,
            last_delivery_error_at: None,
        };

        save_subscription(conn, &new_sub)?;
        Ok(())
    }
}

/// Replace the old device for this client atomically. Web Push endpoints belong to a user,
/// while APNs tokens can transfer to a new user within the same APNs environment.
fn save_subscription(conn: &mut PgConnection, new_sub: &NewPushSubscription) -> QueryResult<()> {
    conn.transaction(|conn| {
        let uid = new_sub.user_id;
        let provider = new_sub.provider;
        let endpoint = new_sub.endpoint.as_deref();
        let device_token = new_sub.device_token.as_deref();
        let apns_environment = new_sub.apns_environment;

        let mut replace_scope = push_subscriptions::table
            .filter(push_subscriptions::dsl::user_id.eq(uid))
            .filter(push_subscriptions::dsl::client_id.eq(new_sub.client_id.as_deref()))
            .filter(push_subscriptions::dsl::provider.eq(provider))
            .into_boxed();

        match provider {
            PushProvider::WebPush => {
                if let Some(endpoint) = endpoint {
                    replace_scope =
                        replace_scope.filter(push_subscriptions::dsl::endpoint.ne(Some(endpoint)));
                }
            }
            PushProvider::Apns => {
                if let Some(device_token) = device_token {
                    replace_scope = replace_scope
                        .filter(push_subscriptions::dsl::apns_environment.eq(apns_environment))
                        .filter(push_subscriptions::dsl::device_token.ne(Some(device_token)));
                }
            }
        }

        let replace_ids = replace_scope
            .select(push_subscriptions::dsl::id)
            .load::<i64>(conn)?;
        if !replace_ids.is_empty() {
            diesel::delete(
                push_subscriptions::table.filter(push_subscriptions::dsl::id.eq_any(&replace_ids)),
            )
            .execute(conn)?;
        }

        let existing_id = match provider {
            PushProvider::WebPush => push_subscriptions::table
                .filter(push_subscriptions::dsl::user_id.eq(uid))
                .filter(push_subscriptions::dsl::provider.eq(provider))
                .filter(push_subscriptions::dsl::endpoint.eq(endpoint))
                .select(push_subscriptions::dsl::id)
                .first::<i64>(conn)
                .optional()?,
            PushProvider::Apns => None,
        };

        let refresh = (
            push_subscriptions::client_id.eq(&new_sub.client_id),
            push_subscriptions::created_at.eq(new_sub.created_at),
            push_subscriptions::provider_data.eq(&new_sub.provider_data),
            push_subscriptions::delivery_failure_count.eq(0),
            push_subscriptions::last_delivery_error.eq::<Option<String>>(None),
            push_subscriptions::last_delivery_error_at
                .eq::<Option<chrono::DateTime<chrono::Utc>>>(None),
        );
        if let Some(existing_id) = existing_id {
            diesel::update(push_subscriptions::table.find(existing_id))
                .set(refresh)
                .execute(conn)?;
        } else {
            match provider {
                PushProvider::WebPush => {
                    diesel::insert_into(push_subscriptions::table)
                        .values(new_sub)
                        .execute(conn)?;
                }
                PushProvider::Apns => {
                    diesel::insert_into(push_subscriptions::table)
                        .values(new_sub)
                        .on_conflict((
                            push_subscriptions::provider,
                            push_subscriptions::device_token,
                            push_subscriptions::apns_environment,
                        ))
                        .do_update()
                        .set((push_subscriptions::user_id.eq(uid), refresh))
                        .execute(conn)?;
                }
            }
        }

        Ok(())
    })
}

impl NotificationsApi {
    pub fn unsubscribe(
        &self,
        conn: &mut PgConnection,
        session: &VerifiedSession,
        body: UnsubscribeBody,
    ) -> Result<(), AppError> {
        let provider: PushProvider = body.provider.into();
        let mut query = push_subscriptions::table
            .filter(push_subscriptions::dsl::user_id.eq(session.uid()))
            .filter(push_subscriptions::dsl::client_id.eq(Some(session.client_id.as_str())))
            .filter(push_subscriptions::dsl::provider.eq(provider))
            .into_boxed();

        match provider {
            PushProvider::WebPush => {
                let endpoint = body.endpoint.ok_or(AppError::BadRequest(
                    "endpoint is required for web push unsubscribe",
                ))?;
                query = query.filter(push_subscriptions::dsl::endpoint.eq(Some(endpoint)));
            }
            PushProvider::Apns => {
                let device_token = body.device_token.ok_or(AppError::BadRequest(
                    "deviceToken is required for apns unsubscribe",
                ))?;
                let environment = body.environment.ok_or(AppError::BadRequest(
                    "environment is required for apns unsubscribe",
                ))?;
                query = query
                    .filter(push_subscriptions::dsl::device_token.eq(Some(device_token)))
                    .filter(push_subscriptions::dsl::apns_environment.eq(Some(environment)));
            }
        }

        let delete_ids = query
            .select(push_subscriptions::dsl::id)
            .load::<i64>(conn)?;
        if !delete_ids.is_empty() {
            diesel::delete(
                push_subscriptions::table.filter(push_subscriptions::dsl::id.eq_any(&delete_ids)),
            )
            .execute(conn)?;
        }

        Ok(())
    }

    pub fn subscription_status(
        &self,
        conn: &mut PgConnection,
        session: &VerifiedSession,
        query: SubscriptionStatusQuery,
    ) -> Result<SubscriptionStatusResponse, AppError> {
        let provider: PushProvider = query.provider.into();

        let subscriptions = || {
            push_subscriptions::table
                .filter(push_subscriptions::dsl::user_id.eq(session.uid()))
                .filter(push_subscriptions::dsl::client_id.eq(Some(session.client_id.as_str())))
                .filter(push_subscriptions::dsl::provider.eq(provider))
        };
        let has_active_subscription =
            diesel::select(diesel::dsl::exists(subscriptions())).get_result::<bool>(conn)?;

        let has_matching_subscription = match provider {
            PushProvider::WebPush => query
                .endpoint
                .as_ref()
                .map(|endpoint| {
                    diesel::select(diesel::dsl::exists(
                        subscriptions()
                            .filter(push_subscriptions::dsl::endpoint.eq(Some(endpoint))),
                    ))
                    .get_result::<bool>(conn)
                })
                .transpose()?,
            PushProvider::Apns => match (&query.device_token, query.environment) {
                (Some(device_token), Some(environment)) => Some(
                    diesel::select(diesel::dsl::exists(
                        subscriptions()
                            .filter(push_subscriptions::dsl::device_token.eq(Some(device_token)))
                            .filter(
                                push_subscriptions::dsl::apns_environment.eq(Some(environment)),
                            ),
                    ))
                    .get_result::<bool>(conn)?,
                ),
                _ => None,
            },
        };

        Ok(SubscriptionStatusResponse {
            has_active_subscription,
            has_matching_subscription,
            has_matching_endpoint: matches!(provider, PushProvider::WebPush)
                .then_some(has_matching_subscription)
                .flatten(),
        })
    }
}

#[cfg(test)]
mod tests;
