#[test]
fn message_query_documentation_matches_runtime_names_and_preserves_id_precision() {
    let document = serde_json::to_value(super::router().into_openapi()).unwrap();
    let parameters = document["paths"]["/"]["get"]["parameters"]
        .as_array()
        .unwrap();
    let query: Vec<_> = parameters
        .iter()
        .filter(|parameter| parameter["in"] == "query")
        .collect();
    assert_eq!(query.len(), 5);
    assert!(!query
        .iter()
        .any(|parameter| parameter["name"] == "thread_id"));
    for name in ["before", "around", "after", "threadId"] {
        let parameter = query
            .iter()
            .find(|parameter| parameter["name"] == name)
            .unwrap();
        assert_eq!(parameter["schema"]["type"], "string", "{name}");
        assert_eq!(parameter["required"], false, "{name}");
    }
    let uri = "/?threadId=9223372036854775807&after=9007199254740993"
        .parse()
        .unwrap();
    let parsed = axum::extract::Query::<super::ListMessagesQuery>::try_from_uri(&uri).unwrap();
    assert_eq!(parsed.thread_id, Some(i64::MAX));
    assert_eq!(parsed.after, Some(9_007_199_254_740_993));
}
