use diesel::PgConnection;

use super::{snapshots, SavedMessages};
use crate::errors::AppError;
use crate::features::chats::members::check_membership;
use crate::features::saved_messages::dto::{ListSavedMessagesQuery, ListSavedMessagesResponse};

impl SavedMessages {
    pub fn list_chat_saved_messages(
        &self,
        uid: i32,
        chat_id: i64,
        query: ListSavedMessagesQuery,
        conn: &mut PgConnection,
    ) -> Result<ListSavedMessagesResponse, AppError> {
        check_membership(conn, chat_id, uid)?;
        snapshots::list_saved_messages(
            conn,
            &self.media,
            uid,
            Some(chat_id),
            query.before,
            query.limit,
        )
    }
}
