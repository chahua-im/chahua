//! Friendships, blocks, privacy preferences and relationship authorization.

mod api;
pub mod dto;
mod policy;
mod privacy_exceptions;
pub(in crate::features) mod relationships;

pub use api::{CreateFriendRequestResult, FriendRequestDecision, SocialApi};
