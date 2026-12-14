use super::*;

#[test]
fn defaults_to_max_when_none() {
    assert_eq!(validate_limit(None, 50), 50);
}

#[test]
fn clamps_above_max() {
    assert_eq!(validate_limit(Some(200), 50), 50);
}

#[test]
fn clamps_below_one() {
    assert_eq!(validate_limit(Some(0), 50), 1);
    assert_eq!(validate_limit(Some(-5), 50), 1);
}

#[test]
fn passes_through_valid_value() {
    assert_eq!(validate_limit(Some(25), 50), 25);
}
