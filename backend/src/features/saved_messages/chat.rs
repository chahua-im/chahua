use diesel::PgConnection;

use crate::dto::saved_messages::{ListSavedMessagesQuery, ListSavedMessagesResponse};
use crate::errors::AppError;
use crate::features::groups::members::check_membership;
use crate::features::saved_messages::queries as saved_messages;
use crate::infra::media::MediaStore;

pub fn list_chat_saved_messages(
    uid: i32,
    chat_id: i64,
    query: ListSavedMessagesQuery,
    conn: &mut PgConnection,
    media: &MediaStore,
) -> Result<ListSavedMessagesResponse, AppError> {
    check_membership(conn, chat_id, uid)?;
    saved_messages::list_saved_messages(conn, media, uid, Some(chat_id), query.before, query.limit)
}
