/// UTF-8 bytes of the stored message, including Markdown and mention tokens.
pub const MAX_MESSAGE_TEXT_BYTES: usize = 64 * 1024;
pub const MAX_UNREAD_COUNT: i64 = 1000;
/// Upper bound for a single socket frame or an assembled sync manifest.
pub const MAX_FRAME_BYTES: usize = 50 * 1024 * 1024;
