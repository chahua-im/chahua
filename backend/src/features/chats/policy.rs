use chrono::{DateTime, Utc};

use super::dto::groups::{AvatarUploadUrlRequest, GroupSearchMode};
use super::dto::invites::CreateInviteBody;
use crate::errors::AppError;
use crate::models::InviteType;

const MAX_GROUP_AVATAR_BYTES: i64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ParsedGroupSearch {
    pub(super) pattern: String,
    pub(super) exact_id: Option<i64>,
}

/// Autocomplete matches prefixes; submitted searches also allow exact IDs.
pub(super) fn parse_group_search_query(
    raw_query: Option<&str>,
    mode: GroupSearchMode,
) -> Option<ParsedGroupSearch> {
    let query = raw_query?.trim();
    if query.is_empty() {
        return None;
    }

    let exact_id = (mode == GroupSearchMode::Submitted)
        .then(|| query.parse::<i64>().ok())
        .flatten();
    let pattern = match mode {
        GroupSearchMode::Autocomplete => format!("{query}%"),
        GroupSearchMode::Submitted => format!("%{query}%"),
    };

    Some(ParsedGroupSearch { pattern, exact_id })
}

pub(super) fn validate_avatar(payload: &AvatarUploadUrlRequest) -> Result<(), AppError> {
    if !payload.content_type.starts_with("image/") {
        return Err(AppError::BadRequest("Avatar uploads must be images"));
    }
    if payload.size <= 0 || payload.size > MAX_GROUP_AVATAR_BYTES {
        return Err(AppError::BadRequest("Avatar size is invalid"));
    }
    Ok(())
}

const DEFAULT_INVITES_LIMIT: i64 = 100;
const MAX_INVITES_LIMIT: i64 = 100;

pub(super) fn invite_limit(limit: Option<i64>) -> i64 {
    limit
        .unwrap_or(DEFAULT_INVITES_LIMIT)
        .clamp(1, MAX_INVITES_LIMIT)
}

pub(super) fn validate_create_body(body: &CreateInviteBody) -> Result<(), AppError> {
    if body.invite_type != InviteType::Generic && body.requires_approval {
        return Err(AppError::BadRequest(
            "Approval is only available for generic invites",
        ));
    }
    if let Some(question) = body.approval_question.as_deref().map(str::trim) {
        if !body.requires_approval {
            return Err(AppError::BadRequest(
                "An approval question requires administrator approval",
            ));
        }
        if question.is_empty() || question.contains('\0') || question.chars().count() > 100 {
            return Err(AppError::BadRequest(
                "Approval question must contain 1 to 100 characters",
            ));
        }
    }
    match body.invite_type {
        InviteType::Generic => {
            if body.target_uid.is_some() {
                return Err(AppError::BadRequest(
                    "Generic invites cannot have target_uid",
                ));
            }
        }
        InviteType::Targeted => {
            if body.target_uid.is_none() || body.required_chat_id.is_some() {
                return Err(AppError::BadRequest(
                    "Targeted invites require target_uid and cannot have required_chat_id",
                ));
            }
        }
        InviteType::Membership => {
            if body.target_uid.is_some() || body.required_chat_id.is_none() {
                return Err(AppError::BadRequest(
                    "Membership invites require required_chat_id and cannot have target_uid",
                ));
            }
        }
    }

    Ok(())
}

pub(super) fn parse_invite_cursor(value: &str) -> Result<(DateTime<Utc>, i64), AppError> {
    let invalid = || AppError::BadRequest("Invalid invite cursor");
    let (time, id) = value.split_once('|').ok_or_else(invalid)?;
    Ok((
        time.parse().map_err(|_| invalid())?,
        id.parse().map_err(|_| invalid())?,
    ))
}

pub(super) fn validate_targeted_invite(
    target_uid: i32,
    expires_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Result<(), AppError> {
    if target_uid <= 0 {
        return Err(AppError::BadRequest("targetUid is invalid"));
    }

    if let Some(expires_at) = expires_at {
        if expires_at <= now {
            return Err(AppError::BadRequest("expiresAt must be in the future"));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests;
