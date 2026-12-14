use super::PatchInviteBody;
use serde_json::json;

#[test]
fn expiry_patch_distinguishes_omission_clear_and_replacement() {
    let omitted: PatchInviteBody = serde_json::from_value(json!({})).unwrap();
    let clear: PatchInviteBody = serde_json::from_value(json!({"expiresAt": null})).unwrap();
    let replace: PatchInviteBody =
        serde_json::from_value(json!({"expiresAt": "2099-01-01T00:00:00Z"})).unwrap();
    assert_eq!(omitted.expires_at, None);
    assert_eq!(clear.expires_at, Some(None));
    assert_eq!(
        replace.expires_at,
        Some(Some("2099-01-01T00:00:00Z".parse().unwrap()))
    );
    assert!(serde_json::from_value::<PatchInviteBody>(json!({"expiresAt": "invalid"})).is_err());
}
