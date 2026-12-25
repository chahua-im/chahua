use std::sync::Arc;

use diesel::prelude::*;

use super::{PinPermission, PinScope};
use crate::errors::AppError;
use crate::features::authorization::{Actor, ChatAdmin, ChatMember};
use crate::features::chats::speaking;
use crate::features::messages::dto::pins::{
    CreatePinBody, ListPinsResponse, PinOrderPayload, PinResponse, ReorderPinsBody,
};
use crate::features::messages::MessagesApi;
use crate::metrics::Metrics;
use crate::models::GroupKind;
use crate::schema::groups;

fn require_pin_permission<'a>(
    conn: &mut PgConnection,
    chat_id: i64,
    actor: &'a Actor,
) -> Result<(GroupKind, PinPermission<'a>), AppError> {
    let (kind, dm_uid1, dm_uid2) = groups::table
        .find(chat_id)
        .select((groups::kind, groups::dm_uid1, groups::dm_uid2))
        .first::<(GroupKind, Option<i32>, Option<i32>)>(conn)?;
    let permission = if kind == GroupKind::Dm {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        crate::features::social::relationships::require_dm_chat_writable(
            conn,
            member.uid(),
            dm_uid1,
            dm_uid2,
        )?;
        PinPermission::Member(member)
    } else {
        PinPermission::Admin(ChatAdmin::authorize(conn, actor, chat_id)?)
    };
    Ok((kind, permission))
}

impl MessagesApi {
    pub fn reorder_pins(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: Option<i64>,
        body: ReorderPinsBody,
        conn: &mut PgConnection,
    ) -> Result<PinOrderPayload, AppError> {
        let scope = thread_root_id.map_or(PinScope::Chat, |thread_root_id| PinScope::Thread {
            thread_root_id,
        });
        // Keep broadcasts in commit order even when two admins save concurrently.
        // Only the commit and synchronous enqueue need to share this lock.
        static PUBLISH_ORDER: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let (_publication, recipients) = conn.transaction::<_, AppError, _>(|conn| {
            speaking::lock_chat(conn, chat_id, false)?;
            require_pin_permission(conn, chat_id, actor)?;
            super::save_order(conn, chat_id, scope, &body)?;
            use crate::schema::group_membership as members;
            let recipients = members::table
                .filter(members::chat_id.eq(chat_id))
                .select(members::uid)
                .load::<i32>(conn)?;
            let publication = PUBLISH_ORDER.lock().unwrap_or_else(|err| err.into_inner());
            Ok((publication, recipients))
        })?;
        let payload = PinOrderPayload {
            chat_id: chat_id.to_string(),
            thread_root_id: thread_root_id.map(|id| id.to_string()),
            pin_ids: body.pin_ids.iter().map(ToString::to_string).collect(),
        };
        self.ws_registry.broadcast_to_uids(
            &recipients,
            Arc::new(super::ServerWsMessage::PinsReordered(payload.clone())),
        );
        Ok(payload)
    }

    pub async fn list_pins(
        &self,
        actor: &Actor,
        chat_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ListPinsResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        self.list_pins_in_scope(&member, PinScope::Chat, conn).await
    }

    pub async fn create_pin(
        &self,
        actor: &Actor,
        chat_id: i64,
        body: CreatePinBody,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<PinResponse, AppError> {
        let (chat_kind, permission) = require_pin_permission(conn, chat_id, actor)?;
        self.create_pin_in_scope(
            &permission,
            chat_kind,
            PinScope::Chat,
            body.message_id,
            conn,
            metrics,
        )
        .await
    }

    pub async fn delete_pin(
        &self,
        actor: &Actor,
        chat_id: i64,
        pin_id: i64,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<(), AppError> {
        let (chat_kind, permission) = require_pin_permission(conn, chat_id, actor)?;
        self.delete_pin_in_scope(
            &permission,
            chat_kind,
            PinScope::Chat,
            pin_id,
            conn,
            metrics,
        )
        .await
    }

    pub async fn list_thread_pins(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ListPinsResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        self.list_pins_in_scope(&member, PinScope::Thread { thread_root_id }, conn)
            .await
    }

    pub async fn create_thread_pin(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        body: CreatePinBody,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<PinResponse, AppError> {
        let (chat_kind, permission) = require_pin_permission(conn, chat_id, actor)?;
        self.create_pin_in_scope(
            &permission,
            chat_kind,
            PinScope::Thread { thread_root_id },
            body.message_id,
            conn,
            metrics,
        )
        .await
    }

    pub async fn delete_thread_pin(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        pin_id: i64,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<(), AppError> {
        let (chat_kind, permission) = require_pin_permission(conn, chat_id, actor)?;
        self.delete_pin_in_scope(
            &permission,
            chat_kind,
            PinScope::Thread { thread_root_id },
            pin_id,
            conn,
            metrics,
        )
        .await
    }
}
