//! Group administration, membership, speaking restrictions and invitations.

pub(in crate::features) mod access;
mod api;
pub(in crate::features) mod chat;
mod db;
pub mod dto;
pub(in crate::features) mod groups;
mod invite_requirements;
mod invites;
pub(in crate::features) mod members;
mod policy;
pub(in crate::features) mod speaking;

pub use api::ChatsApi;
#[cfg(test)]
pub(crate) use chat::publish_membership_changed as publish_membership_changed_for_test;

use self::dto::invites::InviteResponse;
use crate::models::GroupMembership;

pub enum TargetedInviteOutcome {
    AlreadyMember(GroupMembership),
    Existing(InviteResponse),
    Created(InviteResponse),
}
