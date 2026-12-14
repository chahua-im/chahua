use std::collections::HashMap;

use diesel::PgConnection;

use super::avatars::AvatarService;
use super::dto::users::MemberSummary;
use super::user::lookup_user_profiles;
use crate::errors::AppError;

/// Load profiles and avatar URLs in batches, skipping missing accounts.
pub(in crate::features) fn build_member_summary_map(
    conn: &mut PgConnection,
    avatars: &AvatarService,
    uids: &[i32],
) -> Result<HashMap<i32, MemberSummary>, AppError> {
    let profiles = lookup_user_profiles(conn, uids)?;
    let mut avatars = avatars.lookup(uids);

    Ok(uids
        .iter()
        .filter_map(|uid| {
            profiles.get(uid).map(|profile| {
                (
                    *uid,
                    MemberSummary {
                        uid: *uid,
                        username: profile.username.clone(),
                        avatar_url: avatars.remove(uid).flatten(),
                        gender: profile.gender,
                        user_group: profile.user_group.clone(),
                    },
                )
            })
        })
        .collect())
}
