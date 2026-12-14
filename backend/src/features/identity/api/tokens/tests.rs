use super::{normalize_name, parse_policy_ids};
use crate::errors::AppError;

#[test]
fn parse_policy_ids_deduplicates_and_sorts() {
    let ids = parse_policy_ids(&["9".to_string(), "3".to_string(), "9".to_string()]).unwrap();
    assert_eq!(ids, vec![3, 9]);
}

#[test]
fn normalize_name_rejects_blank() {
    let result = normalize_name("   ");
    assert!(matches!(
        result,
        Err(AppError::BadRequest("Name is required"))
    ));
}
