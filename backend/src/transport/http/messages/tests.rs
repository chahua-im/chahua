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
