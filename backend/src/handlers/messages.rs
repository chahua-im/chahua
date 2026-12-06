use axum::{
    extract::{Query, State},
    Json,
};
use utoipa_axum::router::OpenApiRouter;

use crate::{
    dto::messages::{FilteredSearchMessagesQuery, SearchMessagesResponse},
    errors::AppError,
    extractors::DbConn,
    services::api::chats::message_search as api,
    utils::auth::CurrentUid,
    AppState,
};

/// GET /messages/search — Search messages across the requester's chats with combinable filters.
#[utoipa::path(
    get,
    path = "/search",
    operation_id = "search_filtered_messages",
    tag = "chats",
    params(FilteredSearchMessagesQuery),
    responses(
        (status = 200, body = SearchMessagesResponse),
        (status = 400, description = "Invalid search filters or query"),
        (status = 403, description = "Not a member of the chat"),
        (status = 404, description = "Thread root message not found"),
        (status = 503, description = "Message search unavailable"),
    ),
    security(("bearer_jwt" = [])),
)]
async fn search_messages(
    CurrentUid(uid): CurrentUid,
    State(state): State<AppState>,
    conn: DbConn,
    Query(params): Query<FilteredSearchMessagesQuery>,
) -> Result<Json<SearchMessagesResponse>, AppError> {
    conn.run(move |mut conn| async move {
        api::search_messages(
            uid,
            params,
            &mut conn,
            api::SearchMessagesDeps {
                media: &state.media,
                avatars: &state.avatars,
                metrics: &state.metrics,
                message_search: &state.message_search,
            },
        )
        .await
        .map(Json)
    })
    .await
}

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(utoipa_axum::routes!(search_messages))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filtered_search_query_parses_mixed_query_values_and_lossless_ids() {
        let uri = "/?chatId=9223372036854775807&threadId=0&senderUid=7&after=2026-12-01T00:00:00Z&hasAttachment=true".parse().unwrap();
        let Query(params) = Query::<FilteredSearchMessagesQuery>::try_from_uri(&uri).unwrap();
        assert_eq!(params.chat_id, Some(i64::MAX));
        assert_eq!(params.thread_id, Some(0));
        assert_eq!(params.sender_uid, Some(7));
        assert_eq!(params.after, Some("2026-12-01T00:00:00Z".parse().unwrap()));
        assert!(params.has_attachment);
        assert!(!params.has_link);
    }

    #[test]
    fn filtered_search_openapi_declares_optional_query_filters() {
        let document = serde_json::to_value(router().into_openapi()).unwrap();
        let parameters = document["paths"]["/search"]["get"]["parameters"]
            .as_array()
            .unwrap();
        for name in [
            "q",
            "chatId",
            "threadId",
            "senderUid",
            "after",
            "before",
            "hasAttachment",
            "hasLink",
        ] {
            let parameter = parameters
                .iter()
                .find(|parameter| parameter["name"] == name)
                .unwrap_or_else(|| panic!("missing {name}"));
            assert_eq!(parameter["in"], "query");
            assert_ne!(parameter["required"], true);
        }
    }
}
