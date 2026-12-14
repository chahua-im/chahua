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
