use std::sync::Arc;

use diesel::prelude::*;

use super::{PinPermission, PinScope};
use crate::errors::AppError;
use crate::features::authorization::{Actor, ChatAdmin, ChatMember};
use crate::features::messages::dto::pins::{CreatePinBody, ListPinsResponse, PinResponse};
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
