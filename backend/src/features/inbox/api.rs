use chrono::Utc;
use diesel::prelude::*;

use super::{
    chat_list::{load_chat_page, ChatListRow},
    dto::{
        chats::{
            AcknowledgeReactionsBody, ChatListItem, ListChatsQuery, ListChatsResponse,
            MarkAsReadBody, MarkAsUnreadBody, ReadReceiptQuery, SearchChatsQuery,
            SearchChatsResponse, UnreadCountResponse, UnreadMentionIdsResponse,
            UnreadMentionsQuery, UnreadReactionIdsResponse, UnreadReactionsAckResponse,
            UnreadReactionsQuery,
        },
        conversations::{
            AdvanceReadRequest, AdvanceReadResponse, ConversationRef, ReadStateResponse,
            UnreadSnapshotRequest, UnreadSnapshotResponse, UnreadStatesRequest,
            UnreadStatesResponse,
        },
        list_sync::{EntriesResponse, ListSyncQuery, ListSyncResponse},
        read_receipts::ReadReceiptResponse,
    },
    list_sync, read_receipts,
    search::{self, ChatSearchMetrics},
    unread::{
        advance::{self, ReadScope},
        retrieval, ChatUnreadMembership,
    },
    InboxApi,
};
use crate::{
    errors::AppError,
    features::{
        authorization::{Action as AuthzAction, Actor, ChatMember},
        chats::{chat, dto::groups::MembershipMessagePolicy},
        identity::{
            authentication::Principal, dto::users::ChatSettings, user::load_chat_settings,
            users::build_member_summary_map,
        },
        messages::{
            message_previews::{load_message_previews, load_pin_targets},
            system_messages::hides_membership_messages,
            threads,
        },
        notifications::preferences::{
            load_chat_notification_setting, load_notification_defaults, lock_notification_update,
            publish_chat_notification_setting, set_chat_archived, NotificationDefaults,
        },
    },
    metrics::ApiStages,
    models::GroupKind,
    schema::{group_membership, messages as messages_schema},
    utils::pagination::validate_limit,
};

const MAX_CHATS_LIMIT: i64 = 100;

impl InboxApi {
    /// Return recent memberships or rank matching names, using DM peer names.
    pub fn search(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        params: SearchChatsQuery,
        metrics: &ChatSearchMetrics,
        stages: ApiStages<'_>,
    ) -> Result<SearchChatsResponse, AppError> {
        let keyword = params.q.as_deref().map(str::trim).filter(|q| !q.is_empty());
        if keyword.is_some_and(|q| {
            q.chars().take(search::MAX_KEYWORD_CHARS + 1).count() > search::MAX_KEYWORD_CHARS
        }) {
            return Err(AppError::BadRequest("Chat search keyword is too long"));
        }
        let rows = {
            let _phase = stages.start("membership_lookup");
            search::load_memberships(
                conn,
                actor.uid(),
                keyword
                    .is_none()
                    .then_some((search::RESULT_LIMIT + 1) as i64),
            )?
        };
        let candidates = rows.len();
        let (mode, matches, items) = if let Some(keyword) = keyword {
            let _phase = stages.start("rank_matches");
            let (matches, items) = search::rank_matches(rows, &keyword.to_lowercase());
            ("search", matches, items)
        } else {
            (
                "list",
                candidates,
                rows.into_iter()
                    .take(search::RESULT_LIMIT)
                    .map(Into::into)
                    .collect(),
            )
        };
        metrics.record(mode, candidates, matches);
        Ok(SearchChatsResponse { items })
    }

    /// Project one list sync page and its signed checkpoint in the same read snapshot.
    pub fn difference(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: ListSyncQuery,
        stages: ApiStages<'_>,
    ) -> Result<ListSyncResponse, AppError> {
        list_sync::Reader {
            key: &self.cursor_key,
            media: &self.media,
            avatars: &self.avatars,
            stages,
        }
        .difference(conn, actor.uid(), query.cursor.as_deref())
    }

    pub fn entries(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        request: UnreadStatesRequest,
    ) -> Result<EntriesResponse, AppError> {
        list_sync::entries(conn, actor.uid(), request, &self.media, &self.avatars)
    }

    pub fn unread_snapshot(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        request: UnreadSnapshotRequest,
    ) -> Result<UnreadSnapshotResponse, AppError> {
        retrieval::snapshot(conn, actor.uid(), request)
    }

    pub fn unread_states(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        request: UnreadStatesRequest,
    ) -> Result<UnreadStatesResponse, AppError> {
        retrieval::states(conn, actor.uid(), request)
    }

    pub fn advance_read(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        request: AdvanceReadRequest,
    ) -> Result<AdvanceReadResponse, AppError> {
        advance::advance_read(actor.uid(), request, conn, &self.ws_registry)
    }

    /// Page by the last visible message, enriching only the rows returned to the caller.
    pub fn list(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        query: ListChatsQuery,
        stages: ApiStages<'_>,
    ) -> Result<ListChatsResponse, AppError> {
        let uid = actor.uid();
        let limit = validate_limit(query.limit, MAX_CHATS_LIMIT);
        let archived = query.archived.unwrap_or(false);
        let phase = stages.start("settings");
        let defaults = load_notification_defaults(conn, uid)?;
        let now = Utc::now();

        let chat_settings = load_chat_settings(conn, uid)?;
        drop(phase);
        let phase = stages.start("page");
        let mut rows = load_chat_page(
            conn,
            uid,
            archived,
            query.chat_id,
            query.after,
            limit + 1,
            !chat_settings.show_membership_messages,
        )?;
        drop(phase);
        let has_more = rows.len() as i64 > limit;
        rows.truncate(limit as usize);
        let chats =
            self.build_chat_list_items(conn, uid, rows, chat_settings, defaults, now, stages)?;
        let next_cursor = has_more.then(|| chats.last().map(|chat| chat.id)).flatten();

        Ok(ListChatsResponse {
            chats,
            next_cursor,
            chat_settings,
        })
    }

    /// Batch counts, previews, DM peers and receipts for the page using the same
    /// settings and mute evaluation time throughout.
    #[allow(clippy::too_many_arguments)]
    fn build_chat_list_items(
        &self,
        conn: &mut PgConnection,
        uid: i32,
        mut items_to_process: Vec<ChatListRow>,
        chat_settings: ChatSettings,
        defaults: NotificationDefaults,
        now: chrono::DateTime<Utc>,
        stages: ApiStages<'_>,
    ) -> Result<Vec<ChatListItem>, AppError> {
        let mut pin_targets = load_pin_targets(
            conn,
            items_to_process
                .iter()
                .filter_map(|row| row.last_message.as_ref()),
        )?;
        if items_to_process.is_empty() {
            return Ok(Vec::new());
        }

        let memberships = items_to_process
            .iter()
            .map(|row| ChatUnreadMembership {
                hide_membership_messages: hides_membership_messages(
                    chat_settings.show_membership_messages && row.membership_allowed,
                    row.kind,
                    None,
                ),
                chat_id: row.chat_id,
                last_read_message_id: row.last_read_message_id,
                archived: row.archived,
                is_muted: row.notification_setting.is_muted(row.kind, defaults, now),
            })
            .collect::<Vec<_>>();
        let phase = stages.start("unread_counts");
        let unread_counts = self.unread.count_membership_unreads(conn, &memberships)?;
        drop(phase);
        let phase = stages.start("mention_counts");
        let mention_counts =
            self.unread
                .count_chat_unread_mentions_for_memberships(conn, uid, &memberships)?;
        drop(phase);
        let phase = stages.start("reaction_counts");
        let reaction_counts =
            self.unread
                .count_chat_unread_reactions_for_memberships(conn, uid, &memberships)?;
        drop(phase);
        let phase = stages.start("message_previews");

        let messages_to_process: Vec<_> = items_to_process
            .iter_mut()
            .filter_map(|row| row.last_message.take())
            .collect();
        let mut message_previews =
            load_message_previews(conn, messages_to_process, Some(&self.avatars), |message| {
                message.chat_id
            });
        for preview in message_previews.values_mut() {
            preview.pin_target_preview = pin_targets.remove(&preview.id).map(Box::new);
        }
        drop(phase);
        let phase = stages.start("dm_peers");

        let dm_peer_uids: Vec<i32> = items_to_process
            .iter()
            .filter_map(|row| {
                if row.kind == GroupKind::Dm {
                    if row.dm_uid1 == Some(uid) {
                        row.dm_uid2
                    } else {
                        row.dm_uid1
                    }
                } else {
                    None
                }
            })
            .collect();
        let dm_peer_summaries = build_member_summary_map(conn, &self.avatars, &dm_peer_uids)?;
        drop(phase);
        let phase = stages.start("read_receipts");
        let chat_ids: Vec<i64> = items_to_process.iter().map(|row| row.chat_id).collect();
        let peer_receipts = read_receipts::visible_chat_receipts(conn, uid, &chat_ids)?;
        drop(phase);
        let _phase = stages.start("response_build");

        let chats: Vec<ChatListItem> = items_to_process
            .into_iter()
            .map(
                |ChatListRow {
                     chat_id: id,
                     name,
                     avatar_key,
                     last_message_at,
                     last_read_message_id,
                     last_message: _,
                     notification_setting: setting,
                     archived,
                     kind,
                     dm_uid1,
                     dm_uid2,
                     membership_visibility,
                     membership_allowed,
                 }| {
                    let unread_count = unread_counts.get(&id).copied().unwrap_or(0);
                    let unread_mentions = mention_counts.get(&id).copied().unwrap_or(0);
                    let unread_reactions = reaction_counts.get(&id).copied().unwrap_or(0);
                    let message = message_previews.remove(&id);
                    let peer = if kind == GroupKind::Dm {
                        let peer_uid = if dm_uid1 == Some(uid) {
                            dm_uid2
                        } else {
                            dm_uid1
                        };
                        peer_uid.and_then(|peer_uid| dm_peer_summaries.get(&peer_uid).cloned())
                    } else {
                        None
                    };
                    ChatListItem {
                        membership_message_policy: MembershipMessagePolicy {
                            visibility: membership_visibility,
                            can_view: membership_allowed,
                        },
                        id,
                        name: Some(name),
                        avatar: avatar_key
                            .as_deref()
                            .map(|storage_key| self.media.public_url(storage_key)),
                        last_message_at,
                        unread_count,
                        unread_mentions,
                        unread_reactions,
                        last_read_message_id,
                        peer_last_read_message_id: peer_receipts.get(&id).copied(),
                        last_message: message,
                        muted_until: setting.muted_until,
                        mute_override: setting.mute_override,
                        is_muted: setting.is_muted(kind, defaults, now),
                        archived,
                        kind,
                        peer,
                    }
                },
            )
            .collect();

        Ok(chats)
    }

    pub fn mark_as_read(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        body: MarkAsReadBody,
    ) -> Result<ReadStateResponse, AppError> {
        advance::advance_legacy(
            actor.uid(),
            ReadScope::Conversation(ConversationRef {
                chat_id,
                thread_id: None,
            }),
            body.message_id,
            conn,
            &self.unread,
            &self.ws_registry,
        )
    }

    /// Check membership and any requested thread root before applying DM receipt privacy.
    pub fn read_receipt(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        query: ReadReceiptQuery,
    ) -> Result<ReadReceiptResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let (uid, chat_id) = (member.uid(), member.chat_id());

        if let Some(thread_root_id) = query.thread_id {
            let is_thread_root: bool = diesel::select(diesel::dsl::exists(
                messages_schema::table.filter(
                    messages_schema::id
                        .eq(thread_root_id)
                        .and(messages_schema::chat_id.eq(chat_id))
                        .and(messages_schema::reply_root_id.is_null()),
                ),
            ))
            .get_result(conn)?;
            if !is_thread_root {
                return Err(AppError::NotFound("Thread root message not found"));
            }
        }

        let last_read_message_id =
            read_receipts::get_read_receipt(conn, uid, chat_id, query.thread_id)?;
        Ok(ReadReceiptResponse {
            last_read_message_id,
        })
    }

    pub fn mark_as_unread(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        body: Option<MarkAsUnreadBody>,
    ) -> Result<ReadStateResponse, AppError> {
        advance::mark_unread(
            actor.uid(),
            chat_id,
            body.and_then(|body| body.message_id),
            conn,
            &self.unread,
            &self.ws_registry,
        )
    }

    /// Load the legacy chat counts without including replies or moving read cursors.
    pub fn unread_count(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
    ) -> Result<ReadStateResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let (uid, chat_id) = (member.uid(), member.chat_id());

        use crate::schema::group_membership::dsl as gm_dsl;
        let last_read_message_id: Option<i64> = group_membership::table
            .filter(gm_dsl::chat_id.eq(chat_id).and(gm_dsl::uid.eq(uid)))
            .select(gm_dsl::last_read_message_id)
            .first(conn)?;

        let unread_count =
            self.unread
                .count_chat_unread(conn, uid, chat_id, last_read_message_id)?;
        let unread_mentions = self.unread.count_chat_unread_mentions(
            conn,
            uid,
            chat_id,
            last_read_message_id,
            None,
        )?;
        let unread_reactions = self
            .unread
            .count_chat_unread_reactions(conn, uid, chat_id, None)?;

        Ok(ReadStateResponse {
            last_read_message_id,
            unread_count,
            unread_mentions,
            unread_reactions,
        })
    }

    /// Select unread mentions after the requested chat or thread cursor.
    pub fn list_mentions(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        query: UnreadMentionsQuery,
    ) -> Result<UnreadMentionIdsResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let (uid, chat_id) = (member.uid(), member.chat_id());

        let limit = validate_limit(query.max, crate::constants::MAX_UNREAD_COUNT);

        let (last_read_message_id, thread_root_id) = match query.thread_id {
            Some(thread_id) => {
                let last_read =
                    threads::get_thread_last_read_message_id(conn, chat_id, thread_id, uid)?;
                (last_read, Some(thread_id))
            }
            None => {
                let last_read = chat::get_chat_last_read_message_id(conn, chat_id, uid)?;
                (last_read, None)
            }
        };

        let ids = self.unread.list_chat_unread_mentions(
            conn,
            uid,
            chat_id,
            last_read_message_id,
            thread_root_id,
            limit,
        )?;

        Ok(UnreadMentionIdsResponse {
            message_ids: ids.into_iter().map(|id| id.to_string()).collect(),
        })
    }

    pub fn list_unread_reactions(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        query: UnreadReactionsQuery,
    ) -> Result<UnreadReactionIdsResponse, AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let (uid, chat_id) = (member.uid(), member.chat_id());

        let limit = validate_limit(query.max, crate::constants::MAX_UNREAD_COUNT);
        let snapshot = self.unread.snapshot_chat_unread_reactions(
            conn,
            uid,
            chat_id,
            query.thread_id,
            limit,
            query.after,
        )?;
        Ok(snapshot)
    }

    pub fn acknowledge_reactions(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        body: AcknowledgeReactionsBody,
    ) -> Result<UnreadReactionsAckResponse, AppError> {
        let unread_reactions = advance::acknowledge_reactions(
            actor.uid(),
            chat_id,
            body,
            conn,
            &self.unread,
            &self.ws_registry,
        )?;
        Ok(UnreadReactionsAckResponse { unread_reactions })
    }

    pub fn has_unread(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
        uid: i32,
    ) -> Result<bool, AppError> {
        principal.require_service_action(conn, &self.authz, AuthzAction::OnBehalfOfSocialRead)?;
        if uid <= 0 {
            return Err(AppError::BadRequest("UID must be positive"));
        }
        let probes = super::selection::active_main_chats(conn, uid)?;
        Ok(super::unread::activity::has_main_messages(conn, &probes)?)
    }

    /// Authorize the acting user before aggregating both active and archived counters.
    pub fn total_unread_count(
        &self,
        conn: &mut PgConnection,
        principal: Principal,
    ) -> Result<UnreadCountResponse, AppError> {
        let uid =
            principal.require_user_action(conn, &self.authz, AuthzAction::OnBehalfOfSocialRead)?;
        let counts = self.unread.count_user_unread_summary(conn, uid)?;
        let (unread_mentions, mention_badges, archived_mention_badges) =
            self.unread.count_user_mention_summary(conn, uid)?;

        Ok(UnreadCountResponse {
            mention_badges,
            archived_mention_badges,
            unread_count: counts.unread_count,
            archived_unread_count: counts.archived_unread_count,
            unread_chat_count: counts.unread_chat_count,
            archived_unread_chat_count: counts.archived_unread_chat_count,
            unread_mentions,
        })
    }

    /// Serialize the archive change with notification updates and publish the
    /// resulting setting only after commit.
    pub fn set_archived(
        &self,
        conn: &mut PgConnection,
        actor: &Actor,
        chat_id: i64,
        archived: bool,
    ) -> Result<(), AppError> {
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let (uid, chat_id) = (member.uid(), member.chat_id());
        let _update = lock_notification_update(uid);

        let setting = conn.transaction::<_, AppError, _>(|conn| {
            set_chat_archived(conn, chat_id, uid, archived)?;
            load_chat_notification_setting(conn, chat_id, uid)
        })?;
        publish_chat_notification_setting(&self.ws_registry, uid, setting);

        Ok(())
    }
}
