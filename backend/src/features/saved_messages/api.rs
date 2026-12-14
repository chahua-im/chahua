use diesel::PgConnection;

use std::sync::Arc;

use super::snapshots;
use crate::errors::AppError;
use crate::features::authorization::{Actor, ChatMember};
use crate::features::messages::core::{
    deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
    load_forwarded_bundle, load_target_forwarded_bundle_from_root,
};
use crate::features::messages::dto::ForwardedMessagesResponse;
use crate::features::saved_messages::dto::{
    ListSavedMessagesQuery, ListSavedMessagesResponse, SavedMessageResponse,
};
use crate::features::{identity::avatars::AvatarService, media::storage::MediaStore};
use crate::utils::ids::IdGen;

pub struct SavedMessagesApi {
    media: MediaStore,
    avatars: Arc<AvatarService>,
    id_gen: Arc<IdGen>,
}

impl SavedMessagesApi {
    pub fn new(media: MediaStore, avatars: Arc<AvatarService>, id_gen: Arc<IdGen>) -> Self {
        Self {
            media,
            avatars,
            id_gen,
        }
    }

    pub fn list_chat_saved_messages(
        &self,
        actor: &Actor,
        chat_id: i64,
        query: ListSavedMessagesQuery,
        conn: &mut PgConnection,
    ) -> Result<ListSavedMessagesResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        snapshots::list_saved_messages(
            conn,
            &self.media,
            member.uid(),
            Some(member.chat_id()),
            query.before,
            query.limit,
        )
    }

    pub fn list_saved_messages(
        &self,
        actor: &Actor,
        query: ListSavedMessagesQuery,
        conn: &mut PgConnection,
    ) -> Result<ListSavedMessagesResponse, AppError> {
        snapshots::list_saved_messages(
            conn,
            &self.media,
            actor.uid(),
            None,
            query.before,
            query.limit,
        )
    }

    pub async fn put_saved_message(
        &self,
        actor: &Actor,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<SavedMessageResponse, AppError> {
        snapshots::save_message_snapshot(
            conn,
            &self.media,
            &self.avatars,
            &self.id_gen,
            actor.uid(),
            message_id,
        )
        .await
    }

    pub fn delete_saved_message_by_original(
        &self,
        actor: &Actor,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        snapshots::delete_saved_message_by_original(conn, actor.uid(), message_id)
    }

    pub fn delete_saved_message_by_id(
        &self,
        actor: &Actor,
        saved_message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        snapshots::delete_saved_message_by_id(conn, actor.uid(), saved_message_id)
    }

    pub fn get_saved_forwarded_messages(
        &self,
        actor: &Actor,
        saved_message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ForwardedMessagesResponse, AppError> {
        let bundle_id =
            snapshots::load_saved_forwarded_bundle_id(conn, actor.uid(), saved_message_id)?;
        let bundle = load_forwarded_bundle(conn, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(
            conn,
            &self.media,
            &self.avatars,
            actor.uid(),
            total,
            items,
        )
    }

    pub fn get_saved_forwarded_bundle_messages(
        &self,
        actor: &Actor,
        saved_message_id: i64,
        bundle_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ForwardedMessagesResponse, AppError> {
        let root_bundle_id =
            snapshots::load_saved_forwarded_bundle_id(conn, actor.uid(), saved_message_id)?;
        let bundle = load_target_forwarded_bundle_from_root(conn, root_bundle_id, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(
            conn,
            &self.media,
            &self.avatars,
            actor.uid(),
            total,
            items,
        )
    }
}
