use super::ExternalInviteStatus;

#[test]
fn status_serializes_as_camel_case() {
    let json = serde_json::to_string(&ExternalInviteStatus::AlreadyMember).unwrap();
    assert_eq!(json, "\"alreadyMember\"");
}
