use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Position {
    pub e: Uuid,
    pub u: i32,
    pub c: i64,
    pub h: i64,
    pub f: [u8; 16],
}

#[cfg(test)]
mod tests;
