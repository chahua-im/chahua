use diesel::{sql_types::BigInt, QueryableByName};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    features::inbox::dto::{
        conversations::ConversationRef, list_sync::ListSyncResetReason as ResetReason,
    },
    services::sync_cursor::CursorKey,
};

#[derive(
    Debug,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Hash,
    PartialOrd,
    Ord,
    Serialize,
    Deserialize,
    QueryableByName,
)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Key {
    #[diesel(sql_type = BigInt)]
    pub chat_id: i64,
    #[diesel(sql_type = BigInt)]
    pub thread_root_id: i64,
}

impl From<Key> for ConversationRef {
    fn from(key: Key) -> Self {
        Self {
            chat_id: key.chat_id,
            thread_id: (key.thread_root_id != 0).then_some(key.thread_root_id),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Revisions {
    pub shared: i64,
    pub personal: i64,
}

impl Revisions {
    fn contains(self, at: Self) -> bool {
        at.shared <= self.shared && at.personal <= self.personal
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Mode {
    Baseline { last: Option<Key> },
    Delta { upper: Option<Revisions> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Position {
    pub e: Uuid,
    pub u: i32,
    pub at: Revisions,
    pub mode: Mode,
}

/// Authenticate the checkpoint and distinguish invalid, reset, and expired positions.
pub(super) fn validate(
    key: &CursorKey,
    now: Position,
    retained_after: i64,
    reset_after: i64,
    token: Option<&str>,
) -> Result<Position, ResetReason> {
    let from: Position = key
        .decode(token.ok_or(ResetReason::NoBaseline)?)
        .ok_or(ResetReason::InvalidCursor)?;
    if from.u != now.u
        || from.at.shared < 0
        || from.at.personal < 0
        || matches!(from.mode,
        Mode::Baseline { last: Some(last) } if last.chat_id <= 0 || last.thread_root_id < 0)
    {
        return Err(ResetReason::InvalidCursor);
    }
    // A restored database can have a lower head. An authentic same-account
    // token from its former epoch must still identify that reset correctly.
    if from.e != now.e {
        return Err(ResetReason::EpochChanged);
    }
    if !now.at.contains(from.at)
        || matches!(from.mode, Mode::Delta { upper: Some(upper) }
            if !upper.contains(from.at) || !now.at.contains(upper))
    {
        return Err(ResetReason::InvalidCursor);
    }
    if from.at.personal < retained_after {
        return Err(ResetReason::Expired);
    }
    if from.at.personal < reset_after {
        return Err(ResetReason::AccountChanged);
    }
    Ok(from)
}
