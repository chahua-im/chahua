use crate::features::notifications::preferences::{
    load_notification_defaults_for_users, ChatNotificationSetting,
};
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel::PgConnection;
use futures::future::FutureExt;
use futures::stream::{self, StreamExt};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tracing::{debug, error, info, warn};

use crate::models::{GroupKind, PushProvider, PushSubscription};
use crate::schema::push_subscriptions;
use crate::services::ws_registry::ConnectionRegistry;

use super::delivery::{DeliveryFailure, DeliveryFailureAction};
use super::payload::{
    build_apns_notification, build_push_payload, format_push_body, format_reply_push_body,
    payload_type_for, PushPayloadType,
};
use super::policy::{
    should_send_push, should_send_web_push, PushDecision, PushRecipientContext, PushSkipReason,
    ThreadPushState,
};
use super::{PushJob, PushService};
use crate::services::worker::panic_payload_message;

const PUSH_CONCURRENCY: usize = 10;
const PUSH_BATCH_SIZE: usize = 16;
const PUSH_SUPPRESSION_FRESHNESS_SECS: u64 = 30;
const PUSH_WORKER_RESTART_DELAY: Duration = Duration::from_secs(1);
const PUSH_COUNTED_FAILURE_PRUNE_THRESHOLD: i32 = 3;

pub(super) async fn supervise_push_worker(
    mut rx: mpsc::Receiver<PushJob>,
    service: Arc<PushService>,
    db: Pool<ConnectionManager<PgConnection>>,
    ws_registry: Arc<ConnectionRegistry>,
) {
    loop {
        let worker_result =
            std::panic::AssertUnwindSafe(run_push_worker(&mut rx, &service, &db, &ws_registry))
                .catch_unwind()
                .await;

        match worker_result {
            Ok(()) => {
                info!("Push notification worker stopped (channel closed)");
                return;
            }
            Err(payload) => {
                let panic_message = panic_payload_message(payload.as_ref());
                error!(
                    "Push notification worker panicked; restarting in {}s: {}",
                    PUSH_WORKER_RESTART_DELAY.as_secs(),
                    panic_message
                );
                tokio::time::sleep(PUSH_WORKER_RESTART_DELAY).await;
            }
        }
    }
}

/// Wait for one job, then take only work already queued, up to the memory bound.
async fn receive_push_batch(rx: &mut mpsc::Receiver<PushJob>) -> Option<Vec<PushJob>> {
    let mut jobs = Vec::with_capacity(PUSH_BATCH_SIZE);
    let received = rx.recv_many(&mut jobs, PUSH_BATCH_SIZE).await;
    (received != 0).then_some(jobs)
}

/// Background worker that processes push notification jobs in delivery order.
async fn run_push_worker(
    rx: &mut mpsc::Receiver<PushJob>,
    service: &Arc<PushService>,
    db: &Pool<ConnectionManager<PgConnection>>,
    ws_registry: &Arc<ConnectionRegistry>,
) {
    info!("Push notification worker started");

    while let Some(jobs) = receive_push_batch(rx).await {
        let started_at = Instant::now();
        let message_ids: Vec<_> = jobs.iter().map(|job| job.message_id).collect();
        let pool = db.clone();
        let metrics = service.metrics.clone();
        let registry = ws_registry.clone();
        let batch = tokio::task::spawn_blocking(move || {
            prepare_push_batch(&pool, &metrics, &registry, jobs)
        })
        .await;
        let preparation_time = started_at.elapsed();

        let PreparedBatch { jobs, badges } = match batch {
            Ok(batch) => batch,
            Err(error) => {
                for message_id in message_ids {
                    error!(
                        "Push worker: preparation task failed for message_id={message_id}: {error}"
                    );
                    service
                        .metrics
                        .record_job("failure", preparation_time.as_secs_f64());
                }
                continue;
            }
        };

        // Charge shared preparation to each job, without charging it for preparing
        // or delivering its siblings.
        let shared_preparation = jobs.iter().fold(preparation_time, |duration, job| {
            duration.saturating_sub(job.preparation_time)
        });
        // Earlier deliveries may change or prune subscriptions used by later jobs.
        let mut delivery_states = HashMap::new();
        for BatchJob {
            job,
            prepared,
            preparation_time,
        } in jobs
        {
            let delivery_started_at = Instant::now();
            let message_id = job.message_id;
            let result = match prepared {
                Ok(Some(prepared)) => std::panic::AssertUnwindSafe(deliver_push_job(
                    service,
                    db,
                    ws_registry,
                    job,
                    prepared,
                    &badges,
                    &mut delivery_states,
                ))
                .catch_unwind()
                .await
                .unwrap_or_else(|panic| {
                    Err(format!(
                        "Push delivery panicked: {}",
                        panic_payload_message(panic.as_ref())
                    ))
                }),
                Ok(None) => Ok(()),
                Err(error) => Err(error),
            };
            let elapsed = shared_preparation + preparation_time + delivery_started_at.elapsed();
            match result {
                Ok(()) => service.metrics.record_job("success", elapsed.as_secs_f64()),
                Err(error) => {
                    error!("Push worker: job failed for message_id={message_id}: {error}");
                    service.metrics.record_job("failure", elapsed.as_secs_f64());
                }
            }
        }
    }
}

struct BatchJob {
    job: PushJob,
    prepared: Result<Option<PreparedPush>, String>,
    preparation_time: Duration,
}

struct PreparedBatch {
    jobs: Vec<BatchJob>,
    badges: HashMap<i32, i64>,
}

struct PreparedPush {
    subscriptions: Vec<PushSubscription>,
    is_dm: bool,
}

fn batch_recipient_uids(jobs: &[BatchJob]) -> Vec<i32> {
    let mut seen = HashSet::new();
    jobs.iter()
        .filter_map(|job| job.prepared.as_ref().ok()?.as_ref())
        .flat_map(|prepared| &prepared.subscriptions)
        .filter_map(|sub| seen.insert(sub.user_id).then_some(sub.user_id))
        .collect()
}

fn prepare_push_batch(
    pool: &Pool<ConnectionManager<PgConnection>>,
    metrics: &super::metrics::PushMetrics,
    ws_registry: &ConnectionRegistry,
    jobs: Vec<PushJob>,
) -> PreparedBatch {
    let mut conn = match pool.get() {
        Ok(conn) => conn,
        Err(error) => {
            let error = format!("Failed to get DB connection: {error}");
            return PreparedBatch {
                jobs: jobs
                    .into_iter()
                    .map(|job| BatchJob {
                        job,
                        prepared: Err(error.clone()),
                        preparation_time: Duration::ZERO,
                    })
                    .collect(),
                badges: HashMap::new(),
            };
        }
    };

    let jobs: Vec<_> = jobs
        .into_iter()
        .map(|job| {
            debug!(
                "Processing push job: chat_id={} sender_uid={} message_id={}",
                job.chat_id, job.sender_uid, job.message_id
            );
            let started_at = Instant::now();
            let prepared = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                #[cfg(test)]
                maybe_panic_for_test(&job);
                prepare_push_job(&mut conn, metrics, ws_registry, &job)
            }))
            .unwrap_or_else(|panic| {
                Err(format!(
                    "Push preparation panicked: {}",
                    panic_payload_message(panic.as_ref())
                ))
            });
            BatchJob {
                job,
                prepared,
                preparation_time: started_at.elapsed(),
            }
        })
        .collect();

    let uids = batch_recipient_uids(&jobs);
    let badges = if uids.is_empty() {
        HashMap::new()
    } else {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            conn.build_transaction()
                .read_only()
                .repeatable_read()
                .run(|conn| crate::features::inbox::aggregation::app_badges(conn, &uids))
        }));
        match result {
            Ok(Ok(badges)) => badges,
            Ok(Err(error)) => {
                warn!("Failed to load push batch badges: {error}");
                HashMap::new()
            }
            Err(panic) => {
                error!(
                    "Push batch badge calculation panicked: {}",
                    panic_payload_message(panic.as_ref())
                );
                HashMap::new()
            }
        }
    };
    PreparedBatch { jobs, badges }
}

#[derive(Debug)]
struct RecipientCandidate {
    uid: i32,
    notification_setting: ChatNotificationSetting,
    chat_archived: bool,
    thread_state: ThreadPushState,
}

#[derive(Debug)]
enum DeliveryAttemptResult {
    Success {
        subscription_id: i64,
        should_reset_failure_state: bool,
    },
    Failure {
        failure: DeliveryFailure,
        next_failure_count: i32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CountedFailurePersistenceAction {
    Record,
    Prune,
}

fn counted_failure_persistence_action(next_failure_count: i32) -> CountedFailurePersistenceAction {
    if next_failure_count >= PUSH_COUNTED_FAILURE_PRUNE_THRESHOLD {
        CountedFailurePersistenceAction::Prune
    } else {
        CountedFailurePersistenceAction::Record
    }
}

fn load_recipient_candidates(
    conn: &mut PgConnection,
    job: &PushJob,
) -> Result<Vec<RecipientCandidate>, String> {
    use crate::schema::group_membership;
    use crate::schema::group_membership::dsl as gm_dsl;

    let mut candidates = HashMap::<i32, RecipientCandidate>::new();

    if let Some(thread_root_id) = job.thread_root_id {
        use crate::schema::thread_user_states::dsl as ts_dsl;

        let rows: Vec<(i32, bool, ChatNotificationSetting, bool)> = ts_dsl::thread_user_states
            .inner_join(
                group_membership::table.on(gm_dsl::chat_id
                    .eq(ts_dsl::chat_id)
                    .and(gm_dsl::uid.eq(ts_dsl::uid))),
            )
            .filter(ts_dsl::chat_id.eq(job.chat_id))
            .filter(ts_dsl::thread_root_id.eq(thread_root_id))
            .filter(ts_dsl::subscribed.eq(true))
            .select((
                ts_dsl::uid,
                ts_dsl::archived.or(ts_dsl::muted),
                (
                    group_membership::muted_until,
                    group_membership::mute_override,
                ),
                group_membership::archived,
            ))
            .load(conn)
            .map_err(|e| format!("Failed to load thread subscriber candidates: {:?}", e))?;

        for (uid, thread_muted, notification_setting, chat_archived) in rows {
            candidates.insert(
                uid,
                RecipientCandidate {
                    uid,
                    notification_setting,
                    chat_archived,
                    thread_state: if thread_muted {
                        ThreadPushState::MutedSubscription
                    } else {
                        ThreadPushState::ActiveSubscription
                    },
                },
            );
        }

        if !job.mentioned_uids.is_empty() || job.reply_target_uid.is_some() {
            let rows: Vec<(i32, ChatNotificationSetting, bool)> = group_membership::table
                .filter(gm_dsl::chat_id.eq(job.chat_id))
                .filter(
                    gm_dsl::uid.eq_any(
                        job.mentioned_uids
                            .iter()
                            .copied()
                            .chain(job.reply_target_uid),
                    ),
                )
                .select((
                    group_membership::uid,
                    (
                        group_membership::muted_until,
                        group_membership::mute_override,
                    ),
                    group_membership::archived,
                ))
                .load(conn)
                .map_err(|e| {
                    format!(
                        "Failed to load directly addressed member candidates: {:?}",
                        e
                    )
                })?;

            for (uid, notification_setting, chat_archived) in rows {
                candidates.entry(uid).or_insert(RecipientCandidate {
                    uid,
                    notification_setting,
                    chat_archived,
                    thread_state: ThreadPushState::NoSubscription,
                });
            }
        }
    } else {
        let rows: Vec<(i32, ChatNotificationSetting, bool)> = group_membership::table
            .filter(gm_dsl::chat_id.eq(job.chat_id))
            .select((
                group_membership::uid,
                (
                    group_membership::muted_until,
                    group_membership::mute_override,
                ),
                group_membership::archived,
            ))
            .load(conn)
            .map_err(|e| format!("Failed to load member candidates: {:?}", e))?;

        for (uid, notification_setting, chat_archived) in rows {
            candidates.insert(
                uid,
                RecipientCandidate {
                    uid,
                    notification_setting,
                    chat_archived,
                    thread_state: ThreadPushState::NotThreadMessage,
                },
            );
        }
    }

    Ok(candidates.into_values().collect())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SubscriptionState {
    Pruned,
    Active {
        failure_count: i32,
        has_failure: bool,
    },
}

fn delivery_state(
    sub: &PushSubscription,
    states: &HashMap<i64, SubscriptionState>,
) -> Option<(i32, bool)> {
    match states.get(&sub.id) {
        Some(SubscriptionState::Pruned) => None,
        Some(SubscriptionState::Active {
            failure_count,
            has_failure,
        }) => Some((*failure_count, *has_failure)),
        None => Some((
            sub.delivery_failure_count,
            sub.delivery_failure_count != 0
                || sub.last_delivery_error.is_some()
                || sub.last_delivery_error_at.is_some(),
        )),
    }
}

/// Deliver one job without holding a database connection during network requests.
async fn deliver_push_job(
    service: &Arc<PushService>,
    db: &Pool<ConnectionManager<PgConnection>>,
    ws_registry: &ConnectionRegistry,
    job: PushJob,
    prepared: PreparedPush,
    badges: &HashMap<i32, i64>,
    states: &mut HashMap<i64, SubscriptionState>,
) -> Result<(), String> {
    let mut presence = HashMap::new();
    let subs: Vec<_> = prepared
        .subscriptions
        .into_iter()
        .filter_map(|sub| {
            let (failure_count, has_failure) = delivery_state(&sub, states)?;
            let suppressed = *presence.entry(sub.user_id).or_insert_with(|| {
                let suppressed =
                    ws_registry.should_suppress_push(sub.user_id, PUSH_SUPPRESSION_FRESHNESS_SECS);
                if suppressed {
                    service.metrics.record_suppressed();
                }
                suppressed
            });
            (!suppressed).then_some((sub, failure_count, has_failure))
        })
        .collect();

    // Send concurrently with bounded parallelism, after the connection is returned.
    let delivery_results: Vec<DeliveryAttemptResult> = stream::iter(subs)
        .map(|(sub, failure_count, has_failure)| {
            let service = service.clone();

            let unread = badges.get(&sub.user_id).copied();
            let body_text = match payload_type_for(&job, sub.user_id) {
                PushPayloadType::Reply => {
                    format_reply_push_body(&job.sender_username, job.body_preview.as_deref())
                }
                PushPayloadType::Mention | PushPayloadType::NewMessage => {
                    format_push_body(&job.sender_username, job.body_preview.as_deref())
                }
            };
            let mut web_payload = build_push_payload(&job, unread, &body_text, sub.user_id);
            if prepared.is_dm {
                web_payload.ordinary_message_body = Some(format_push_body(
                    &job.sender_username,
                    job.body_preview.as_deref(),
                ));
            }
            let web_payload = serde_json::to_vec(&web_payload).unwrap_or_default();
            let apns_notification = build_apns_notification(&job, unread, sub.user_id);

            async move {
                match service
                    .send_to_subscription(&sub, &web_payload, &apns_notification)
                    .await
                {
                    Ok(()) => DeliveryAttemptResult::Success {
                        subscription_id: sub.id,
                        should_reset_failure_state: has_failure,
                    },
                    Err(failure) => DeliveryAttemptResult::Failure {
                        failure,
                        next_failure_count: failure_count.saturating_add(1),
                    },
                }
            }
        })
        .buffer_unordered(PUSH_CONCURRENCY)
        .collect()
        .await;

    let changes = collect_delivery_changes(&service.metrics, delivery_results);
    if changes.is_empty() {
        return Ok(());
    }
    let pool = db.clone();
    let changes = tokio::task::spawn_blocking(move || {
        let mut conn = pool
            .get()
            .map_err(|error| format!("Failed to get DB connection: {error}"))?;
        apply_delivery_changes(&mut conn, &changes)?;
        Ok::<_, String>(changes)
    })
    .await
    .map_err(|error| format!("Push cleanup task failed: {error}"))??;
    remember_delivery_changes(states, &changes);
    Ok(())
}

fn prepare_push_job(
    conn: &mut PgConnection,
    metrics: &super::metrics::PushMetrics,
    ws_registry: &ConnectionRegistry,
    job: &PushJob,
) -> Result<Option<PreparedPush>, String> {
    let now = chrono::Utc::now();

    let candidates = load_recipient_candidates(conn, job)?;
    let kind = crate::schema::groups::table
        .find(job.chat_id)
        .select(crate::schema::groups::kind)
        .first::<GroupKind>(conn)
        .map_err(|e| format!("Failed to load push chat kind: {:?}", e))?;
    let is_dm = kind == GroupKind::Dm;
    let defaults = load_notification_defaults_for_users(
        conn,
        &candidates
            .iter()
            .map(|candidate| candidate.uid)
            .collect::<Vec<_>>(),
    )
    .map_err(|e| format!("Failed to load push notification defaults: {e}"))?;
    let mut ordinary_recipients = HashSet::new();

    let target_uids: Vec<i32> = candidates
        .into_iter()
        .filter_map(|candidate| {
            let has_active_presence =
                ws_registry.should_suppress_push(candidate.uid, PUSH_SUPPRESSION_FRESHNESS_SECS);
            let context = PushRecipientContext {
                uid: candidate.uid,
                is_sender: candidate.uid == job.sender_uid,
                is_mentioned: job.mentioned_uids.contains(&candidate.uid),
                is_reply_target: job.reply_target_uid == Some(candidate.uid),
                chat_archived: candidate.chat_archived,
                notification_setting: candidate.notification_setting,
                chat_kind: kind,
                notification_defaults: defaults.get(&candidate.uid).copied().unwrap_or_default(),
                thread_state: candidate.thread_state,
                has_active_presence,
            };

            if is_dm
                && matches!(
                    should_send_web_push(&context, is_dm, now),
                    PushDecision::Send
                )
            {
                ordinary_recipients.insert(candidate.uid);
            }

            match should_send_push(&context, now) {
                PushDecision::Send | PushDecision::SendOneOffMention => Some(candidate.uid),
                PushDecision::Skip(PushSkipReason::ActivePresence) => {
                    metrics.record_suppressed();
                    None
                }
                PushDecision::Skip(_) => None,
            }
        })
        .collect();

    if target_uids.is_empty() {
        debug!(
            "Push job: no offline recipients for message_id={}",
            job.message_id
        );
        return Ok(None);
    }

    // 3. Load push subscriptions for the target users.
    let mut subs: Vec<PushSubscription> = push_subscriptions::table
        .filter(push_subscriptions::dsl::user_id.eq_any(&target_uids))
        .select(PushSubscription::as_select())
        .load(conn)
        .map_err(|e| format!("Failed to load push subscriptions: {:?}", e))?;

    // Do not send silent Push events: browsers require a visible notification.
    // APNs retains its existing mention/reply policy.
    subs.retain(|sub| {
        !is_dm
            || sub.provider != PushProvider::WebPush
            || ordinary_recipients.contains(&sub.user_id)
    });

    if subs.is_empty() {
        debug!(
            "Push job: no subscriptions for message_id={}",
            job.message_id
        );
        return Ok(None);
    }

    debug!(
        "Push job: sending to {} subscriptions for message_id={}",
        subs.len(),
        job.message_id
    );

    Ok(Some(PreparedPush {
        subscriptions: subs,
        is_dm,
    }))
}

struct DeliveryChanges {
    reset_ids: Vec<i64>,
    prune_ids: Vec<i64>,
    counted_failures: Vec<(DeliveryFailure, i32)>,
}

impl DeliveryChanges {
    fn is_empty(&self) -> bool {
        self.reset_ids.is_empty() && self.prune_ids.is_empty() && self.counted_failures.is_empty()
    }
}

fn collect_delivery_changes(
    metrics: &super::metrics::PushMetrics,
    results: Vec<DeliveryAttemptResult>,
) -> DeliveryChanges {
    let mut reset_ids = Vec::new();
    let mut prune_ids = Vec::new();
    let mut counted_failures = Vec::new();

    for result in results {
        match result {
            DeliveryAttemptResult::Success {
                subscription_id,
                should_reset_failure_state,
            } => {
                if should_reset_failure_state {
                    reset_ids.push(subscription_id);
                }
            }
            DeliveryAttemptResult::Failure {
                failure,
                next_failure_count,
            } => {
                metrics.record_delivery_failure(
                    failure.provider.as_metrics_label(),
                    failure.class.as_metrics_label(),
                );

                match failure.action {
                    DeliveryFailureAction::PruneImmediate => {
                        warn!(
                            provider = failure.provider.as_metrics_label(),
                            subscription_id = failure.subscription_id,
                            user_id = failure.user_id,
                            failure_class = failure.class.as_metrics_label(),
                            reason = %failure.reason,
                            failure_count = next_failure_count,
                            action = "prune",
                            "pruning push subscription after immediate delivery failure"
                        );
                        metrics.record_subscription_prune(
                            failure.provider.as_metrics_label(),
                            failure.reason.as_str(),
                        );
                        prune_ids.push(failure.subscription_id);
                    }
                    DeliveryFailureAction::Counted
                        if counted_failure_persistence_action(next_failure_count)
                            == CountedFailurePersistenceAction::Prune =>
                    {
                        warn!(
                            provider = failure.provider.as_metrics_label(),
                            subscription_id = failure.subscription_id,
                            user_id = failure.user_id,
                            failure_class = failure.class.as_metrics_label(),
                            reason = %failure.reason,
                            failure_count = next_failure_count,
                            action = "prune",
                            "pruning push subscription after repeated delivery failures"
                        );
                        metrics.record_subscription_prune(
                            failure.provider.as_metrics_label(),
                            failure.reason.as_str(),
                        );
                        prune_ids.push(failure.subscription_id);
                    }
                    DeliveryFailureAction::Counted => {
                        warn!(
                            provider = failure.provider.as_metrics_label(),
                            subscription_id = failure.subscription_id,
                            user_id = failure.user_id,
                            failure_class = failure.class.as_metrics_label(),
                            reason = %failure.reason,
                            failure_count = next_failure_count,
                            action = "retry",
                            "recording counted push delivery failure"
                        );
                        counted_failures.push((failure, next_failure_count));
                    }
                    DeliveryFailureAction::None => {}
                }
            }
        }
    }
    DeliveryChanges {
        reset_ids,
        prune_ids,
        counted_failures,
    }
}

fn remember_delivery_changes(
    states: &mut HashMap<i64, SubscriptionState>,
    changes: &DeliveryChanges,
) {
    for id in &changes.reset_ids {
        states.insert(
            *id,
            SubscriptionState::Active {
                failure_count: 0,
                has_failure: false,
            },
        );
    }
    for (failure, count) in &changes.counted_failures {
        states.insert(
            failure.subscription_id,
            SubscriptionState::Active {
                failure_count: *count,
                has_failure: true,
            },
        );
    }
    for id in &changes.prune_ids {
        states.insert(*id, SubscriptionState::Pruned);
    }
}

fn apply_delivery_changes(
    conn: &mut PgConnection,
    changes: &DeliveryChanges,
) -> Result<(), String> {
    // Later jobs reuse this batch's subscriptions, so persistence and the
    // in-memory delivery state must either both advance or neither advance.
    conn.transaction::<_, diesel::result::Error, _>(|conn| {
        let now = chrono::Utc::now();
        if !changes.reset_ids.is_empty() {
            diesel::update(
                push_subscriptions::table
                    .filter(push_subscriptions::dsl::id.eq_any(&changes.reset_ids)),
            )
            .set((
                push_subscriptions::dsl::delivery_failure_count.eq(0),
                push_subscriptions::dsl::last_delivery_error.eq::<Option<String>>(None),
                push_subscriptions::dsl::last_delivery_error_at
                    .eq::<Option<chrono::DateTime<chrono::Utc>>>(None),
            ))
            .execute(conn)?;
        }

        for (failure, next_failure_count) in &changes.counted_failures {
            diesel::update(push_subscriptions::table.find(failure.subscription_id))
                .set((
                    push_subscriptions::dsl::delivery_failure_count.eq(*next_failure_count),
                    push_subscriptions::dsl::last_delivery_error.eq(Some(failure.reason.as_str())),
                    push_subscriptions::dsl::last_delivery_error_at.eq(Some(now)),
                ))
                .execute(conn)?;
        }

        if !changes.prune_ids.is_empty() {
            diesel::delete(
                push_subscriptions::table
                    .filter(push_subscriptions::dsl::id.eq_any(&changes.prune_ids)),
            )
            .execute(conn)?;
        }

        Ok(())
    })
    .map_err(|error| format!("Failed to persist push delivery state: {error:?}"))
}

#[cfg(test)]
fn maybe_panic_for_test(job: &PushJob) {
    if job.message_id == TEST_PANIC_MESSAGE_ID.load(std::sync::atomic::Ordering::SeqCst) {
        panic!("test-induced push worker panic");
    }
}

#[cfg(test)]
static TEST_PANIC_MESSAGE_ID: std::sync::atomic::AtomicI64 =
    std::sync::atomic::AtomicI64::new(i64::MIN);

#[cfg(test)]
mod tests;
