use super::*;

#[test]
fn summary_retains_matching_data_without_image_or_description() {
    let metadata = serde_json::json!({"linkPreviews": [{
        "url": "https://example.com/", "status": "ready", "title": "Example",
        "description": "Long description",
        "image": {"storageKey": "private/key", "width": 100, "height": 100}
    }]});
    let summary = serde_json::to_value(preview_metadata(&metadata).unwrap()).unwrap();
    assert_eq!(
        summary,
        serde_json::json!({"linkPreviews": [{
            "url": "https://example.com/", "status": "ready", "title": "Example"
        }]})
    );
    assert!(preview_metadata(&Value::Null).is_none());
}
