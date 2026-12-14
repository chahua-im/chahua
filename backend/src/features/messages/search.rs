use crate::features::authorization::{Actor, ChatMember};
use crate::features::messages::MessagesApi;
use std::sync::Arc;
use std::time::Instant;

use diesel::prelude::*;
use diesel::PgConnection;

use super::MAX_MESSAGES_LIMIT;
use crate::errors::AppError;
use crate::features::messages::core::attach_metadata;
use crate::features::messages::dto::{FilteredSearchMessagesQuery, SearchMessagesResponse};
use crate::features::messages::message_search::{
    filter_authoritative_hits_with_counts, normalize_search_text, MessageSearchFilter,
    MessageSearchMetrics, MessageSearchSort, SearchCandidateDropCounts, ThreadScope,
};
use crate::metrics::Metrics;
use crate::models::Message;
use crate::schema::{group_membership, messages, messages::dsl};
use crate::utils::pagination::validate_limit;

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
    actor: &Actor,
    params: &FilteredSearchMessagesQuery,
) -> Result<Vec<i64>, AppError> {
    if let Some(chat_id) = params.chat_id {
        let member = if let Some(thread_id) = params.thread_id.filter(|&id| id != 0) {
            super::threads::operations::authorize_thread_in_chat(conn, chat_id, thread_id, actor)?
        } else {
            ChatMember::authorize(conn, actor, chat_id)?
        };
        return Ok(vec![member.chat_id()]);
    }

    Ok(group_membership::table
        .filter(group_membership::uid.eq(actor.uid()))
        .select(group_membership::chat_id)
        .order(group_membership::chat_id.asc())
        .load(conn)?)
}

impl MessagesApi {
    /// Authorize the search scope, then hydrate only authoritative index hits.
    pub async fn search_messages(
        &self,
        actor: &Actor,
        params: FilteredSearchMessagesQuery,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<SearchMessagesResponse, AppError> {
        let started_at = Instant::now();
        let sort = if params.q.is_none() {
            MessageSearchSort::Newest
        } else {
            params.sort.unwrap_or(MessageSearchSort::Relevance)
        };
        let result = self
            .run_search(actor, params, conn, &metrics.message_search, sort)
            .await;
        record_search_query_metrics(
            &metrics.message_search,
            sort.as_str(),
            if result.is_ok() { "success" } else { "failure" },
            started_at,
        );
        result
    }

    async fn run_search(
        &self,
        actor: &Actor,
        params: FilteredSearchMessagesQuery,
        conn: &mut PgConnection,
        metrics: &MessageSearchMetrics,
        sort: MessageSearchSort,
    ) -> Result<SearchMessagesResponse, AppError> {
        validate_search_shape(&params)?;
        // Authorize once before querying the index so ranking and paging use only
        // the requester's chats. Revocation during an in-flight search takes effect
        // on the next request; candidate hydration does not recheck membership.
        let chat_ids = resolve_search_chats(conn, actor, &params)?;
        let query = params
            .q
            .as_deref()
            .map(|q| {
                normalize_search_text(q)
                    .ok_or(AppError::BadRequest("Search query must not be empty"))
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
        let search_service = self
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
            &self.media,
            &self.avatars,
            actor.uid(),
        )
        .await?;
        metrics.observe_results(sort_label, messages.len());

        Ok(SearchMessagesResponse {
            messages,
            next_offset,
        })
    }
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
mod tests;
