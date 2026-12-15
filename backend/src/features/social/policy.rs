use std::collections::HashSet;

use crate::errors::AppError;
use crate::models::FriendAddVerificationMode;

#[cfg(test)]
mod tests;

const MAX_FRIEND_REQUEST_MESSAGE_CHARS: usize = 200;
const MAX_FRIEND_VERIFICATION_QUESTION_CHARS: usize = 100;

pub(super) fn validate_friend_request_message(message: Option<&str>) -> Result<(), AppError> {
    if message.is_some_and(|value| value.chars().count() > MAX_FRIEND_REQUEST_MESSAGE_CHARS) {
        return Err(AppError::BadRequest(
            "Friend request message must not exceed 200 characters",
        ));
    }
    Ok(())
}

pub(super) fn validate_friend_verification_question(
    question: Option<&str>,
) -> Result<(), AppError> {
    if question.is_some_and(|value| value.chars().count() > MAX_FRIEND_VERIFICATION_QUESTION_CHARS)
    {
        return Err(AppError::BadRequest(
            "Friend verification question must not exceed 100 characters",
        ));
    }
    Ok(())
}

pub(super) fn validate_peer_uid(uid: i32, peer_uid: i32) -> Result<(), AppError> {
    if peer_uid <= 0 || peer_uid == uid {
        return Err(AppError::BadRequest("Peer UID is invalid"));
    }
    Ok(())
}

fn trim_nonempty(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else if trimmed.len() == value.len() {
        Some(value)
    } else {
        Some(trimmed.to_owned())
    }
}

pub(super) fn normalize_question(
    mode: FriendAddVerificationMode,
    question: Option<String>,
) -> Result<Option<String>, AppError> {
    let trimmed_question = question.and_then(trim_nonempty);
    match mode {
        FriendAddVerificationMode::RequireAnswer => {
            if trimmed_question.is_none() {
                return Err(AppError::BadRequest(
                    "A question is required for question verification mode",
                ));
            }
        }
        _ => {
            if trimmed_question.is_some() {
                return Err(AppError::BadRequest(
                    "Question must be empty unless mode is question",
                ));
            }
        }
    }

    Ok(trimmed_question)
}

/// Apply the target's verification mode to a prospective request, returning the
/// `(message, question)` to persist. `question` is the snapshot of the target's
/// question.
pub(super) fn normalize_request_message(
    mode: FriendAddVerificationMode,
    message: Option<String>,
    target_question: Option<String>,
) -> Result<(Option<String>, Option<String>), AppError> {
    let trimmed = message.and_then(trim_nonempty);
    match mode {
        FriendAddVerificationMode::Forbid => Err(AppError::Forbidden("对方已设置拒绝添加好友")),
        FriendAddVerificationMode::AutoAccept | FriendAddVerificationMode::RequireApproval => {
            Ok((None, None))
        }
        FriendAddVerificationMode::RequireMessage => {
            let m = trimmed.ok_or_else(|| AppError::BadRequest("验证消息不能为空"))?;
            Ok((Some(m), None))
        }
        FriendAddVerificationMode::RequireAnswer => {
            let answer = trimmed.ok_or_else(|| AppError::BadRequest("请回答问题"))?;
            let q = target_question
                .ok_or_else(|| AppError::Internal("Question missing for question mode"))?;
            Ok((Some(answer), Some(q)))
        }
    }
}

/// Keep the first occurrence of each other user; the limit applies before deduplication.
pub(super) fn validate_relationship_request(
    uid: i32,
    mut peer_uids: Vec<i32>,
) -> Result<Vec<i32>, AppError> {
    if uid <= 0 {
        return Err(AppError::BadRequest("uid is invalid"));
    }
    if peer_uids.len() > 100 {
        return Err(AppError::BadRequest("peerUids exceeds 100 entries"));
    }
    if peer_uids.iter().any(|&peer| peer <= 0) {
        return Err(AppError::BadRequest("peerUids contains an invalid uid"));
    }
    let mut seen = HashSet::with_capacity(peer_uids.len());
    peer_uids.retain(|&peer| peer != uid && seen.insert(peer));
    Ok(peer_uids)
}

/// A block in either direction gates DMs without ending the friendship.
pub(super) fn derive_can_dm(is_friend: bool, blocking: bool, blocked_by: bool) -> bool {
    is_friend && !blocking && !blocked_by
}
