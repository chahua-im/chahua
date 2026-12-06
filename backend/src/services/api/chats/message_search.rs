use std::sync::Arc;
use std::time::Instant;

use diesel::prelude::*;
use diesel::PgConnection;

use crate::dto::messages::{FilteredSearchMessagesQuery, SearchMessagesResponse};
use crate::errors::AppError;
use crate::metrics::Metrics;
use crate::models::Message;
use crate::schema::{group_membership, messages, messages::dsl};
use crate::services::api::members::check_membership;
use crate::services::avatars::AvatarService;
use crate::services::media::MediaStore;
use crate::services::message_search::{
    filter_authoritative_hits_with_counts, normalize_search_text, MessageSearchFilter,
    MessageSearchMetrics, MessageSearchService, MessageSearchSort, SearchCandidateDropCounts,
    ThreadScope,
};
use crate::services::messages::attach_metadata;
use crate::utils::pagination::validate_limit;
use crate::MAX_MESSAGES_LIMIT;

pub struct SearchMessagesDeps<'a> {
    pub media: &'a MediaStore,
    pub avatars: &'a Arc<AvatarService>,
    pub metrics: &'a Arc<Metrics>,
    pub message_search: &'a Option<Arc<MessageSearchService>>,
}

const DEFAULT_SEARCH_LIMIT: i64 = 20;
const MAX_SEARCH_RESULT_WINDOW: usize = 1_000;
fn search_limit(limit: Option<i64>) -> usize {
    validate_limit(
        Some(limit.unwrap_or(DEFAULT_SEARCH_LIMIT)),
        MAX_MESSAGES_LIMIT,
    ) as usize
}

fn search_offset(offset: Option<usize>, limit: usize) -> Result<usize, AppError> {
    let offset = offset.unwrap_or(0);
    if offset.saturating_add(limit) > MAX_SEARCH_RESULT_WINDOW {
        return Err(AppError::BadRequest("Search offset is too large"));
    }
    Ok(offset)
}

fn search_next_offset(next_offset: Option<usize>, limit: usize) -> Option<usize> {
    next_offset.filter(|offset| offset.saturating_add(limit) <= MAX_SEARCH_RESULT_WINDOW)
}

fn validate_search_shape(params: &FilteredSearchMessagesQuery) -> Result<(), AppError> {
    if params.thread_id.is_some_and(|id| id != 0) && params.chat_id.is_none() {
        return Err(AppError::BadRequest("threadId requires chatId"));
    }
    if matches!((params.after, params.before), (Some(after), Some(before)) if after >= before) {
        return Err(AppError::BadRequest("Search time range is empty"));
    }
    if params.q.is_none()
        && params.chat_id.is_none()
        && params.thread_id.is_none()
        && params.sender_uid.is_none()
        && params.after.is_none()
        && params.before.is_none()
        && !params.has_attachment
        && !params.has_link
    {
        return Err(AppError::BadRequest("Search requires a keyword or filter"));
    }
    Ok(())
}

fn resolve_search_chats(
    conn: &mut PgConnection,
    uid: i32,
    params: &FilteredSearchMessagesQuery,
) -> Result<Vec<i64>, AppError> {
    if let Some(chat_id) = params.chat_id {
        if let Some(thread_id) = params.thread_id.filter(|&id| id != 0) {
            crate::services::api::threads::authorize_thread_in_chat(conn, chat_id, thread_id, uid)?;
        } else {
            check_membership(conn, chat_id, uid)?;
        }
        return Ok(vec![chat_id]);
    }

    Ok(group_membership::table
        .filter(group_membership::uid.eq(uid))
        .select(group_membership::chat_id)
        .order(group_membership::chat_id.asc())
        .load(conn)?)
}

pub async fn search_messages(
    uid: i32,
    params: FilteredSearchMessagesQuery,
    conn: &mut PgConnection,
    deps: SearchMessagesDeps<'_>,
) -> Result<SearchMessagesResponse, AppError> {
    let started_at = Instant::now();
    let sort = if params.q.is_none() {
        MessageSearchSort::Newest
    } else {
        params.sort.unwrap_or(MessageSearchSort::Relevance)
    };
    let result = run_search(uid, params, conn, &deps, sort).await;
    record_search_query_metrics(
        &deps.metrics.message_search,
        sort.as_str(),
        if result.is_ok() { "success" } else { "failure" },
        started_at,
    );
    result
}

async fn run_search(
    uid: i32,
    params: FilteredSearchMessagesQuery,
    conn: &mut PgConnection,
    deps: &SearchMessagesDeps<'_>,
    sort: MessageSearchSort,
) -> Result<SearchMessagesResponse, AppError> {
    validate_search_shape(&params)?;
    // Authorize once before querying the index so ranking and paging use only
    // the requester's chats. Revocation during an in-flight search takes effect
    // on the next request; candidate hydration does not recheck membership.
    let chat_ids = resolve_search_chats(conn, uid, &params)?;
    let query = params
        .q
        .as_deref()
        .map(|q| {
            normalize_search_text(q).ok_or(AppError::BadRequest("Search query must not be empty"))
        })
        .transpose()?;
    let limit = search_limit(params.limit);
    let offset = search_offset(params.offset, limit)?;

    if chat_ids.is_empty() {
        return Ok(SearchMessagesResponse {
            messages: Vec::new(),
            next_offset: None,
        });
    }
    let search_service = deps
        .message_search
        .as_ref()
        .ok_or(AppError::ServiceUnavailable("Message search unavailable"))?;
    let filter = MessageSearchFilter {
        chat_ids,
        thread: match params.thread_id {
            None => ThreadScope::Any,
            Some(0) => ThreadScope::MainTimeline,
            Some(id) => ThreadScope::Thread(id),
        },
        sender_uid: params.sender_uid,
        created_from_millis: params.after.map(|time| time.timestamp_millis()),
        created_before_millis: params.before.map(|time| time.timestamp_millis()),
        has_attachment: params.has_attachment,
        has_link: params.has_link,
    };
    let sort_label = sort.as_str();
    let candidate_page = search_service
        .search_candidates(query.as_deref(), &filter, sort, limit, offset)
        .await
        .map_err(|err| {
            tracing::warn!(
                chat_id = ?params.chat_id,
                sort = sort_label,
                ?err,
                "message search query failed"
            );
            AppError::ServiceUnavailable("Message search unavailable")
        })?;
    let metrics = &deps.metrics.message_search;
    metrics.observe_candidates(sort_label, candidate_page.candidates.len());
    let next_offset = search_next_offset(candidate_page.next_offset, limit);

    if candidate_page.candidates.is_empty() {
        metrics.observe_results(sort_label, 0);
        return Ok(SearchMessagesResponse {
            messages: Vec::new(),
            next_offset,
        });
    }

    let candidate_ids = candidate_page
        .candidates
        .iter()
        .map(|candidate| candidate.message_id)
        .collect::<Vec<_>>();
    let rows = messages::table
        .filter(dsl::id.eq_any(&candidate_ids))
        .select(Message::as_select())
        .load(conn)?;

    let authoritative_hits =
        filter_authoritative_hits_with_counts(&filter, &candidate_page.candidates, rows);
    record_search_candidate_drops(metrics, authoritative_hits.drops);
    let messages = attach_metadata(
        conn,
        authoritative_hits.messages,
        deps.media,
        deps.avatars,
        uid,
    )
    .await?;
    metrics.observe_results(sort_label, messages.len());

    Ok(SearchMessagesResponse {
        messages,
        next_offset,
    })
}

fn record_search_query_metrics(
    metrics: &MessageSearchMetrics,
    sort_label: &str,
    result: &str,
    started_at: Instant,
) {
    metrics.record_query(sort_label, result);
    metrics.record_query_duration(sort_label, result, started_at.elapsed().as_secs_f64());
}

fn record_search_candidate_drops(metrics: &MessageSearchMetrics, drops: SearchCandidateDropCounts) {
    metrics.record_candidate_drop("missing_db_row", drops.missing_db_row);
    metrics.record_candidate_drop("wrong_chat", drops.wrong_chat);
    metrics.record_candidate_drop("not_searchable", drops.not_searchable);
    metrics.record_candidate_drop("stale_version", drops.stale_version);
    metrics.record_candidate_drop("filter_mismatch", drops.filter_mismatch);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_limit_defaults_to_twenty_and_caps_to_message_max() {
        assert_eq!(search_limit(None), 20);
        assert_eq!(search_limit(Some(500)), 100);
        assert_eq!(search_limit(Some(0)), 1);
    }

    #[test]
    fn search_offset_rejects_requests_outside_result_window() {
        assert_eq!(search_offset(None, 20).unwrap(), 0);
        assert_eq!(
            search_offset(Some(MAX_SEARCH_RESULT_WINDOW - 20), 20).unwrap(),
            980
        );
        assert!(matches!(
            search_offset(Some(MAX_SEARCH_RESULT_WINDOW - 19), 20),
            Err(AppError::BadRequest("Search offset is too large"))
        ));
    }

    #[test]
    fn search_next_offset_stops_at_result_window() {
        assert_eq!(
            search_next_offset(Some(MAX_SEARCH_RESULT_WINDOW - 20), 20),
            Some(980)
        );
        assert_eq!(
            search_next_offset(Some(MAX_SEARCH_RESULT_WINDOW - 19), 20),
            None
        );
        assert_eq!(search_next_offset(None, 20), None);
    }

    #[test]
    fn search_sort_rejects_unknown_values() {
        assert!(serde_json::from_str::<MessageSearchSort>("\"oldest\"").is_err());
        assert_eq!(
            serde_json::from_str::<MessageSearchSort>("\"newest\"").unwrap(),
            MessageSearchSort::Newest
        );
    }

    #[test]
    fn search_shape_checks_thread_and_bounds_and_allows_filter_only() {
        let date = "2026-12-01T00:00:00Z".parse().unwrap();
        let invalid = [
            (
                FilteredSearchMessagesQuery {
                    thread_id: Some(1),
                    ..Default::default()
                },
                "threadId requires chatId",
            ),
            (
                FilteredSearchMessagesQuery {
                    after: Some(date),
                    before: Some(date),
                    ..Default::default()
                },
                "Search time range is empty",
            ),
            (
                FilteredSearchMessagesQuery {
                    after: Some(date + chrono::TimeDelta::seconds(1)),
                    before: Some(date),
                    ..Default::default()
                },
                "Search time range is empty",
            ),
            (
                FilteredSearchMessagesQuery::default(),
                "Search requires a keyword or filter",
            ),
        ];
        for (params, expected) in invalid {
            assert!(
                matches!(validate_search_shape(&params), Err(AppError::BadRequest(actual)) if actual == expected)
            );
        }
        validate_search_shape(&FilteredSearchMessagesQuery {
            thread_id: Some(0),
            ..Default::default()
        })
        .unwrap();
        validate_search_shape(&FilteredSearchMessagesQuery {
            has_link: true,
            ..Default::default()
        })
        .unwrap();
    }

    #[test]
    fn search_chat_resolution_checks_membership_and_thread_ownership() {
        use diesel::connection::SimpleConnection;

        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        let result = conn.transaction::<(), diesel::result::Error, _>(|conn| {
            conn.batch_execute(
                "INSERT INTO groups (id, name)
                    VALUES (9876730003, 'search-second-chat'), (9876730000, 'search-first-chat'),
                           (9876730004, 'search-nonmember-chat');
                 INSERT INTO group_membership (chat_id, uid)
                    VALUES (9876730003, 4317), (9876730000, 4317);
                 INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at)
                    VALUES (9876730001, 'text', 'search-auth-root', 4317, 9876730000, NOW());
                 INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, reply_root_id)
                    VALUES (9876730002, 'text', 'search-auth-reply', 4317, 9876730000, NOW(), 9876730001);"
            )?;

            let global = FilteredSearchMessagesQuery::default();
            assert_eq!(resolve_search_chats(conn, 4317, &global).unwrap(), [9876730000, 9876730003]);
            assert!(resolve_search_chats(conn, 4318, &global).unwrap().is_empty());

            let scoped = |chat_id, thread_id| FilteredSearchMessagesQuery {
                chat_id: Some(chat_id),
                thread_id,
                ..Default::default()
            };
            for thread_id in [None, Some(9876730001)] {
                assert!(matches!(
                    resolve_search_chats(conn, 4317, &scoped(9876730004, thread_id)),
                    Err(AppError::Forbidden(_))
                ));
            }
            for (chat_id, thread_id) in [(9876730000, 9876730002), (9876730003, 9876730001)] {
                assert!(matches!(
                    resolve_search_chats(conn, 4317, &scoped(chat_id, Some(thread_id))),
                    Err(AppError::NotFound(_))
                ));
            }
            assert_eq!(resolve_search_chats(conn, 4317, &scoped(9876730000, Some(0))).unwrap(), [9876730000]);
            assert_eq!(resolve_search_chats(conn, 4317, &scoped(9876730000, Some(9876730001))).unwrap(), [9876730000]);
            Err(diesel::result::Error::RollbackTransaction)
        });
        assert!(matches!(
            result,
            Err(diesel::result::Error::RollbackTransaction)
        ));
    }
}
