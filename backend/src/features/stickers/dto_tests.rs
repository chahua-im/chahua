use super::*;
use serde_json::json;

#[test]
fn visibility_defaults_and_patch_omission_are_distinct_from_null() {
    let created: CreateStickerPackBody = serde_json::from_value(json!({"name": "猫"})).unwrap();
    assert_eq!(created.visibility, StickerPackVisibility::Public);
    let private: CreateStickerPackBody =
        serde_json::from_value(json!({"name": "猫", "visibility": "private"})).unwrap();
    assert_eq!(private.visibility, StickerPackVisibility::Private);
    let unchanged: UpdateStickerPackBody = serde_json::from_value(json!({})).unwrap();
    assert_eq!(unchanged.visibility, None);
    let public: UpdateStickerPackBody =
        serde_json::from_value(json!({"visibility": "public"})).unwrap();
    assert_eq!(public.visibility, Some(StickerPackVisibility::Public));
    for visibility in [json!(null), json!("unlisted"), json!(true)] {
        assert!(serde_json::from_value::<CreateStickerPackBody>(
            json!({"name": "猫", "visibility": visibility})
        )
        .is_err());
        assert!(
            serde_json::from_value::<UpdateStickerPackBody>(json!({"visibility": visibility}))
                .is_err()
        );
    }
}

#[test]
fn sticker_patch_distinguishes_omission_clear_and_translation() {
    let body: UpdateStickerBody = serde_json::from_value(json!({"emoji":null})).unwrap();
    assert_eq!(body.emoji, Some(None));
    assert_eq!(body.name, None);
    let body: UpdateStickerBody = serde_json::from_value(json!({"name":{"en":"Hi"}})).unwrap();
    assert_eq!(body.emoji, None);
    assert_eq!(body.name.unwrap().unwrap()["en"], "Hi");
}

#[test]
fn private_notice_keeps_status_but_no_contents_or_personal_state() {
    let now = Utc::now();
    let change = StickerPackChangedPayload {
        pack_id: 10,
        name: "Tea".into(),
        description: Some("hidden".into()),
        updated_at: now,
        visibility: StickerPackVisibility::Private,
        deleted: true,
        deleted_at: Some(now),
        sticker_count: 2,
        content_changed: false,
        preview_stickers: vec![StickerPackPreviewSticker {
            id: 11,
            emoji: Some("🍵".into()),
            media: StickerMediaResponse {
                id: 12,
                url: "private.png".into(),
                content_type: "image/png".into(),
                size: 12,
                width: None,
                height: None,
            },
        }],
    };
    let notice = serde_json::to_value(change.private_notice()).unwrap();
    assert_eq!(notice["name"], "Tea");
    assert_eq!(notice["deletedAt"], json!(now));
    assert_eq!(notice["previewStickers"], json!([]));
    assert_eq!(notice["stickerCount"], 0);
    assert!(notice["description"].is_null());
    assert!(notice.get("isSubscribed").is_none());
    assert_eq!(change.preview_stickers.len(), 1);
}
