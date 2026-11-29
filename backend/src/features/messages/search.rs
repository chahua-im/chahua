use super::service::*;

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
}

impl MessagesService {
    pub async fn search_messages(
        &self,
        uid: i32,
        chat_id: i64,
        params: SearchMessagesQuery,
        conn: &mut PgConnection,
    ) -> Result<SearchMessagesResponse, AppError> {
        let metrics = &self.message_writer.metrics;
        let started_at = Instant::now();
        let sort = params.sort.unwrap_or(MessageSearchSort::Relevance);
        let sort_label = sort.as_str();

        if let Err(err) = check_membership(conn, chat_id, uid) {
            record_search_query_metrics(&metrics.message_search, sort_label, "failure", started_at);
            return Err(err);
        }

        let query = match validate_search_query(&params.q) {
            Ok(query) => query,
            Err(_) => {
                record_search_query_metrics(
                    &metrics.message_search,
                    sort_label,
                    "failure",
                    started_at,
                );
                return Err(AppError::BadRequest(
                    "Search query must be at least 2 characters",
                ));
            }
        };
        let limit = search_limit(params.limit);
        let offset = match search_offset(params.offset, limit) {
            Ok(offset) => offset,
            Err(err) => {
                record_search_query_metrics(
                    &metrics.message_search,
                    sort_label,
                    "failure",
                    started_at,
                );
                return Err(err);
            }
        };

        let Some(search_service) = self.message_search.as_ref() else {
            record_search_query_metrics(&metrics.message_search, sort_label, "failure", started_at);
            return Err(AppError::ServiceUnavailable("Message search unavailable"));
        };

        let candidate_page = match search_service
            .search_candidates(&query, chat_id, sort, limit, offset)
            .await
        {
            Ok(page) => page,
            Err(err) => {
                record_search_query_metrics(
                    &metrics.message_search,
                    sort_label,
                    "failure",
                    started_at,
                );
                tracing::warn!(
                    chat_id,
                    sort = sort_label,
                    ?err,
                    "message search query failed"
                );
                return Err(AppError::ServiceUnavailable("Message search unavailable"));
            }
        };
        metrics
            .message_search
            .observe_candidates(sort_label, candidate_page.candidates.len());
        let next_offset = search_next_offset(candidate_page.next_offset, limit);

        if candidate_page.candidates.is_empty() {
            metrics.message_search.observe_results(sort_label, 0);
            record_search_query_metrics(&metrics.message_search, sort_label, "success", started_at);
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
        let rows = match messages::table
            .filter(dsl::id.eq_any(&candidate_ids))
            .select(Message::as_select())
            .load::<Message>(conn)
        {
            Ok(rows) => rows,
            Err(err) => {
                record_search_query_metrics(
                    &metrics.message_search,
                    sort_label,
                    "failure",
                    started_at,
                );
                return Err(err.into());
            }
        };

        let authoritative_hits =
            filter_authoritative_hits_with_counts(chat_id, &candidate_page.candidates, rows);
        record_search_candidate_drops(&metrics.message_search, authoritative_hits.drops);
        let messages = match attach_metadata(
            conn,
            authoritative_hits.messages,
            &self.message_writer.media,
            &self.message_writer.avatars,
            uid,
        )
        .await
        {
            Ok(messages) => messages,
            Err(error) => {
                record_search_query_metrics(
                    &metrics.message_search,
                    sort_label,
                    "failure",
                    started_at,
                );
                return Err(error);
            }
        };
        metrics
            .message_search
            .observe_results(sort_label, messages.len());

        record_search_query_metrics(&metrics.message_search, sort_label, "success", started_at);

        Ok(SearchMessagesResponse {
            messages,
            next_offset,
        })
    }
}

#[cfg(test)]
mod tests;
