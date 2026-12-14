use std::sync::Arc;

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::PgConnection;

use super::{
    insert_invited_member, load_invite_by_id, lock_admission, lock_invite_by_code,
    meets_requirement, parse_invite_cursor, preview_eligibility, require_active_invite, Actor,
    ChatAdmin, PreviewEligibility,
};
use crate::errors::AppError;
use crate::features::chats::dto::invites::{
    ApplyInviteBody, DecideInviteJoinRequestBody, InviteJoinRequestDecision,
    InviteJoinRequestResponse, InviteJoinRequestsChangedPayload, ListInviteJoinRequestsQuery,
    ListInviteJoinRequestsResponse, MyInviteJoinRequestQuery, MyInviteJoinRequestResponse,
    PendingInviteChat, PendingInviteChatsResponse,
};
use crate::features::{
    chats::{db, policy::invite_limit, ChatsApi},
    identity::user::lookup_usernames,
};
use crate::metrics::Metrics;
use crate::models::{GroupKind, InviteJoinRequest, InviteJoinRequestStatus};
use crate::schema::{group_membership, groups, invite_join_requests as requests, sql_types};
use crate::services::events::ServerWsMessage;
use crate::services::ws_registry::ConnectionRegistry;
use crate::utils::ids;

// A bound status would hide the partial-index predicate from generic plans.
fn pending_status() -> diesel::expression::SqlLiteral<sql_types::InviteJoinRequestStatus> {
    diesel::dsl::sql("'pending'::invite_join_request_status")
}

impl From<InviteJoinRequest> for InviteJoinRequestResponse {
    fn from(request: InviteJoinRequest) -> Self {
        Self {
            id: request.id,
            invite_id: request.invite_id,
            chat_id: request.chat_id,
            applicant_uid: request.applicant_uid,
            applicant_name: None,
            applicant_avatar_url: None,
            verification_question: request.verification_question,
            verification_message: request.verification_message,
            status: request.status,
            created_at: request.created_at,
            resolved_at: request.resolved_at,
            reviewer_uid: request.reviewer_uid,
        }
    }
}

impl ChatsApi {
    pub async fn apply_for_invite(
        &self,
        actor: &Actor,
        body: ApplyInviteBody,
        conn: &mut PgConnection,
    ) -> Result<InviteJoinRequestResponse, AppError> {
        let id = ids::next_id(&self.id_gen).await.map_err(|error| {
            tracing::error!(?error, "generate join request ID");
            AppError::Internal("ID generation failed")
        })?;
        let request = submit_request(
            conn,
            actor.uid(),
            &body.code,
            id,
            body.verification_message.as_deref(),
        )?;
        if request.id == id {
            publish_join_requests_changed(conn, &self.ws_registry, request.chat_id);
        }
        Ok(request.into())
    }
}

fn submit_request(
    conn: &mut PgConnection,
    uid: i32,
    code: &str,
    id: i64,
    verification_message: Option<&str>,
) -> Result<InviteJoinRequest, AppError> {
    conn.transaction(|conn| {
        let invite = lock_invite_by_code(conn, code, uid)?;
        require_active_invite(&invite)?;
        match preview_eligibility(conn, &invite, uid)? {
            PreviewEligibility::RequiresApproval => {}
            PreviewEligibility::Eligible => {
                return Err(AppError::BadRequest(
                    "This invitation allows direct joining",
                ));
            }
            PreviewEligibility::AlreadyMember => {
                return Err(AppError::Conflict("Already a member of this chat"));
            }
            PreviewEligibility::NotInvited | PreviewEligibility::Used => {
                return Err(AppError::Forbidden("Not eligible for this invite"));
            }
        }

        if let Some(request) = requests::table
            .filter(requests::chat_id.eq(invite.chat_id))
            .filter(requests::applicant_uid.eq(uid))
            .filter(requests::status.eq(pending_status()))
            .select(InviteJoinRequest::as_select())
            .first(conn)
            .optional()?
        {
            return Ok(request);
        }

        let message = verification_message
            .map(str::trim)
            .filter(|message| !message.is_empty());
        if invite.approval_question.is_some() && message.is_none() {
            return Err(AppError::BadRequest(
                "An answer to the approval question is required",
            ));
        }
        if message.is_some_and(|message| message.contains('\0') || message.chars().count() > 200) {
            return Err(AppError::BadRequest(
                "Verification message must contain 1 to 200 characters",
            ));
        }

        Ok(diesel::insert_into(requests::table)
            .values((
                requests::id.eq(id),
                requests::invite_id.eq(invite.id),
                requests::chat_id.eq(invite.chat_id),
                requests::applicant_uid.eq(uid),
                requests::created_at.eq(Utc::now()),
                requests::verification_question.eq(invite.approval_question.as_deref()),
                requests::verification_message.eq(message),
            ))
            .returning(InviteJoinRequest::as_returning())
            .get_result(conn)?)
    })
}

pub(super) fn latest_request(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
) -> QueryResult<Option<InviteJoinRequest>> {
    requests::table
        .filter(requests::chat_id.eq(chat_id))
        .filter(requests::applicant_uid.eq(uid))
        .order((requests::created_at.desc(), requests::id.desc()))
        .select(InviteJoinRequest::as_select())
        .first(conn)
        .optional()
}

impl ChatsApi {
    pub fn my_join_request(
        actor: &Actor,
        query: MyInviteJoinRequestQuery,
        conn: &mut PgConnection,
    ) -> Result<MyInviteJoinRequestResponse, AppError> {
        Ok(MyInviteJoinRequestResponse {
            request: latest_request(conn, query.chat_id, actor.uid())?.map(Into::into),
        })
    }
}

pub(super) fn preview_request_status(
    conn: &mut PgConnection,
    chat_id: i64,
    invite_id: i64,
    uid: i32,
    active: bool,
) -> QueryResult<Option<InviteJoinRequestStatus>> {
    let mut query = requests::table
        .filter(requests::chat_id.eq(chat_id))
        .filter(requests::applicant_uid.eq(uid))
        .into_boxed();
    let same_invite = requests::invite_id.eq(invite_id);
    let pending = requests::status.eq(pending_status());
    // A pending application blocks all active links for the chat. History belongs
    // to its original link, and only that link's applicants can open it after expiry.
    if active {
        query = query
            .filter(same_invite.or(pending.clone()))
            .order(pending.desc());
    } else {
        query = query.filter(same_invite);
    }
    query
        .then_order_by((requests::created_at.desc(), requests::id.desc()))
        .select(requests::status)
        .first(conn)
        .optional()
}

impl ChatsApi {
    pub fn pending_invite_chats(
        actor: &Actor,
        conn: &mut PgConnection,
    ) -> Result<PendingInviteChatsResponse, AppError> {
        let rows = group_membership::table
            .inner_join(groups::table)
            .inner_join(requests::table.on(requests::chat_id.eq(groups::id)))
            .filter(group_membership::uid.eq(actor.uid()))
            .filter(group_membership::role.eq(db::admin_role()))
            .filter(requests::status.eq(pending_status()))
            .group_by((groups::id, groups::name))
            .select((groups::id, groups::name, diesel::dsl::count_star()))
            .order((groups::name, groups::id))
            .load::<(i64, String, i64)>(conn)?;
        Ok(PendingInviteChatsResponse {
            chats: rows
                .into_iter()
                .map(|(chat_id, chat_name, count)| PendingInviteChat {
                    chat_id,
                    chat_name,
                    count,
                })
                .collect(),
        })
    }
}

pub(crate) fn publish_join_requests_changed(
    conn: &mut PgConnection,
    registry: &ConnectionRegistry,
    chat_id: i64,
) {
    let admins = group_membership::table
        .filter(group_membership::chat_id.eq(chat_id))
        .filter(group_membership::role.eq(db::admin_role()))
        .select(group_membership::uid)
        .load::<i32>(conn);
    match admins {
        Ok(admins) => registry.broadcast_to_uids(
            &admins,
            Arc::new(ServerWsMessage::InviteJoinRequestsChanged(
                InviteJoinRequestsChangedPayload { chat_id },
            )),
        ),
        Err(error) => tracing::warn!(?error, "load join request recipients"),
    }
}

impl ChatsApi {
    pub fn list_join_requests(
        &self,
        actor: &Actor,
        query: ListInviteJoinRequestsQuery,
        conn: &mut PgConnection,
    ) -> Result<ListInviteJoinRequestsResponse, AppError> {
        let mut response = list_pending_join_requests(actor, query, conn)?;
        let uids: Vec<_> = response
            .requests
            .iter()
            .map(|request| request.applicant_uid)
            .collect();
        let names = lookup_usernames(conn, &uids)?;
        let images = self.avatars.lookup(&uids);
        for request in &mut response.requests {
            request.applicant_name = names.get(&request.applicant_uid).cloned();
            request.applicant_avatar_url = images.get(&request.applicant_uid).cloned().flatten();
        }
        Ok(response)
    }
}

fn list_pending_join_requests(
    actor: &Actor,
    query: ListInviteJoinRequestsQuery,
    conn: &mut PgConnection,
) -> Result<ListInviteJoinRequestsResponse, AppError> {
    let _admin = ChatAdmin::authorize(conn, actor, query.chat_id)?;
    let limit = invite_limit(query.limit);
    let mut pending = requests::table
        .filter(requests::chat_id.eq(query.chat_id))
        .filter(requests::status.eq(pending_status()))
        .into_boxed();
    if let Some(after) = query.after {
        let (created_at, id) = parse_invite_cursor(&after)?;
        pending = pending.filter(
            requests::created_at
                .lt(created_at)
                .or(requests::created_at.eq(created_at).and(requests::id.lt(id))),
        );
    }
    let mut rows = pending
        .order((requests::created_at.desc(), requests::id.desc()))
        .limit(limit + 1)
        .select(InviteJoinRequest::as_select())
        .load(conn)?;
    let has_more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let next_cursor = has_more.then(|| {
        let request = &rows[rows.len() - 1];
        format!("{}|{}", request.created_at.to_rfc3339(), request.id)
    });
    Ok(ListInviteJoinRequestsResponse {
        requests: rows.into_iter().map(Into::into).collect(),
        next_cursor,
    })
}

impl ChatsApi {
    pub async fn decide_join_request(
        &self,
        actor: &Actor,
        request_id: i64,
        body: DecideInviteJoinRequestBody,
        conn: &mut PgConnection,
        metrics: &Arc<Metrics>,
    ) -> Result<InviteJoinRequestResponse, AppError> {
        let (request, change) = resolve_request(conn, actor, request_id, body.decision)?;
        if let ReviewChange::Approved(kind) = change {
            self.publish_invite_join(conn, request.applicant_uid, request.chat_id, kind, metrics)
                .await;
        }
        if change != ReviewChange::Unchanged {
            publish_join_requests_changed(conn, &self.ws_registry, request.chat_id);
        }
        Ok(request.into())
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ReviewChange {
    Unchanged,
    Rejected,
    Approved(GroupKind),
}

fn resolve_request(
    conn: &mut PgConnection,
    actor: &Actor,
    request_id: i64,
    decision: InviteJoinRequestDecision,
) -> Result<(InviteJoinRequest, ReviewChange), AppError> {
    conn.transaction(|conn| {
        let (chat_id, applicant_uid) = requests::table
            .find(request_id)
            .select((requests::chat_id, requests::applicant_uid))
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Join request not found"))?;
        lock_admission(conn, chat_id, applicant_uid)?;
        let admin = ChatAdmin::authorize(conn, actor, chat_id)?;

        let request = requests::table
            .find(request_id)
            .select(InviteJoinRequest::as_select())
            .first(conn)?;
        let status = match decision {
            InviteJoinRequestDecision::Approve => InviteJoinRequestStatus::Approved,
            InviteJoinRequestDecision::Reject => InviteJoinRequestStatus::Rejected,
        };
        if request.status == status {
            return Ok((request, ReviewChange::Unchanged));
        }
        if request.status != InviteJoinRequestStatus::Pending {
            return Err(AppError::Conflict("Join request has already been resolved"));
        }

        let now = Utc::now();
        let change = if status == InviteJoinRequestStatus::Approved {
            let invite = load_invite_by_id(conn, request.invite_id)?;
            if invite.revoked_at.is_some() {
                return Err(AppError::Gone("Invite has been revoked"));
            }
            if !meets_requirement(conn, &invite, request.applicant_uid)? {
                return Err(AppError::Forbidden(
                    "Applicant no longer meets the invite requirement",
                ));
            }
            ReviewChange::Approved(insert_invited_member(
                conn,
                &invite,
                request.applicant_uid,
                now,
            )?)
        } else {
            ReviewChange::Rejected
        };
        let resolved = diesel::update(requests::table.find(request_id))
            .set((
                requests::status.eq(status),
                requests::resolved_at.eq(now),
                requests::reviewer_uid.eq(admin.uid()),
            ))
            .returning(InviteJoinRequest::as_returning())
            .get_result(conn)?;
        Ok((resolved, change))
    })
}

pub(super) fn cancel_requests(
    conn: &mut PgConnection,
    invite_id: i64,
    reviewer_uid: i32,
    now: DateTime<Utc>,
) -> QueryResult<bool> {
    let changed = diesel::update(
        requests::table
            .filter(requests::invite_id.eq(invite_id))
            .filter(requests::status.eq(pending_status())),
    )
    .set((
        requests::status.eq(InviteJoinRequestStatus::Cancelled),
        requests::resolved_at.eq(now),
        requests::reviewer_uid.eq(reviewer_uid),
    ))
    .execute(conn)?;
    Ok(changed > 0)
}

pub(crate) fn close_join_request_for_member(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
    now: DateTime<Utc>,
) -> QueryResult<bool> {
    let changed = diesel::update(
        requests::table
            .filter(requests::chat_id.eq(chat_id))
            .filter(requests::applicant_uid.eq(uid))
            .filter(requests::status.eq(pending_status())),
    )
    .set((
        requests::status.eq(InviteJoinRequestStatus::Joined),
        requests::resolved_at.eq(now),
    ))
    .execute(conn)?;
    Ok(changed > 0)
}

#[cfg(test)]
mod tests;
