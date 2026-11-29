use super::service::*;

const PAGE_ENVELOPE_RESERVE: usize = 4096;

#[derive(Clone, Copy)]
enum MessagePageTrimMode {
    Before,
    After,
    Around(i64),
}

fn fit_messages_page(
    response: &mut ListMessagesResponse,
    mode: MessagePageTrimMode,
    max_frame_bytes: usize,
) {
    if response.messages.is_empty() {
        return;
    }
    let shell = ListMessagesResponse {
        membership_message_policy: response.membership_message_policy.clone(),
        chat_settings: response.chat_settings,
        messages: Vec::new(),
        next_cursor: Some(i64::MAX),
        prev_cursor: Some(i64::MAX),
        older_cursor: Some(i64::MAX),
        newer_cursor: Some(i64::MAX),
    };
    let shell_bytes = serde_json::to_vec(&shell)
        .expect("list messages shell serializes")
        .len();
    let budget = max_frame_bytes.saturating_sub(PAGE_ENVELOPE_RESERVE + shell_bytes);
    let sizes: Vec<usize> = response
        .messages
        .iter()
        .map(|message| {
            serde_json::to_vec(message)
                .expect("message serializes")
                .len()
        })
        .collect();

    match mode {
        MessagePageTrimMode::Before => {
            let mut start = sizes.len() - 1;
            let mut used = sizes[start];
            while start > 0 {
                let next = sizes[start - 1];
                if used + 1 + next > budget {
                    break;
                }
                used += 1 + next;
                start -= 1;
            }
            if start > 0 {
                response.messages.drain(..start);
                response.older_cursor = response.messages.first().map(|message| message.id);
                response.next_cursor = response.older_cursor;
            }
        }
        MessagePageTrimMode::After => {
            let mut keep = 1;
            let mut used = sizes[0];
            while keep < sizes.len() {
                let next = sizes[keep];
                if used + 1 + next > budget {
                    break;
                }
                used += 1 + next;
                keep += 1;
            }
            if keep < response.messages.len() {
                response.messages.truncate(keep);
                response.newer_cursor = response.messages.last().map(|message| message.id);
                response.prev_cursor = response.newer_cursor;
            }
        }
        MessagePageTrimMode::Around(target) => {
            let pivot = response
                .messages
                .iter()
                .position(|message| message.id == target)
                .or_else(|| {
                    response
                        .messages
                        .iter()
                        .position(|message| message.id > target)
                })
                .unwrap_or(sizes.len() - 1);
            let mut left = pivot;
            let mut right = pivot;
            let mut used = sizes[pivot];
            let mut prefer_right = true;
            loop {
                let try_right = |right: usize, used: usize| -> Option<usize> {
                    (right + 1 < sizes.len())
                        .then(|| used + 1 + sizes[right + 1])
                        .filter(|next| *next <= budget)
                };
                let try_left = |left: usize, used: usize| -> Option<usize> {
                    (left > 0)
                        .then(|| used + 1 + sizes[left - 1])
                        .filter(|next| *next <= budget)
                };
                if prefer_right {
                    if let Some(next_used) = try_right(right, used) {
                        right += 1;
                        used = next_used;
                    } else if let Some(next_used) = try_left(left, used) {
                        left -= 1;
                        used = next_used;
                    } else {
                        break;
                    }
                } else if let Some(next_used) = try_left(left, used) {
                    left -= 1;
                    used = next_used;
                } else if let Some(next_used) = try_right(right, used) {
                    right += 1;
                    used = next_used;
                } else {
                    break;
                }
                prefer_right = !prefer_right;
            }
            if left > 0 {
                response.older_cursor = Some(response.messages[left].id);
                response.next_cursor = response.older_cursor;
            }
            if right + 1 < response.messages.len() {
                response.newer_cursor = Some(response.messages[right].id);
                response.prev_cursor = response.newer_cursor;
            }
            if left > 0 || right + 1 < response.messages.len() {
                response.messages.truncate(right + 1);
                response.messages.drain(..left);
            }
        }
    }
}

pub(crate) async fn get_messages_with_deps(
    uid: i32,
    chat_id: i64,
    q: ListMessagesQuery,
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListMessagesResponse, AppError> {
    check_membership(conn, chat_id, uid)?;

    let max = validate_limit(q.max, MAX_MESSAGES_LIMIT);

    let q_thread_id = q.thread_id;
    let (chat_settings, kind, membership_message_policy) =
        crate::features::users::settings::load_chat_settings_for_chat(conn, uid, chat_id)?;
    let filtering = MessageVisibility {
        kind,
        show_membership_messages: chat_settings.show_membership_messages,
        can_view_membership_messages: membership_message_policy.can_view,
    }
    .hides_membership(q_thread_id);
    let base_query = || history_query(chat_id, q_thread_id, filtering);

    // around=<id>: fetch a window centered on the target message
    if let Some(target) = q.around {
        let half = max / 2;

        // Messages with id >= target, ordered ASC (target first, then newer)
        let newer_rows: Vec<Message> = base_query()
            .filter(dsl::id.ge(target))
            .order(dsl::id.asc())
            .limit(half + 2)
            .select(Message::as_select())
            .load(conn)?;

        // Messages with id < target, ordered DESC (closest to target first)
        let older_rows: Vec<Message> = base_query()
            .filter(dsl::id.lt(target))
            .order(dsl::id.desc())
            .limit(half + 1)
            .select(Message::as_select())
            .load(conn)?;

        let has_older = older_rows.len() as i64 > half;
        let has_newer = newer_rows.len() as i64 > half + 1;

        let older_to_use: Vec<Message> = older_rows.into_iter().take(half as usize).collect();
        let newer_to_use: Vec<Message> = newer_rows.into_iter().take((half + 1) as usize).collect();

        let older_cursor = has_older
            .then(|| older_to_use.last().map(|m| m.id))
            .flatten();
        let newer_cursor = has_newer
            .then(|| newer_to_use.last().map(|m| m.id))
            .flatten();

        // Combine: older reversed (oldest first) + newer (target first, ascending)
        let mut combined: Vec<Message> = older_to_use.into_iter().rev().collect();
        combined.extend(newer_to_use);
        // Preserve an explicitly requested hidden target for exact-link validation.
        // It remains hidden by the client, which positions its visible neighbour.
        if filtering && membership_message_policy.can_view {
            if let Some(target_message) = history_query(chat_id, q_thread_id, false)
                .filter(dsl::id.eq(target))
                .select(Message::as_select())
                .first::<Message>(conn)
                .optional()?
            {
                if target_message
                    .system_kind
                    .is_some_and(|kind| kind.is_membership())
                {
                    combined.push(target_message);
                    combined.sort_by_key(|message| message.id);
                }
            }
        }
        let messages_vec = attach_metadata(conn, combined, media, avatars, uid).await?;

        let mut response = ListMessagesResponse {
            membership_message_policy,
            chat_settings,
            messages: messages_vec,
            next_cursor: older_cursor,
            prev_cursor: newer_cursor,
            older_cursor,
            newer_cursor,
        };
        fit_messages_page(
            &mut response,
            MessagePageTrimMode::Around(target),
            crate::transport::rpc::session::MAX_FRAME_BYTES,
        );
        return Ok(response);
    }

    // after=<id>: fetch messages newer than `after`, ascending order
    if let Some(after) = q.after {
        let rows: Vec<Message> = base_query()
            .filter(dsl::id.gt(after))
            .order(dsl::id.asc())
            .limit(max + 1)
            .select(Message::as_select())
            .load(conn)?;

        let has_more = rows.len() as i64 > max;
        let messages_to_process: Vec<Message> = rows.into_iter().take(max as usize).collect();
        let newer_cursor = has_more
            .then(|| messages_to_process.last().map(|m| m.id))
            .flatten();
        let messages_vec = attach_metadata(conn, messages_to_process, media, avatars, uid).await?;

        let mut response = ListMessagesResponse {
            membership_message_policy,
            chat_settings,
            messages: messages_vec,
            next_cursor: None,
            prev_cursor: newer_cursor,
            older_cursor: None,
            newer_cursor,
        };
        fit_messages_page(
            &mut response,
            MessagePageTrimMode::After,
            crate::transport::rpc::session::MAX_FRAME_BYTES,
        );
        return Ok(response);
    }

    // Default: before cursor, descending (newest first in response, reversed by client)
    let rows: Vec<Message> = match q.before {
        None => base_query()
            .order(dsl::id.desc())
            .limit(max + 1)
            .select(Message::as_select())
            .load(conn),
        Some(before) => base_query()
            .filter(dsl::id.lt(before))
            .order(dsl::id.desc())
            .limit(max + 1)
            .select(Message::as_select())
            .load(conn),
    }?;

    let has_more = rows.len() as i64 > max;
    let messages_to_process: Vec<Message> = rows.into_iter().take(max as usize).collect();
    let older_cursor = has_more
        .then(|| messages_to_process.last().map(|m| m.id))
        .flatten();

    // Reverse to return ASC (oldest first)
    let messages_to_process: Vec<Message> = messages_to_process.into_iter().rev().collect();
    let messages_vec = attach_metadata(conn, messages_to_process, media, avatars, uid).await?;

    let mut response = ListMessagesResponse {
        membership_message_policy,
        chat_settings,
        messages: messages_vec,
        next_cursor: older_cursor,
        prev_cursor: None,
        older_cursor,
        newer_cursor: None,
    };
    fit_messages_page(
        &mut response,
        MessagePageTrimMode::Before,
        crate::transport::rpc::session::MAX_FRAME_BYTES,
    );
    Ok(response)
}

impl MessagesService {
    pub async fn get_messages(
        &self,
        uid: i32,
        chat_id: i64,
        q: ListMessagesQuery,
        conn: &mut PgConnection,
    ) -> Result<ListMessagesResponse, AppError> {
        get_messages_with_deps(
            uid,
            chat_id,
            q,
            conn,
            &self.message_writer.media,
            &self.message_writer.avatars,
        )
        .await
    }

    pub async fn get_message(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<MessageResponse, AppError> {
        check_membership(conn, chat_id, uid)?;

        let message: Message = messages::table
            .filter(
                dsl::id
                    .eq(message_id)
                    .and(dsl::chat_id.eq(chat_id))
                    .and(dsl::deleted_at.is_null())
                    .and(dsl::is_published.eq(true)),
            )
            .select(Message::as_select())
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Message not found"))?;

        if message.system_kind.is_some_and(|kind| kind.is_membership())
            && !crate::features::users::settings::load_chat_settings_for_chat(conn, uid, chat_id)?
                .2
                .can_view
        {
            return Err(AppError::NotFound("Message not found"));
        }
        let messages_vec = attach_metadata(
            conn,
            vec![message],
            &self.message_writer.media,
            &self.message_writer.avatars,
            uid,
        )
        .await?;
        let response = messages_vec.into_iter().next().unwrap();

        Ok(response)
    }

    pub fn get_forwarded_messages(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        conn: &mut PgConnection,
    ) -> Result<crate::dto::messages::ForwardedMessagesResponse, AppError> {
        use crate::features::messages::{
            deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
            load_chat_forwarded_bundle_id, load_forwarded_bundle,
        };
        let bundle_id = load_chat_forwarded_bundle_id(conn, chat_id, message_id, uid)?;
        let bundle = load_forwarded_bundle(conn, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(
            conn,
            &self.message_writer.media,
            &self.message_writer.avatars,
            uid,
            total,
            items,
        )
    }

    pub fn get_forwarded_bundle_messages(
        &self,
        uid: i32,
        chat_id: i64,
        message_id: i64,
        bundle_id: i64,
        conn: &mut PgConnection,
    ) -> Result<crate::dto::messages::ForwardedMessagesResponse, AppError> {
        use crate::features::messages::{
            deserialize_forwarded_bundle_payload, forwarded_messages_response_from_items,
            load_chat_forwarded_bundle_id, load_target_forwarded_bundle_from_root,
        };
        let root_bundle_id = load_chat_forwarded_bundle_id(conn, chat_id, message_id, uid)?;
        let bundle = load_target_forwarded_bundle_from_root(conn, root_bundle_id, bundle_id)?;
        let (total, items) = deserialize_forwarded_bundle_payload(bundle)?;
        forwarded_messages_response_from_items(
            conn,
            &self.message_writer.media,
            &self.message_writer.avatars,
            uid,
            total,
            items,
        )
    }
}

#[cfg(test)]
mod page_budget_tests;
