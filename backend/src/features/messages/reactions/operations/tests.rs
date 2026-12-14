use super::validate_emoji;
use crate::errors::AppError;

#[test]
fn reaction_emoji_must_be_exactly_one_grapheme() {
    for emoji in ["🙂", "👍🏽", "👨‍👩‍👧‍👦", "❤️"] {
        assert_eq!(
            validate_emoji(emoji).expect("single grapheme emoji should pass"),
            emoji
        );
    }

    for emoji in ["🙂👍", "👍🏽🙂", "❤️🔥", "👨‍👩‍👧‍👦🙂"] {
        assert!(matches!(
            validate_emoji(emoji).expect_err("multiple grapheme emoji should fail"),
            AppError::BadRequest("Invalid emoji")
        ));
    }
}
