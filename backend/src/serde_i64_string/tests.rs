use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct AvatarPatch {
    #[serde(default, deserialize_with = "super::double_opt::deserialize")]
    avatar_image_id: Option<Option<i64>>,
}

#[test]
fn nullable_id_patch_preserves_clear_omission_and_lossless_replacement() {
    let omitted: AvatarPatch = serde_json::from_value(json!({})).unwrap();
    let cleared: AvatarPatch = serde_json::from_value(json!({"avatar_image_id": null})).unwrap();
    let replaced: AvatarPatch =
        serde_json::from_value(json!({"avatar_image_id": "9007199254740993"})).unwrap();
    assert_eq!(omitted.avatar_image_id, None);
    assert_eq!(cleared.avatar_image_id, Some(None));
    assert_eq!(replaced.avatar_image_id, Some(Some(9_007_199_254_740_993)));
    assert!(serde_json::from_value::<AvatarPatch>(json!({"avatar_image_id": "invalid"})).is_err());
}
