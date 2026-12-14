use diesel::PgConnection;

use super::{snapshots, SavedMessages};
use crate::errors::AppError;
use crate::features::messages::core::{
    deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
    load_forwarded_bundle, load_target_forwarded_bundle_from_root,
};
use crate::features::messages::dto::ForwardedMessagesResponse;
use crate::features::saved_messages::dto::{
    ListSavedMessagesQuery, ListSavedMessagesResponse, SavedMessageResponse,
};

impl SavedMessages {
    pub fn list_saved_messages(
        &self,
        uid: i32,
        query: ListSavedMessagesQuery,
        conn: &mut PgConnection,
    ) -> Result<ListSavedMessagesResponse, AppError> {
        snapshots::list_saved_messages(conn, &self.media, uid, None, query.before, query.limit)
    }

    pub async fn put_saved_message(
        &self,
        uid: i32,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<SavedMessageResponse, AppError> {
        snapshots::save_message_snapshot(
            conn,
            &self.media,
            &self.avatars,
            &self.id_gen,
            uid,
            message_id,
        )
        .await
    }

    pub fn delete_saved_message_by_original(
        &self,
        uid: i32,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        snapshots::delete_saved_message_by_original(conn, uid, message_id)
    }

    pub fn delete_saved_message_by_id(
        &self,
        uid: i32,
        saved_message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        snapshots::delete_saved_message_by_id(conn, uid, saved_message_id)
    }

    pub fn get_saved_forwarded_messages(
        &self,
        uid: i32,
        saved_message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ForwardedMessagesResponse, AppError> {
        let bundle_id = snapshots::load_saved_forwarded_bundle_id(conn, uid, saved_message_id)?;
        let bundle = load_forwarded_bundle(conn, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(conn, &self.media, &self.avatars, uid, total, items)
    }

    pub fn get_saved_forwarded_bundle_messages(
        &self,
        uid: i32,
        saved_message_id: i64,
        bundle_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ForwardedMessagesResponse, AppError> {
        let root_bundle_id =
            snapshots::load_saved_forwarded_bundle_id(conn, uid, saved_message_id)?;
        let bundle = load_target_forwarded_bundle_from_root(conn, root_bundle_id, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(conn, &self.media, &self.avatars, uid, total, items)
    }
}
