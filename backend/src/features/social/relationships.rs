//! Canonical friendship, block and request queries, including write guards shared by chats and messages.

use std::collections::HashMap;

use chrono::Utc;
use diesel::prelude::*;

use super::policy;
use crate::errors::AppError;
use crate::features::identity::user;
use crate::models::{
    FriendAddVerificationMode, FriendPresenceOverride, FriendReadReceiptOverride, FriendRequest,
    FriendRequestStatus, GroupJoinReason, GroupKind, GroupRole, GroupVisibility, NewBlock,
    NewFriendRequest, NewFriendship, NewGroup, NewGroupMembership, NewUserExtra,
    PresenceVisibility, ReadReceiptVisibility,
};
use crate::schema::{blocks, friend_requests, friendships, group_membership, groups, user_extra};

#[cfg(test)]
mod tests;

const UNRESOLVED_FRIEND_REQUEST_STATUSES: [FriendRequestStatus; 2] =
    [FriendRequestStatus::Pending, FriendRequestStatus::Archived];

/// Return the pair as `(min, max)` so each relationship is stored once.
fn canonical_pair(a: i32, b: i32) -> (i32, i32) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}

/// Relationship facts for `uid` against many peers, keyed by peer uid.
#[derive(Default)]
pub struct PeerRelationship {
    pub friends_since: Option<chrono::DateTime<Utc>>,
    pub dm_chat_id: Option<i64>,
    pub blocking: bool,
    pub blocked_by: bool,
    /// The caller's override for sharing presence with this peer.
    pub shares_presence: Option<bool>,
    /// This peer's override for sharing presence with the caller.
    pub peer_shares_presence: Option<bool>,
    /// `(id, uid_is_sender, created_at)`.
    pub pending_request: Option<(i64, bool, chrono::DateTime<Utc>)>,
}

impl PeerRelationship {
    pub fn can_dm(&self) -> bool {
        policy::derive_can_dm(self.friends_since.is_some(), self.blocking, self.blocked_by)
    }
}

/// Load relationship facts for `uid` against `peers`.
///
/// Pair queries are split into their canonical halves so every lookup uses an
/// existing index's leading column.
pub fn peer_relationships(
    conn: &mut PgConnection,
    uid: i32,
    peers: &[i32],
) -> QueryResult<HashMap<i32, PeerRelationship>> {
    let greater: Vec<i32> = peers.iter().copied().filter(|peer| *peer > uid).collect();
    let lesser: Vec<i32> = peers.iter().copied().filter(|peer| *peer < uid).collect();
    let mut relationships = peers
        .iter()
        .copied()
        .map(|peer| (peer, PeerRelationship::default()))
        .collect::<HashMap<_, _>>();

    if !greater.is_empty() {
        for (peer, created_at, shares_presence, peer_shares_presence) in friendships::table
            .filter(
                friendships::uid1
                    .eq(uid)
                    .and(friendships::uid2.eq_any(&greater)),
            )
            .select((
                friendships::uid2,
                friendships::created_at,
                friendships::uid1_shares_presence,
                friendships::uid2_shares_presence,
            ))
            .load::<(i32, chrono::DateTime<Utc>, Option<bool>, Option<bool>)>(conn)?
        {
            let relationship = relationships.entry(peer).or_default();
            let (shares_presence, peer_shares_presence) =
                directional_presence_overrides(true, shares_presence, peer_shares_presence);
            relationship.friends_since = Some(created_at);
            relationship.shares_presence = shares_presence;
            relationship.peer_shares_presence = peer_shares_presence;
        }

        for (peer, chat_id) in groups::table
            .filter(
                groups::kind
                    .eq(GroupKind::Dm)
                    .and(groups::dm_uid1.eq(uid))
                    .and(groups::dm_uid2.eq_any(&greater)),
            )
            .select((groups::dm_uid2, groups::id))
            .load::<(Option<i32>, i64)>(conn)?
        {
            if let Some(peer) = peer {
                relationships.entry(peer).or_default().dm_chat_id = Some(chat_id);
            }
        }
    }

    if !lesser.is_empty() {
        for (peer, created_at, peer_shares_presence, shares_presence) in friendships::table
            .filter(
                friendships::uid2
                    .eq(uid)
                    .and(friendships::uid1.eq_any(&lesser)),
            )
            .select((
                friendships::uid1,
                friendships::created_at,
                friendships::uid1_shares_presence,
                friendships::uid2_shares_presence,
            ))
            .load::<(i32, chrono::DateTime<Utc>, Option<bool>, Option<bool>)>(conn)?
        {
            let relationship = relationships.entry(peer).or_default();
            let (shares_presence, peer_shares_presence) =
                directional_presence_overrides(false, peer_shares_presence, shares_presence);
            relationship.friends_since = Some(created_at);
            relationship.shares_presence = shares_presence;
            relationship.peer_shares_presence = peer_shares_presence;
        }

        for (peer, chat_id) in groups::table
            .filter(
                groups::kind
                    .eq(GroupKind::Dm)
                    .and(groups::dm_uid2.eq(uid))
                    .and(groups::dm_uid1.eq_any(&lesser)),
            )
            .select((groups::dm_uid1, groups::id))
            .load::<(Option<i32>, i64)>(conn)?
        {
            if let Some(peer) = peer {
                relationships.entry(peer).or_default().dm_chat_id = Some(chat_id);
            }
        }
    }

    for peer in blocks::table
        .filter(
            blocks::blocker_uid
                .eq(uid)
                .and(blocks::blocked_uid.eq_any(peers)),
        )
        .select(blocks::blocked_uid)
        .load::<i32>(conn)?
    {
        relationships.entry(peer).or_default().blocking = true;
    }

    for peer in blocks::table
        .filter(
            blocks::blocked_uid
                .eq(uid)
                .and(blocks::blocker_uid.eq_any(peers)),
        )
        .select(blocks::blocker_uid)
        .load::<i32>(conn)?
    {
        relationships.entry(peer).or_default().blocked_by = true;
    }

    for (peer, id, created_at) in friend_requests::table
        .filter(
            friend_requests::status
                .eq_any(UNRESOLVED_FRIEND_REQUEST_STATUSES)
                .and(friend_requests::from_uid.eq(uid))
                .and(friend_requests::to_uid.eq_any(peers)),
        )
        .select((
            friend_requests::to_uid,
            friend_requests::id,
            friend_requests::created_at,
        ))
        .load::<(i32, i64, chrono::DateTime<Utc>)>(conn)?
    {
        relationships.entry(peer).or_default().pending_request = Some((id, true, created_at));
    }

    for (peer, id, created_at) in friend_requests::table
        .filter(
            friend_requests::status
                .eq_any(UNRESOLVED_FRIEND_REQUEST_STATUSES)
                .and(friend_requests::to_uid.eq(uid))
                .and(friend_requests::from_uid.eq_any(peers)),
        )
        .select((
            friend_requests::from_uid,
            friend_requests::id,
            friend_requests::created_at,
        ))
        .load::<(i32, i64, chrono::DateTime<Utc>)>(conn)?
    {
        relationships.entry(peer).or_default().pending_request = Some((id, false, created_at));
    }

    Ok(relationships)
}

pub fn are_mutual_friends(conn: &mut PgConnection, a: i32, b: i32) -> QueryResult<bool> {
    let (u1, u2) = canonical_pair(a, b);
    let count = friendships::table
        .filter(friendships::uid1.eq(u1).and(friendships::uid2.eq(u2)))
        .count()
        .get_result::<i64>(conn)?;
    Ok(count > 0)
}

pub fn is_blocked_either_direction(conn: &mut PgConnection, a: i32, b: i32) -> QueryResult<bool> {
    let count = blocks::table
        .filter(
            blocks::blocker_uid
                .eq(a)
                .and(blocks::blocked_uid.eq(b))
                .or(blocks::blocker_uid.eq(b).and(blocks::blocked_uid.eq(a))),
        )
        .count()
        .get_result::<i64>(conn)?;
    Ok(count > 0)
}

/// An unresolved friend request between the pair, in either direction.
fn find_unresolved_request_between(
    conn: &mut PgConnection,
    a: i32,
    b: i32,
) -> QueryResult<Option<FriendRequest>> {
    let (u1, u2) = canonical_pair(a, b);
    friend_requests::table
        .filter(
            friend_requests::status
                .eq_any(UNRESOLVED_FRIEND_REQUEST_STATUSES)
                .and(
                    friend_requests::from_uid
                        .eq(u1)
                        .and(friend_requests::to_uid.eq(u2))
                        .or(friend_requests::from_uid
                            .eq(u2)
                            .and(friend_requests::to_uid.eq(u1))),
                ),
        )
        .select(FriendRequest::as_select())
        .first::<FriendRequest>(conn)
        .optional()
}

/// Domain failures when a direct-message send is no longer permitted.
#[derive(Debug)]
pub enum DmSendAuthorizationError {
    CannotMessageSelf,
    FriendshipRequired,
    Blocked,
    Database(diesel::result::Error),
}

impl From<diesel::result::Error> for DmSendAuthorizationError {
    fn from(error: diesel::result::Error) -> Self {
        Self::Database(error)
    }
}

impl From<DmSendAuthorizationError> for AppError {
    fn from(error: DmSendAuthorizationError) -> Self {
        match error {
            DmSendAuthorizationError::CannotMessageSelf => {
                AppError::BadRequest("Cannot send a message to yourself")
            }
            DmSendAuthorizationError::FriendshipRequired => {
                AppError::Forbidden("You can only direct-message mutual friends")
            }
            DmSendAuthorizationError::Blocked => {
                AppError::Forbidden("Cannot direct-message this user")
            }
            DmSendAuthorizationError::Database(error) => AppError::from(error),
        }
    }
}

pub fn group_chat_write_is_restricted(
    conn: &mut PgConnection,
    uid: i32,
    restricted_user_group_ids: &[i32],
) -> QueryResult<bool> {
    if restricted_user_group_ids.is_empty() {
        return Ok(false);
    }
    let group_id = user::lookup_discuz_group_id(conn, uid)?;
    Ok(discuz_group_write_is_restricted(
        group_id,
        restricted_user_group_ids,
    ))
}

pub fn discuz_group_write_is_restricted(
    group_id: Option<i32>,
    restricted_user_group_ids: &[i32],
) -> bool {
    group_id.is_some_and(|id| restricted_user_group_ids.contains(&id))
}

/// Gate member-initiated edits, deletions, and reactions.
/// Membership is the caller's responsibility.
pub fn require_chat_writable(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
    restricted_user_group_ids: &[i32],
) -> Result<(), AppError> {
    let (kind, dm_uid1, dm_uid2) = groups::table
        .filter(groups::id.eq(chat_id))
        .select((groups::kind, groups::dm_uid1, groups::dm_uid2))
        .first::<(GroupKind, Option<i32>, Option<i32>)>(conn)?;
    if kind == GroupKind::Dm {
        return require_dm_chat_writable(conn, uid, dm_uid1, dm_uid2);
    }
    if group_chat_write_is_restricted(conn, uid, restricted_user_group_ids)? {
        return Err(AppError::GroupChatWriteRestricted);
    }
    Ok(())
}

/// A DM whose friendship has ended (unfriended or blocked either way) keeps its
/// history readable but accepts no further member-initiated writes: pins,
/// edits, deletions, and reactions, in addition to the message sends already
/// blocked by `check_can_dm`. System messages still go through.
///
/// The two causes return distinct messages so users can tell a block apart
/// from an ended friendship.
pub fn require_dm_chat_writable(
    conn: &mut PgConnection,
    uid: i32,
    dm_uid1: Option<i32>,
    dm_uid2: Option<i32>,
) -> Result<(), AppError> {
    let peer = match (dm_uid1, dm_uid2) {
        (Some(uid1), Some(uid2)) if uid1 == uid => uid2,
        (Some(uid1), Some(uid2)) if uid2 == uid => uid1,
        _ => return Err(AppError::Forbidden("Not a participant of this chat")),
    };
    if is_blocked_either_direction(conn, uid, peer)? {
        return Err(AppError::Forbidden(
            "This chat is read-only because a block is in place",
        ));
    }
    if !are_mutual_friends(conn, uid, peer)? {
        return Err(AppError::Forbidden(
            "This chat is read-only because the friendship has ended",
        ));
    }
    Ok(())
}

/// Authorize sending a direct message to `peer`.
pub fn check_can_dm(
    conn: &mut PgConnection,
    sender: i32,
    peer: i32,
) -> Result<(), DmSendAuthorizationError> {
    if sender == peer {
        return Err(DmSendAuthorizationError::CannotMessageSelf);
    }
    if !are_mutual_friends(conn, sender, peer)? {
        return Err(DmSendAuthorizationError::FriendshipRequired);
    }
    if is_blocked_either_direction(conn, sender, peer)? {
        return Err(DmSendAuthorizationError::Blocked);
    }
    Ok(())
}

/// Create the canonical DM group for an accepted friendship, or find the
/// existing one when the pair re-friends (unfriending deletes only the
/// friendship row, not the DM). Called from the friendship-acceptance
/// transaction, so a committed friendship always has its DM group. `id` is
/// generated before entering the transaction because ID generation is
/// asynchronous.
///
/// Returns the DM chat id and kind whether freshly created or reused, so callers
/// can classify and announce the (re-)friendship in it.
fn create_dm_for_friendship(
    conn: &mut PgConnection,
    id: i64,
    user_a: i32,
    user_b: i32,
    now: chrono::DateTime<Utc>,
) -> Result<(i64, GroupKind), AppError> {
    let (u1, u2) = canonical_pair(user_a, user_b);
    let pair_filter = groups::kind
        .eq(GroupKind::Dm)
        .and(groups::dm_uid1.eq(u1))
        .and(groups::dm_uid2.eq(u2));
    let profiles = user::lookup_user_profiles(conn, &[u1, u2])?;
    let username_a = profiles
        .get(&u1)
        .and_then(|profile| profile.username.as_deref())
        .ok_or(AppError::Internal("DM participant username missing"))?;
    let username_b = profiles
        .get(&u2)
        .and_then(|profile| profile.username.as_deref())
        .ok_or(AppError::Internal("DM participant username missing"))?;
    let name = format!("{username_a} - {username_b}");

    let inserted = diesel::insert_into(groups::table)
        .values(&NewGroup {
            id,
            name,
            description: None,
            avatar_image_id: None,
            created_at: now,
            visibility: GroupVisibility::Private,
            kind: GroupKind::Dm,
            dm_uid1: Some(u1),
            dm_uid2: Some(u2),
        })
        .on_conflict_do_nothing()
        .returning((groups::id, groups::kind))
        .get_result::<(i64, GroupKind)>(conn)
        .optional()?;
    let Some(inserted) = inserted else {
        return groups::table
            .filter(pair_filter)
            .select((groups::id, groups::kind))
            .first::<(i64, GroupKind)>(conn)
            .map_err(|_| AppError::Internal("Concurrent DM disappeared"));
    };

    diesel::insert_into(group_membership::table)
        .values(&[
            NewGroupMembership {
                chat_id: id,
                uid: user_a,
                role: GroupRole::Member,
                joined_at: now,
                join_reason: GroupJoinReason::Creator,
                join_reason_extra: None,
                last_read_message_id: None,
            },
            NewGroupMembership {
                chat_id: id,
                uid: user_b,
                role: GroupRole::Member,
                joined_at: now,
                join_reason: GroupJoinReason::DirectInvite,
                join_reason_extra: None,
                last_read_message_id: None,
            },
        ])
        .execute(conn)?;
    Ok(inserted)
}

/// Join the configured Discuz schema directly to avoid loading full profiles.
/// The schema name is dynamic, so this join cannot use a static Diesel table.
pub(super) fn external_friends(
    conn: &mut PgConnection,
    uid: i32,
) -> QueryResult<Vec<super::dto::friends::ExternalFriend>> {
    let schema = user::quoted_discuz_schema(conn);
    let mut friends = diesel::sql_query(format!(
        "SELECT peer.uid, peer.username
         FROM friendships f
         JOIN {schema}.common_member peer
           ON peer.uid = CASE WHEN f.uid1 = $1 THEN f.uid2 ELSE f.uid1 END
         WHERE (f.uid1 = $1 OR f.uid2 = $1)
           AND EXISTS (SELECT 1 FROM {schema}.common_member WHERE uid = $1)
         ORDER BY f.created_at DESC, peer.uid"
    ))
    .bind::<diesel::sql_types::Integer, _>(uid)
    .load::<super::dto::friends::ExternalFriend>(conn)?;
    for friend in &mut friends {
        friend.username.truncate(friend.username.trim_end().len());
    }
    Ok(friends)
}

/// A user's friends with the friendship creation time (unordered).
pub fn list_friends_with_since(
    conn: &mut PgConnection,
    uid: i32,
) -> QueryResult<Vec<(i32, chrono::DateTime<Utc>)>> {
    let rows = friendships::table
        .filter(friendships::uid1.eq(uid).or(friendships::uid2.eq(uid)))
        .select((
            friendships::uid1,
            friendships::uid2,
            friendships::created_at,
        ))
        .load::<(i32, i32, chrono::DateTime<Utc>)>(conn)?;
    Ok(rows
        .into_iter()
        .map(|(u1, u2, since)| (if u1 == uid { u2 } else { u1 }, since))
        .collect())
}

/// UIDs the user has blocked with the block time, newest first.
pub fn list_blocks_with_since(
    conn: &mut PgConnection,
    blocker: i32,
) -> QueryResult<Vec<(i32, chrono::DateTime<Utc>)>> {
    blocks::table
        .filter(blocks::blocker_uid.eq(blocker))
        .order(blocks::created_at.desc())
        .select((blocks::blocked_uid, blocks::created_at))
        .load::<(i32, chrono::DateTime<Utc>)>(conn)
}

/// Remove the friendship between two users. Returns `true` if a row was deleted.
pub fn remove_friendship(conn: &mut PgConnection, a: i32, b: i32) -> QueryResult<bool> {
    let (u1, u2) = canonical_pair(a, b);

    let affected = diesel::delete(
        friendships::table.filter(friendships::uid1.eq(u1).and(friendships::uid2.eq(u2))),
    )
    .execute(conn)?;
    Ok(affected > 0)
}
/// Read the caller-owned presence override for an existing friendship.
pub fn get_friend_presence_settings(
    conn: &mut PgConnection,
    uid: i32,
    peer_uid: i32,
) -> Result<FriendPresenceOverride, AppError> {
    let (uid1, uid2) = canonical_pair(uid, peer_uid);
    let shares_presence = if uid == uid1 {
        friendships::table
            .filter(friendships::uid1.eq(uid1).and(friendships::uid2.eq(uid2)))
            .select(friendships::uid1_shares_presence)
            .first::<Option<bool>>(conn)
            .optional()?
    } else {
        friendships::table
            .filter(friendships::uid1.eq(uid1).and(friendships::uid2.eq(uid2)))
            .select(friendships::uid2_shares_presence)
            .first::<Option<bool>>(conn)
            .optional()?
    }
    .ok_or(AppError::NotFound("Friendship not found"))?;
    Ok(friend_presence_override_from_db(shares_presence))
}

/// Update the caller-owned presence override for an existing friendship.
pub fn update_friend_presence_settings(
    conn: &mut PgConnection,
    uid: i32,
    peer_uid: i32,
    override_value: FriendPresenceOverride,
) -> Result<FriendPresenceOverride, AppError> {
    let (uid1, uid2) = canonical_pair(uid, peer_uid);
    let filter = friendships::uid1.eq(uid1).and(friendships::uid2.eq(uid2));
    let shares_presence = friend_presence_override_to_db(override_value);
    let affected = if uid == uid1 {
        diesel::update(friendships::table.filter(filter))
            .set(friendships::uid1_shares_presence.eq(shares_presence))
            .execute(conn)?
    } else {
        diesel::update(friendships::table.filter(filter))
            .set(friendships::uid2_shares_presence.eq(shares_presence))
            .execute(conn)?
    };
    if affected == 0 {
        return Err(AppError::NotFound("Friendship not found"));
    }
    Ok(override_value)
}

/// Get a user's global presence policy. Users without activity rows retain the
/// historical default of sharing with everyone.
pub fn get_presence_settings(
    conn: &mut PgConnection,
    uid: i32,
) -> Result<PresenceVisibility, AppError> {
    Ok(user_extra::table
        .filter(user_extra::uid.eq(uid))
        .select(user_extra::presence_visibility)
        .first(conn)
        .optional()?
        .unwrap_or(PresenceVisibility::Everyone))
}

/// Persist a user's global presence policy without clobbering other app-owned settings.
pub fn update_presence_settings(
    conn: &mut PgConnection,
    uid: i32,
    visibility: PresenceVisibility,
) -> Result<PresenceVisibility, AppError> {
    let now = Utc::now().naive_utc();
    diesel::insert_into(user_extra::table)
        .values(NewUserExtra {
            presence_visibility: visibility,
            ..NewUserExtra::new(uid, now)
        })
        .on_conflict(user_extra::uid)
        .do_update()
        .set(user_extra::presence_visibility.eq(visibility))
        .returning(user_extra::presence_visibility)
        .get_result(conn)
        .map_err(AppError::from)
}

/// Get a user's global read-receipt policy. Users without activity rows retain
/// the default of sharing with friends.
pub fn get_read_receipt_settings(
    conn: &mut PgConnection,
    uid: i32,
) -> Result<ReadReceiptVisibility, AppError> {
    Ok(user_extra::table
        .filter(user_extra::uid.eq(uid))
        .select(user_extra::read_receipt_visibility)
        .first(conn)
        .optional()?
        .unwrap_or(ReadReceiptVisibility::Friends))
}

/// Persist a user's global read-receipt policy without touching unrelated
/// app-owned settings.
pub fn update_read_receipt_settings(
    conn: &mut PgConnection,
    uid: i32,
    visibility: ReadReceiptVisibility,
) -> Result<ReadReceiptVisibility, AppError> {
    let now = Utc::now().naive_utc();
    diesel::insert_into(user_extra::table)
        .values(NewUserExtra::new(uid, now))
        .on_conflict(user_extra::uid)
        .do_update()
        .set(user_extra::read_receipt_visibility.eq(visibility))
        .returning(user_extra::read_receipt_visibility)
        .get_result(conn)
        .map_err(AppError::from)
}

/// Read the caller-owned read-receipt override for an existing friendship.
pub fn get_friend_read_receipt_settings(
    conn: &mut PgConnection,
    uid: i32,
    peer_uid: i32,
) -> Result<FriendReadReceiptOverride, AppError> {
    let (uid1, uid2) = canonical_pair(uid, peer_uid);
    let shares_read_receipts = if uid == uid1 {
        friendships::table
            .filter(friendships::uid1.eq(uid1).and(friendships::uid2.eq(uid2)))
            .select(friendships::uid1_shares_read_receipts)
            .first::<Option<bool>>(conn)
            .optional()?
    } else {
        friendships::table
            .filter(friendships::uid1.eq(uid1).and(friendships::uid2.eq(uid2)))
            .select(friendships::uid2_shares_read_receipts)
            .first::<Option<bool>>(conn)
            .optional()?
    }
    .ok_or(AppError::NotFound("Friendship not found"))?;
    Ok(friend_read_receipt_override_from_db(shares_read_receipts))
}

/// Update the caller-owned read-receipt override for an existing friendship.
pub fn update_friend_read_receipt_settings(
    conn: &mut PgConnection,
    uid: i32,
    peer_uid: i32,
    override_value: FriendReadReceiptOverride,
) -> Result<FriendReadReceiptOverride, AppError> {
    let (uid1, uid2) = canonical_pair(uid, peer_uid);
    let filter = friendships::uid1.eq(uid1).and(friendships::uid2.eq(uid2));
    let shares_read_receipts = friend_read_receipt_override_to_db(override_value);
    let affected = if uid == uid1 {
        diesel::update(friendships::table.filter(filter))
            .set(friendships::uid1_shares_read_receipts.eq(shares_read_receipts))
            .execute(conn)?
    } else {
        diesel::update(friendships::table.filter(filter))
            .set(friendships::uid2_shares_read_receipts.eq(shares_read_receipts))
            .execute(conn)?
    };
    if affected == 0 {
        return Err(AppError::NotFound("Friendship not found"));
    }
    Ok(override_value)
}

pub fn friend_presence_override_from_db(value: Option<bool>) -> FriendPresenceOverride {
    match value {
        None => FriendPresenceOverride::Inherit,
        Some(true) => FriendPresenceOverride::Share,
        Some(false) => FriendPresenceOverride::Hide,
    }
}

pub fn friend_presence_override_to_db(value: FriendPresenceOverride) -> Option<bool> {
    match value {
        FriendPresenceOverride::Inherit => None,
        FriendPresenceOverride::Share => Some(true),
        FriendPresenceOverride::Hide => Some(false),
    }
}

pub fn friend_read_receipt_override_from_db(value: Option<bool>) -> FriendReadReceiptOverride {
    match value {
        None => FriendReadReceiptOverride::Inherit,
        Some(true) => FriendReadReceiptOverride::Share,
        Some(false) => FriendReadReceiptOverride::Hide,
    }
}

pub fn friend_read_receipt_override_to_db(value: FriendReadReceiptOverride) -> Option<bool> {
    match value {
        FriendReadReceiptOverride::Inherit => None,
        FriendReadReceiptOverride::Share => Some(true),
        FriendReadReceiptOverride::Hide => Some(false),
    }
}

fn directional_presence_overrides(
    viewer_is_uid1: bool,
    uid1_shares_presence: Option<bool>,
    uid2_shares_presence: Option<bool>,
) -> (Option<bool>, Option<bool>) {
    if viewer_is_uid1 {
        (uid1_shares_presence, uid2_shares_presence)
    } else {
        (uid2_shares_presence, uid1_shares_presence)
    }
}

/// Create a friendship row for `(a, b)` (idempotent).
fn insert_friendship(
    conn: &mut PgConnection,
    a: i32,
    b: i32,
    initiated_by: i32,
    now: chrono::DateTime<Utc>,
) -> QueryResult<()> {
    let (u1, u2) = canonical_pair(a, b);
    diesel::insert_into(friendships::table)
        .values(&NewFriendship {
            uid1: u1,
            uid2: u2,
            initiated_by,
            created_at: now,
            uid1_shares_presence: None,
            uid2_shares_presence: None,
        })
        .on_conflict((friendships::uid1, friendships::uid2))
        .do_nothing()
        .execute(conn)?;
    Ok(())
}

/// A user's friend-acceptance settings. No `user_extra` row means the default (`RequireApproval`).
pub fn get_friend_settings(
    conn: &mut PgConnection,
    uid: i32,
) -> Result<(FriendAddVerificationMode, Option<String>), AppError> {
    let row = user_extra::table
        .filter(user_extra::uid.eq(uid))
        .select((
            user_extra::verification_mode,
            user_extra::verification_question,
        ))
        .first::<(FriendAddVerificationMode, Option<String>)>(conn)
        .optional()?;
    match row {
        Some((mode, question)) => Ok((mode, question)),
        None => Ok((FriendAddVerificationMode::RequireApproval, None)),
    }
}

/// Upsert a user's friend-acceptance settings, validating mode/question consistency.
/// Settings live on the `user_extra` row; the upsert only touches the two
/// verification columns on conflict so it never clobbers the analytics/sticker
/// columns. A brand-new row (user never triggered client tracking) is seeded with
/// neutral defaults for those NOT NULL columns.
pub fn upsert_friend_settings(
    conn: &mut PgConnection,
    uid: i32,
    mode: FriendAddVerificationMode,
    question: Option<String>,
) -> Result<(FriendAddVerificationMode, Option<String>), AppError> {
    let trimmed_question = policy::normalize_question(mode, question)?;
    let now = Utc::now().naive_utc();
    let row = NewUserExtra {
        verification_mode: mode,
        verification_question: trimmed_question,
        ..NewUserExtra::new(uid, now)
    };
    let result = diesel::insert_into(user_extra::table)
        .values(&row)
        .on_conflict(user_extra::uid)
        .do_update()
        .set((
            user_extra::verification_mode.eq(mode),
            user_extra::verification_question.eq(row.verification_question.as_deref()),
        ))
        .returning((
            user_extra::verification_mode,
            user_extra::verification_question,
        ))
        .get_result::<(FriendAddVerificationMode, Option<String>)>(conn)?;
    Ok(result)
}

pub(super) enum RequestOutcome {
    Pending(FriendRequest),
    Accepted {
        request: FriendRequest,
        dm: (i64, GroupKind),
    },
}

pub(super) fn create_request(
    conn: &mut PgConnection,
    from: i32,
    to: i32,
    message: Option<String>,
    request_id: i64,
    dm_group_id: i64,
) -> Result<RequestOutcome, AppError> {
    conn.transaction(|conn| {
        // Accepted requests bypass the partial unique index for pending pairs.
        // Serialize both directions before checking for a friendship or a reverse request.
        let (low, high) = canonical_pair(from, to);
        diesel::sql_query("SELECT pg_advisory_xact_lock($1, $2)")
            .bind::<diesel::sql_types::Integer, _>(low)
            .bind::<diesel::sql_types::Integer, _>(high)
            .execute(conn)?;
        if is_blocked_either_direction(conn, from, to)? {
            return Err(AppError::Forbidden(
                "Cannot send a friend request to a blocked user",
            ));
        }
        if are_mutual_friends(conn, from, to)? {
            return Err(AppError::Conflict("Already friends"));
        }
        let now = Utc::now();
        let request = if let Some(existing) = find_unresolved_request_between(conn, from, to)? {
            if existing.from_uid == from {
                return Err(AppError::Conflict("Friend request already pending"));
            }
            diesel::update(
                friend_requests::table
                    .find(existing.id)
                    .filter(friend_requests::status.eq_any(UNRESOLVED_FRIEND_REQUEST_STATUSES)),
            )
            .set((
                friend_requests::status.eq(FriendRequestStatus::Accepted),
                friend_requests::decided_at.eq(now),
            ))
            .returning(FriendRequest::as_returning())
            .get_result(conn)
            .optional()?
            .ok_or(AppError::Conflict("Friend request is no longer pending"))?
        } else {
            let (mode, target_question) = get_friend_settings(conn, to)?;
            let (message, question) =
                policy::normalize_request_message(mode, message, target_question)?;
            let auto_accept = mode == FriendAddVerificationMode::AutoAccept;
            let request = diesel::insert_into(friend_requests::table)
                .values(NewFriendRequest {
                    id: request_id,
                    from_uid: from,
                    to_uid: to,
                    status: if auto_accept {
                        FriendRequestStatus::Accepted
                    } else {
                        FriendRequestStatus::Pending
                    },
                    created_at: now,
                    decided_at: auto_accept.then_some(now),
                    message,
                    question,
                })
                .returning(FriendRequest::as_returning())
                .get_result(conn)?;
            if !auto_accept {
                return Ok(RequestOutcome::Pending(request));
            }
            request
        };
        insert_friendship(conn, from, to, from, now)?;
        let dm = create_dm_for_friendship(conn, dm_group_id, from, to, now)?;
        Ok(RequestOutcome::Accepted { request, dm })
    })
}

pub(super) enum Resolution {
    Accepted {
        request: FriendRequest,
        chat_id: i64,
        chat_kind: GroupKind,
    },
    Rejected(FriendRequest),
    /// The request was dismissed, but an existing friendship was left intact.
    RejectedWhileFriends(FriendRequest),
}

/// Only the recipient can claim an unresolved request. Accepting it must create
/// the friendship and its DM in the same transaction as the status change.
pub(super) fn resolve_friend_request(
    conn: &mut PgConnection,
    resolver_uid: i32,
    request_id: i64,
    dm_group_id: Option<i64>,
) -> Result<Resolution, AppError> {
    let now = Utc::now();
    conn.transaction(|conn| {
        let new_status = if dm_group_id.is_some() {
            FriendRequestStatus::Accepted
        } else {
            FriendRequestStatus::Rejected
        };
        let request = diesel::update(
            friend_requests::table
                .filter(friend_requests::id.eq(request_id))
                .filter(friend_requests::to_uid.eq(resolver_uid))
                .filter(friend_requests::status.eq_any(UNRESOLVED_FRIEND_REQUEST_STATUSES)),
        )
        .set((
            friend_requests::status.eq(new_status),
            friend_requests::decided_at.eq(now),
        ))
        .returning(FriendRequest::as_returning())
        .get_result::<FriendRequest>(conn)
        .optional()?;

        let Some(request) = request else {
            let existing_recipient = friend_requests::table
                .filter(friend_requests::id.eq(request_id))
                .select(friend_requests::to_uid)
                .first::<i32>(conn)
                .optional()?;
            return match existing_recipient {
                None => Err(AppError::NotFound("Friend request not found")),
                Some(to_uid) if to_uid != resolver_uid => Err(AppError::Forbidden(
                    "Only the recipient can respond to this friend request",
                )),
                Some(_) => Err(AppError::Conflict("Friend request is no longer pending")),
            };
        };

        if let Some(dm_group_id) = dm_group_id {
            insert_friendship(
                conn,
                request.from_uid,
                request.to_uid,
                request.from_uid,
                now,
            )?;
            let (chat_id, chat_kind) =
                create_dm_for_friendship(conn, dm_group_id, request.from_uid, request.to_uid, now)?;
            return Ok(Resolution::Accepted {
                request,
                chat_id,
                chat_kind,
            });
        }
        if are_mutual_friends(conn, request.from_uid, request.to_uid)? {
            return Ok(Resolution::RejectedWhileFriends(request));
        }
        Ok(Resolution::Rejected(request))
    })
}

pub fn archive_friend_request(
    conn: &mut PgConnection,
    uid: i32,
    request_id: i64,
) -> Result<(), AppError> {
    let affected = diesel::update(
        friend_requests::table
            .filter(friend_requests::id.eq(request_id))
            .filter(friend_requests::to_uid.eq(uid))
            .filter(friend_requests::status.eq(FriendRequestStatus::Pending)),
    )
    .set(friend_requests::status.eq(FriendRequestStatus::Archived))
    .execute(conn)?;
    if affected == 0 {
        return Err(AppError::NotFound("Pending friend request not found"));
    }
    Ok(())
}

/// List incoming friend requests, optionally filtered by archive state, newest first.
fn list_incoming_request_history(
    conn: &mut PgConnection,
    uid: i32,
    archived: Option<bool>,
) -> QueryResult<Vec<FriendRequest>> {
    let mut query = friend_requests::table
        .filter(friend_requests::to_uid.eq(uid))
        .into_boxed();
    match archived {
        Some(false) => {
            query = query.filter(friend_requests::status.eq(FriendRequestStatus::Pending));
        }
        Some(true) => {
            query = query.filter(friend_requests::status.ne(FriendRequestStatus::Pending));
        }
        None => {}
    }
    query
        .order((
            friend_requests::created_at.desc(),
            friend_requests::id.desc(),
        ))
        .select(FriendRequest::as_select())
        .load::<FriendRequest>(conn)
}

/// List outgoing requests, all of which belong to the sender's archived view.
fn list_outgoing_request_history(
    conn: &mut PgConnection,
    uid: i32,
    archived: Option<bool>,
) -> QueryResult<Vec<FriendRequest>> {
    if archived == Some(false) {
        return Ok(Vec::new());
    }
    friend_requests::table
        .filter(friend_requests::from_uid.eq(uid))
        .order((
            friend_requests::created_at.desc(),
            friend_requests::id.desc(),
        ))
        .select(FriendRequest::as_select())
        .load::<FriendRequest>(conn)
}

/// Newest-first merge of both history directions, ties broken by descending id.
fn merge_request_history(
    incoming: Vec<FriendRequest>,
    outgoing: Vec<FriendRequest>,
) -> Vec<FriendRequest> {
    let mut merged = incoming;
    merged.extend(outgoing);
    merged.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
    merged
}

/// Friend requests involving `uid`, optionally filtered by archive state, newest first.
pub fn list_friend_request_history(
    conn: &mut PgConnection,
    uid: i32,
    archived: Option<bool>,
) -> QueryResult<Vec<FriendRequest>> {
    let incoming = list_incoming_request_history(conn, uid, archived)?;
    let outgoing = list_outgoing_request_history(conn, uid, archived)?;
    Ok(merge_request_history(incoming, outgoing))
}

/// Number of pending friend requests directed at `uid`; drives the request badge.
pub fn count_pending_incoming_requests(conn: &mut PgConnection, uid: i32) -> QueryResult<i64> {
    friend_requests::table
        .filter(
            friend_requests::to_uid
                .eq(uid)
                .and(friend_requests::status.eq(FriendRequestStatus::Pending)),
        )
        .count()
        .get_result(conn)
}

/// Block a user. Idempotent. Blocking only gates communication: it preserves
/// existing friendships and pending friend requests.
pub fn block_user(conn: &mut PgConnection, blocker: i32, blocked: i32) -> Result<(), AppError> {
    if blocker == blocked {
        return Err(AppError::BadRequest("Cannot block yourself"));
    }
    let now = Utc::now();
    diesel::insert_into(blocks::table)
        .values(&NewBlock {
            blocker_uid: blocker,
            blocked_uid: blocked,
            created_at: now,
        })
        .on_conflict((blocks::blocker_uid, blocks::blocked_uid))
        .do_nothing()
        .execute(conn)?;
    Ok(())
}

/// Unblock a user. Returns `true` if a block was removed.
pub fn unblock_user(conn: &mut PgConnection, blocker: i32, blocked: i32) -> Result<bool, AppError> {
    let affected = diesel::delete(
        blocks::table.filter(
            blocks::blocker_uid
                .eq(blocker)
                .and(blocks::blocked_uid.eq(blocked)),
        ),
    )
    .execute(conn)?;
    Ok(affected > 0)
}
