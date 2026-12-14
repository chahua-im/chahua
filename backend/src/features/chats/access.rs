use diesel::PgConnection;

use super::{groups::load_requester_group_role, members::check_membership};
use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::models::GroupRole;

/// Membership is a snapshot for one operation. Never retain it on a session.
#[must_use]
pub struct ChatMember<'a> {
    actor: &'a Actor,
    chat_id: i64,
}

impl<'a> ChatMember<'a> {
    pub fn authorize(
        conn: &mut PgConnection,
        actor: &'a Actor,
        chat_id: i64,
    ) -> Result<Self, AppError> {
        check_membership(conn, chat_id, actor.uid())?;
        Ok(Self { actor, chat_id })
    }

    pub fn authorize_with_role(
        conn: &mut PgConnection,
        actor: &'a Actor,
        chat_id: i64,
    ) -> Result<(Self, GroupRole), AppError> {
        let role = load_requester_group_role(conn, chat_id, actor.uid())?
            .ok_or(AppError::Forbidden("Not a member of this chat"))?;
        Ok((Self { actor, chat_id }, role))
    }

    pub fn uid(&self) -> i32 {
        self.actor.uid()
    }

    pub fn chat_id(&self) -> i64 {
        self.chat_id
    }
}

/// The role lookup establishes membership too, without a second query.
#[must_use]
pub struct ChatAdmin<'a>(ChatMember<'a>);

impl<'a> ChatAdmin<'a> {
    pub fn authorize(
        conn: &mut PgConnection,
        actor: &'a Actor,
        chat_id: i64,
    ) -> Result<Self, AppError> {
        let role = load_requester_group_role(conn, chat_id, actor.uid())?
            .ok_or(AppError::Forbidden("Not a member of this chat"))?;
        Self::from_role(actor, chat_id, role)
    }

    /// For chat operations that load the role together with locked chat state.
    pub(super) fn from_role(
        actor: &'a Actor,
        chat_id: i64,
        role: GroupRole,
    ) -> Result<Self, AppError> {
        if role != GroupRole::Admin {
            return Err(AppError::Forbidden("Admin role required"));
        }
        Ok(Self(ChatMember { actor, chat_id }))
    }

    pub fn member(&self) -> &ChatMember<'a> {
        &self.0
    }

    pub fn uid(&self) -> i32 {
        self.member().uid()
    }

    pub fn chat_id(&self) -> i64 {
        self.member().chat_id()
    }
}
