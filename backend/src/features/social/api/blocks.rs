use diesel::PgConnection;

use super::dto::blocks::{BlockRequestBody, BlockResponse, ListBlocksResponse};
use super::{relationships, SocialApi};
use crate::errors::AppError;
use crate::features::identity::{authentication::Principal, users::build_member_summary_map};

impl SocialApi {
    pub fn get_blocks(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
    ) -> Result<ListBlocksResponse, AppError> {
        let uid = self.require_read(conn, principal)?;
        let blocks = relationships::list_blocks_with_since(conn, uid)?;
        let uids: Vec<i32> = blocks.iter().map(|(uid, _)| *uid).collect();
        let mut summaries = build_member_summary_map(conn, &self.avatars, &uids)?;
        let blocks = blocks
            .into_iter()
            .filter_map(|(uid, since)| {
                summaries
                    .remove(&uid)
                    .map(|user| BlockResponse { user, since })
            })
            .collect();

        Ok(ListBlocksResponse { blocks })
    }

    pub fn block_user(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        body: BlockRequestBody,
    ) -> Result<(), AppError> {
        let uid = self.require_write(conn, principal)?;
        relationships::block_user(conn, uid, body.uid)?;
        self.pair_policy_changed(conn, uid, body.uid)
    }

    pub fn unblock_user(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        other: i32,
    ) -> Result<(), AppError> {
        let uid = self.require_write(conn, principal)?;
        let removed = relationships::unblock_user(conn, uid, other)?;
        if !removed {
            return Err(AppError::NotFound("Block not found"));
        }

        self.pair_policy_changed(conn, uid, other)
    }
}
