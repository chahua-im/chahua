use super::*;

#[test]
fn all_mentions_only_address_members_outside_code() {
    for text in [
        "@全体成员",
        "`@[all]`",
        "``a ` @[all]``",
        "```rust\n@[all]\n```",
        "- ```\n  @[all]",
        "```\n    ```\n@[all]",
        "- - ```\n    @[all]\n    ```",
    ] {
        assert!(!contains(text), "{text}");
        assert_eq!(replace(text, "@全体成员"), text);
    }
    assert!(contains("- ```\n  @[all]\n@[all]"));
    let text = "通知 @[all] 和 `@[all]`\n```\n@[all]\n```\n@[all]";
    assert_eq!(
        replace(text, "@全体成员"),
        "通知 @全体成员 和 `@[all]`\n```\n@[all]\n```\n@全体成员"
    );
}
