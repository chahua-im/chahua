use crate::features::authorization::{Actor, ChatMember};
use crate::features::messages::MessagesApi;
use diesel::prelude::*;

use crate::errors::AppError;
use crate::features::inbox::dto::conversations::{ConversationRef, ReadStateResponse};
use crate::features::inbox::unread::advance::{advance_legacy, ReadScope};
use crate::features::messages::dto::threads::{
    ListChatThreadsQuery, ListChatThreadsResponse, ListThreadParticipantsQuery,
    ListThreadParticipantsResponse, ListThreadsQuery, ListThreadsResponse, MarkThreadReadBody,
    ThreadSubscriptionStatusResponse, UnreadThreadCountResponse,
};
use crate::features::messages::threads as thread_svc;
use crate::schema::messages;
use crate::utils::pagination::validate_limit;

use super::operations::{
    authorize_thread_in_chat, get_threads, load_thread_read_state, mark_thread_read,
    resolve_chat_id_for_thread,
};

impl MessagesApi {
    /// Load and hydrate the authorized topic in its forwarding order.
    pub async fn list_topic_forward_sources(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<Vec<crate::features::messages::dto::MessageResponse>, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let sources = crate::features::messages::forward_send::load_topic_sources(
            conn,
            &member,
            thread_root_id,
        )?;
        let uid = member.uid();
        crate::features::messages::core::hydrate_messages(
            conn,
            sources,
            &self.media,
            &self.avatars,
            uid,
            None,
            crate::features::messages::core::HydrationMode::ForwardSources,
        )
        .await
    }

    pub fn get_threads(
        &self,
        actor: &Actor,
        query: ListThreadsQuery,
        conn: &mut PgConnection,
    ) -> Result<ListThreadsResponse, AppError> {
        get_threads(actor.uid(), query, conn, &self.media, &self.avatars)
    }

    pub fn mark_thread_read(
        &self,
        actor: &Actor,
        thread_root_id: i64,
        body: MarkThreadReadBody,
        conn: &mut PgConnection,
    ) -> Result<ReadStateResponse, AppError> {
        mark_thread_read(
            actor.uid(),
            thread_root_id,
            body,
            conn,
            &self.unread_service,
            &self.ws_registry,
        )
    }

    pub async fn get_chat_threads(
        &self,
        actor: &Actor,
        chat_id: i64,
        query: ListChatThreadsQuery,
        conn: &mut PgConnection,
    ) -> Result<ListChatThreadsResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let limit = validate_limit(query.limit.or(Some(20)), 100);
        let (roots, next_cursor) =
            super::browse::page(conn, &member, query.order, query.cursor.as_deref(), limit)?;
        use crate::features::messages::core::{hydrate_messages, HydrationMode};
        let mode = if query.include_last_reply {
            HydrationMode::Discovery
        } else {
            HydrationMode::Conversation
        };
        let mut threads =
            hydrate_messages(conn, roots, &self.media, &self.avatars, uid, None, mode).await?;
        if query.include_last_reply {
            super::browse::attach_last_replies(conn, chat_id, &mut threads, &self.avatars)?;
        }
        Ok(ListChatThreadsResponse {
            threads,
            next_cursor,
        })
    }

    pub fn get_thread_participants(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        query: ListThreadParticipantsQuery,
        conn: &mut PgConnection,
    ) -> Result<ListThreadParticipantsResponse, AppError> {
        let member = authorize_thread_in_chat(conn, chat_id, thread_root_id, actor)?;
        let exists = diesel::select(diesel::dsl::exists(
            messages::table
                .filter(messages::id.eq(thread_root_id))
                .filter(messages::chat_id.eq(member.chat_id()))
                .filter(messages::has_thread.eq(true))
                .filter(messages::is_published.eq(true)),
        ))
        .get_result::<bool>(conn)?;
        if !exists {
            return Err(AppError::NotFound("Thread root message not found"));
        }
        let limit = validate_limit(query.limit, 100);
        let mut uids =
            thread_svc::get_thread_participant_uids(conn, thread_root_id, query.cursor, limit + 1)?;
        let has_more = uids.len() as i64 > limit;
        uids.truncate(limit as usize);
        let next_cursor = has_more.then(|| *uids.last().unwrap());
        let profiles = crate::features::identity::user::lookup_user_profiles(conn, &uids)?;
        let avatars = self.avatars.lookup(&uids);
        let participants = uids
            .into_iter()
            .map(|uid| crate::features::messages::core::build_sender(uid, &avatars, &profiles))
            .collect();
        Ok(ListThreadParticipantsResponse {
            participants,
            next_cursor,
        })
    }
}

impl MessagesApi {
    /// Legacy top-level operation. It deliberately resolves the chat before its
    /// membership check rather than applying chat-scoped root authorization.
    pub fn get_thread_read_state(
        &self,
        actor: &Actor,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ReadStateResponse, AppError> {
        let chat_id = resolve_chat_id_for_thread(conn, thread_root_id)?;
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        load_thread_read_state(conn, &self.unread_service, &member, thread_root_id)
    }

    pub fn get_unread_thread_count(
        &self,
        actor: &Actor,
        conn: &mut PgConnection,
    ) -> Result<UnreadThreadCountResponse, AppError> {
        let counts = thread_svc::get_unread_summary_counts(conn, actor.uid())?;
        Ok(UnreadThreadCountResponse {
            unread_thread_count: counts.unread_thread_count,
            archived_unread_thread_count: counts.archived_unread_thread_count,
            unread_message_count: counts.unread_message_count,
            archived_unread_message_count: counts.archived_unread_message_count,
        })
    }

    pub fn mark_thread_read_in_chat(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        body: MarkThreadReadBody,
        conn: &mut PgConnection,
    ) -> Result<ReadStateResponse, AppError> {
        advance_legacy(
            actor.uid(),
            ReadScope::Conversation(ConversationRef {
                chat_id,
                thread_id: Some(thread_root_id),
            }),
            body.message_id,
            conn,
            &self.unread_service,
            &self.ws_registry,
        )
    }

    pub fn get_thread_read_state_in_chat(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ReadStateResponse, AppError> {
        let member = authorize_thread_in_chat(conn, chat_id, thread_root_id, actor)?;
        load_thread_read_state(conn, &self.unread_service, &member, thread_root_id)
    }

    pub fn subscribe_thread(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let chat_id = member.chat_id();

        let exists: bool = diesel::select(diesel::dsl::exists(
            messages::table.filter(
                messages::id
                    .eq(thread_root_id)
                    .and(messages::chat_id.eq(chat_id))
                    .and(messages::deleted_at.is_null())
                    .and(messages::is_published.eq(true)),
            ),
        ))
        .get_result(conn)?;

        if !exists {
            return Err(AppError::NotFound("Thread root message not found"));
        }

        let inserted = thread_svc::ensure_thread_subscription(conn, chat_id, thread_root_id, uid)?;
        if inserted {
            thread_svc::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
            )?;
            thread_svc::broadcast_thread_update_to_uids(
                conn,
                &self.ws_registry,
                &[uid],
                chat_id,
                thread_root_id,
            )?;
        }

        Ok(())
    }

    pub fn unsubscribe_thread(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let chat_id = member.chat_id();

        let removed = thread_svc::unsubscribe_from_thread(conn, chat_id, thread_root_id, uid)?;
        if removed {
            thread_svc::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
            )?;
        }

        Ok(())
    }

    pub fn get_subscription_status(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ThreadSubscriptionStatusResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let chat_id = member.chat_id();

        Ok(
            thread_svc::get_subscription_state(conn, chat_id, thread_root_id, uid)?
                .unwrap_or_default(),
        )
    }

    pub fn set_thread_muted(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        muted: bool,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        if let Some(status) =
            thread_svc::set_thread_muted(conn, chat_id, thread_root_id, uid, muted)?
        {
            thread_svc::broadcast_subscription(
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
                status,
                true,
            );
        }
        Ok(())
    }

    pub fn archive_thread(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let chat_id = member.chat_id();

        let updated = thread_svc::archive_thread(conn, chat_id, thread_root_id, uid)?;
        if updated {
            thread_svc::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
            )?;
        }

        Ok(())
    }

    pub fn unarchive_thread(
        &self,
        actor: &Actor,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let uid = member.uid();
        let chat_id = member.chat_id();

        let updated = thread_svc::unarchive_thread(conn, chat_id, thread_root_id, uid)?;
        if updated {
            thread_svc::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
            )?;
        }

        Ok(())
    }
}
