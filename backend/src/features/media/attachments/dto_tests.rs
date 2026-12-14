use super::dto::{AttachmentResponse, AttachmentSnapshot, AttachmentState};
use crate::features::messages::dto::MessagePreviewAttachment;
use serde_json::json;

#[test]
fn state_is_always_emitted_and_defaults_available_for_legacy_payloads() {
    let legacy = json!({
        "id": "1", "url": "https://example.test/attachment",
        "externalReference": "attachment", "kind": "image/png", "size": 123,
        "fileName": "image.png", "width": 320, "height": 240, "order": 0
    });
    let live: AttachmentResponse = serde_json::from_value(legacy.clone()).unwrap();
    let forwarded: AttachmentSnapshot = serde_json::from_value(legacy.clone()).unwrap();
    assert_eq!(serde_json::to_value(forwarded).unwrap(), json!({"id": "1"}));
    let preview: MessagePreviewAttachment =
        serde_json::from_value(json!({"kind": "image/png"})).unwrap();
    assert_eq!(serde_json::to_value(live).unwrap()["state"], "available");
    assert_eq!(
        serde_json::to_value(preview).unwrap(),
        json!({"kind": "image/png"})
    );
    let mut tombstone = legacy;
    tombstone["state"] = json!("unavailable");
    let live: AttachmentResponse = serde_json::from_value(tombstone.clone()).unwrap();
    assert_eq!(live.state, AttachmentState::Unavailable);
    assert_eq!(live.url, "https://example.test/attachment");
    assert_eq!((live.width, live.height), (Some(320), Some(240)));
    assert_eq!(serde_json::to_value(live).unwrap()["state"], "unavailable");
}
