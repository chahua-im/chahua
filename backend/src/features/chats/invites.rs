use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgConnection;
use uuid::Uuid;

use super::dto::invites::{InviteResponse, ListInvitesQuery, ListInvitesResponse};
use crate::errors::AppError;
use crate::features::authorization::{Actor, ChatAdmin};
use crate::models::{GroupKind, Invite, InviteType, NewInvite};
use crate::schema::{groups, invites};
use crate::utils::ids;
use crate::utils::ids::IdGen;

const INVITE_CODE_LEN: usize = 10;
const INVITE_CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
pub(super) const INVALID_INVITE_CODE_MESSAGE: &str = "Invalid invite code";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PreviewEligibility {
    Eligible,
    AlreadyMember,
    NotInvited,
    Used,
}

/// Computes redemption rights separately from visibility of an active invite.
fn preview_eligibility(
    conn: &mut PgConnection,
    invite: &Invite,
    uid: i32,
) -> Result<PreviewEligibility, AppError> {
    if super::db::is_member(conn, invite.chat_id, uid)? {
        return Ok(PreviewEligibility::AlreadyMember);
    }

    match invite.invite_type {
        InviteType::Generic => Ok(PreviewEligibility::Eligible),
        InviteType::Targeted => {
            if invite.target_uid != Some(uid) {
                Ok(PreviewEligibility::NotInvited)
            } else if invite.used_at.is_some() {
                Ok(PreviewEligibility::Used)
            } else {
                Ok(PreviewEligibility::Eligible)
            }
        }
        InviteType::Membership => {
            let required_chat_id = invite
                .required_chat_id
                .ok_or(AppError::Internal("Invalid membership invite"))?;
            if super::db::is_member(conn, required_chat_id, uid)? {
                Ok(PreviewEligibility::Eligible)
            } else {
                Ok(PreviewEligibility::NotInvited)
            }
        }
    }
}

pub(super) fn load_preview_invite(
    conn: &mut PgConnection,
    uid: i32,
    code: &str,
) -> Result<(Invite, PreviewEligibility), AppError> {
    let invite_code = code.trim();
    if invite_code.is_empty() {
        return Err(AppError::BadRequest(INVALID_INVITE_CODE_MESSAGE));
    }

    let invite = invites::table
        .filter(invites::code.eq(invite_code))
        .select(Invite::as_select())
        .first::<Invite>(conn)
        .optional()?
        .ok_or(AppError::NotFound("Invite not found"))?;

    if !validate_invite_is_active(&invite, Utc::now()) {
        return Err(AppError::Gone("Invite is no longer active"));
    }

    let eligibility = preview_eligibility(conn, &invite, uid)?;

    Ok((invite, eligibility))
}

/// Resolves display names in batches for this page only, excluding the lookahead row.
pub(super) fn load_invite_page(
    conn: &mut PgConnection,
    actor: &Actor,
    admin: Option<&ChatAdmin<'_>>,
    query: ListInvitesQuery,
    limit: i64,
    now: DateTime<Utc>,
) -> Result<ListInvitesResponse, AppError> {
    let after = query
        .after
        .as_deref()
        .map(super::policy::parse_invite_cursor)
        .transpose()?;
    let mut rows = super::db::load_invites(
        conn,
        admin.map_or_else(|| actor.uid(), ChatAdmin::uid),
        admin.map(ChatAdmin::chat_id),
        query.active_only.unwrap_or(false),
        after,
        limit,
        now,
    )?;
    let has_more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let next_cursor = if has_more {
        rows.last()
            .map(|row| format!("{}|{}", row.created_at.to_rfc3339(), row.id))
    } else {
        None
    };
    let target_uids: Vec<_> = rows.iter().filter_map(|row| row.target_uid).collect();
    let profiles = crate::features::identity::user::lookup_user_profiles(conn, &target_uids)?;
    let required_ids: Vec<_> = rows.iter().filter_map(|row| row.required_chat_id).collect();
    let names = super::db::required_chat_names(conn, required_ids)?;
    Ok(ListInvitesResponse {
        invites: rows
            .into_iter()
            .map(|row| {
                let mut response = invite_to_response(row);
                response.target_name = response
                    .target_uid
                    .and_then(|uid| profiles.get(&uid))
                    .and_then(|profile| profile.username.clone());
                response.required_chat_name = response
                    .required_chat_id
                    .and_then(|id| names.get(&id).cloned());
                response
            })
            .collect(),
        next_cursor,
    })
}

pub fn invite_to_response(invite: Invite) -> InviteResponse {
    InviteResponse {
        id: invite.id,
        code: invite.code,
        chat_id: invite.chat_id,
        invite_type: invite.invite_type,
        creator_uid: invite.creator_uid,
        target_uid: invite.target_uid,
        target_name: None,
        required_chat_name: None,
        required_chat_id: invite.required_chat_id,
        created_at: invite.created_at,
        expires_at: invite.expires_at,
        revoked_at: invite.revoked_at,
        used_at: invite.used_at,
    }
}

pub fn validate_invite_is_active(invite: &Invite, now: DateTime<Utc>) -> bool {
    invite.revoked_at.is_none() && invite.expires_at.is_none_or(|expires_at| expires_at > now)
}

pub fn targeted_invite_is_reusable(invite: &Invite, now: DateTime<Utc>) -> bool {
    invite.invite_type == InviteType::Targeted
        && invite.used_at.is_none()
        && validate_invite_is_active(invite, now)
}

/// Finds the newest reusable invitation for a user in this chat.
pub fn find_active_targeted_invite(
    conn: &mut PgConnection,
    chat_id: i64,
    target_uid: i32,
    now: DateTime<Utc>,
) -> Result<Option<Invite>, AppError> {
    let invite = invites::table
        .filter(invites::chat_id.eq(chat_id))
        .filter(invites::target_uid.eq(Some(target_uid)))
        .filter(invites::invite_type.eq(InviteType::Targeted))
        .filter(invites::revoked_at.is_null())
        .filter(invites::used_at.is_null())
        .filter(
            invites::expires_at
                .is_null()
                .or(invites::expires_at.gt(now)),
        )
        .order((invites::created_at.desc(), invites::id.desc()))
        .select(Invite::as_select())
        .first::<Invite>(conn)
        .optional()?;

    Ok(invite.filter(|invite| targeted_invite_is_reusable(invite, now)))
}

pub async fn create_generic_invite(
    conn: &mut PgConnection,
    id_gen: &IdGen,
    chat_id: i64,
    creator_uid: i32,
    expires_at: Option<DateTime<Utc>>,
) -> Result<Invite, AppError> {
    create_invite(
        conn,
        id_gen,
        NewInviteInput {
            chat_id,
            invite_type: InviteType::Generic,
            creator_uid: Some(creator_uid),
            target_uid: None,
            required_chat_id: None,
            expires_at,
        },
    )
    .await
}

pub async fn create_targeted_invite(
    conn: &mut PgConnection,
    id_gen: &IdGen,
    chat_id: i64,
    target_uid: i32,
    creator_uid: Option<i32>,
    expires_at: Option<DateTime<Utc>>,
) -> Result<Invite, AppError> {
    create_invite(
        conn,
        id_gen,
        NewInviteInput {
            chat_id,
            invite_type: InviteType::Targeted,
            creator_uid,
            target_uid: Some(target_uid),
            required_chat_id: None,
            expires_at,
        },
    )
    .await
}

pub struct NewInviteInput {
    pub chat_id: i64,
    pub invite_type: InviteType,
    pub creator_uid: Option<i32>,
    pub target_uid: Option<i32>,
    pub required_chat_id: Option<i64>,
    pub expires_at: Option<DateTime<Utc>>,
}

/// Rejects DMs for every invite source before generating a new invitation.
pub async fn create_invite(
    conn: &mut PgConnection,
    id_gen: &IdGen,
    input: NewInviteInput,
) -> Result<Invite, AppError> {
    // Single choke point covering the user-facing endpoints and the
    // service-token external endpoint: no invite may ever target a DM, so
    // redeeming can never add a third member to one.
    let kind: GroupKind = groups::table
        .filter(groups::id.eq(input.chat_id))
        .select(groups::kind)
        .first(conn)?;
    if kind == GroupKind::Dm {
        return Err(AppError::BadRequest("DM chats cannot have invites"));
    }

    let id = ids::next_id(id_gen).await.map_err(|e| {
        tracing::error!("next_id for invite: {:?}", e);
        AppError::Internal("ID generation failed")
    })?;

    let now = Utc::now();
    insert_invite_with_codes(conn, id, now, input, generate_invite_code)
}

/// Retries only code collisions without aborting the caller's transaction.
fn insert_invite_with_codes(
    conn: &mut PgConnection,
    id: i64,
    now: DateTime<Utc>,
    input: NewInviteInput,
    mut next_code: impl FnMut() -> String,
) -> Result<Invite, AppError> {
    for _ in 0..8 {
        let new_invite = NewInvite {
            id,
            code: next_code(),
            chat_id: input.chat_id,
            invite_type: input.invite_type.clone(),
            creator_uid: input.creator_uid,
            target_uid: input.target_uid,
            required_chat_id: input.required_chat_id,
            created_at: now,
            expires_at: input.expires_at,
            revoked_at: None,
            used_at: None,
        };

        match diesel::insert_into(invites::table)
            .values(&new_invite)
            .on_conflict(invites::code)
            .do_nothing()
            .returning(Invite::as_returning())
            .get_result::<Invite>(conn)
            .optional()
        {
            Ok(Some(invite)) => return Ok(invite),
            Ok(None) => continue,
            Err(error) => {
                tracing::error!("insert invite: {:?}", error);
                return Err(AppError::Internal("Failed to create invite"));
            }
        }
    }

    tracing::error!("failed to generate unique invite code after retries");
    Err(AppError::Internal("Failed to create invite"))
}

fn generate_invite_code() -> String {
    let mut code = String::with_capacity(INVITE_CODE_LEN);

    while code.len() < INVITE_CODE_LEN {
        for byte in Uuid::new_v4().into_bytes() {
            let idx = (byte as usize) % INVITE_CODE_ALPHABET.len();
            code.push(INVITE_CODE_ALPHABET[idx] as char);
            if code.len() == INVITE_CODE_LEN {
                break;
            }
        }
    }

    code
}

#[cfg(test)]
mod tests;
