use super::*;

#[test]
fn parses_expected_credential_shape() {
    let credential = concat!(
        "svc_",
        "00112233445566778899aabbccddeeff",
        "_",
        "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
    );

    let parsed = parse_credential(credential).unwrap();

    assert_eq!(parsed.token, "00112233445566778899aabbccddeeff");
    assert_eq!(
        parsed.secret,
        "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
    );
}

#[test]
fn rejects_wrong_prefix() {
    assert!(parse_credential("wsvc_token_secret").is_none());
}

#[test]
fn hash_verification_matches_only_original_secret() {
    let token = "00112233445566778899aabbccddeeff";
    let secret = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    let hash = hash_secret(b"test-key", token, secret).unwrap();

    assert!(verify_secret_hash(b"test-key", token, secret, &hash).unwrap());
    assert!(!verify_secret_hash(b"test-key", token, &secret[2..], &hash).unwrap());
}
