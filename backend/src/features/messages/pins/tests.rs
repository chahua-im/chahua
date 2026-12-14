use super::{message_belongs_to_thread, PinScope};

#[test]
fn chat_scope_has_no_thread_root() {
    assert_eq!(PinScope::Chat.thread_root_id(), None);
    assert_eq!(
        PinScope::Thread { thread_root_id: 7 }.thread_root_id(),
        Some(7)
    );
}

#[test]
fn thread_root_itself_belongs_to_its_thread() {
    assert!(message_belongs_to_thread(7, None, 7));
}

#[test]
fn thread_reply_belongs_to_its_thread() {
    assert!(message_belongs_to_thread(9, Some(7), 7));
}

#[test]
fn reply_in_another_thread_does_not_belong() {
    assert!(!message_belongs_to_thread(9, Some(8), 7));
}

#[test]
fn unrelated_top_level_message_does_not_belong() {
    assert!(!message_belongs_to_thread(9, None, 7));
}
