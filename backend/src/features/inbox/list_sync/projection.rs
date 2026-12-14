use std::collections::{HashMap, HashSet};

use diesel::{
    prelude::*,
    sql_types::{Array, BigInt},
};

use super::super::{
    chat_list::load_chat_rows_by_ids, read_receipts::visible_list_receipts, selection,
};
use crate::{
    errors::AppError,
    features::{
        chats::dto::groups::MembershipMessagePolicy,
        identity::{avatars::AvatarService, users::build_member_summary_map},
        inbox::dto::{
            conversations::{ConversationRef, UnreadCategory},
            list_sync::{ChatEntry, ListReadState, ListSyncRemoval, ThreadEntry},
        },
        media::storage::MediaStore,
        messages::{
            core::attach_metadata,
            message_previews::{load_message_previews, load_pin_targets},
            threads::{load_thread_rows_by_roots, ThreadListRow},
        },
    },
    models::{GroupKind, Message},
    schema::messages,
};

#[derive(Default)]
pub(super) struct Projection {
    pub(super) chats: Vec<ChatEntry>,
    pub(super) threads: Vec<ThreadEntry>,
    pub(super) unread_states: Vec<ListReadState>,
    pub(super) removed: Vec<ListSyncRemoval>,
}

/// Resolve visibility, list shape, and message metadata in the caller's read snapshot.
pub(super) fn project(
    conn: &mut PgConnection,
    uid: i32,
    scopes: &[ConversationRef],
    lightweight: &HashSet<ConversationRef>,
    account: &selection::Account,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<Projection, AppError> {
    let mut chat_ids = Vec::new();
    let mut thread_ids = Vec::new();
    let mut light_scopes = Vec::new();
    let mut full_scopes = HashSet::new();
    for &scope in scopes {
        if lightweight.contains(&scope) {
            light_scopes.push(scope);
        } else {
            full_scopes.insert(scope);
            if let Some(thread_id) = scope.thread_id {
                thread_ids.push(thread_id);
            } else {
                chat_ids.push(scope.chat_id);
            }
        }
    }

    // The full rows already authorize the conversation and contain its cursors.
    // Lightweight patches use only the smaller selection queries.
    let mut chat_rows: HashMap<_, _> =
        load_chat_rows_by_ids(conn, uid, &chat_ids, !account.show_membership_messages)?
            .into_iter()
            .map(|row| (row.row.chat_id, row))
            .collect();
    let mut thread_rows: HashMap<_, _> = load_thread_rows_by_roots(conn, uid, &thread_ids)?
        .into_iter()
        .filter_map(|row| {
            let scope = ConversationRef {
                chat_id: row.chat_id,
                thread_id: Some(row.thread_root_id),
            };
            full_scopes.contains(&scope).then_some((scope, row))
        })
        .collect();

    let mut prepared = selection::prepare_selected(
        conn,
        uid,
        &light_scopes,
        selection::Selection::List,
        Some(account),
    )?;
    prepared.extend(
        chat_rows
            .values()
            .map(|row| selection::list_chat(uid, row, account)),
    );
    prepared.extend(
        thread_rows
            .values()
            .map(|row| selection::list_thread(uid, row)),
    );
    let mut states: HashMap<_, _> = selection::with_activity(conn, prepared)?
        .into_iter()
        .map(|state| (state.conversation, state))
        .collect();
    let receipt_scopes: Vec<_> = states
        .iter()
        .filter_map(|(&scope, state)| (state.category != UnreadCategory::Group).then_some(scope))
        .collect();
    let mut receipts = visible_list_receipts(conn, uid, &receipt_scopes)?;

    let mut peer_uids: Vec<_> = chat_rows
        .values()
        .filter_map(|selected| {
            let row = &selected.row;
            dm_peer(uid, row.kind, row.dm_uid1, row.dm_uid2)
        })
        .chain(
            thread_rows
                .values()
                .filter_map(|row| dm_peer(uid, row.chat_kind, row.dm_uid1, row.dm_uid2)),
        )
        .collect();
    peer_uids.sort_unstable();
    peer_uids.dedup();
    let peers = if peer_uids.is_empty() {
        HashMap::new()
    } else {
        build_member_summary_map(conn, avatars, &peer_uids)?
    };
    let peer = |kind, first, second| {
        dm_peer(uid, kind, first, second).and_then(|peer_uid| peers.get(&peer_uid).cloned())
    };

    let (roots, mut latest): (Vec<_>, Vec<_>) = load_thread_messages(conn, &thread_rows)?
        .into_iter()
        .partition(|message| message.reply_root_id.is_none());
    let mut root_pin_targets = load_pin_targets(conn, &roots)?;
    let mut root_previews = load_message_previews(conn, roots, Some(avatars), |message| message.id);
    for root in root_previews.values_mut() {
        root.pin_target_preview = root_pin_targets.remove(&root.id).map(Box::new);
    }
    latest.extend(chat_rows.values_mut().filter_map(|selected| {
        let row = &mut selected.row;
        row.last_message.take().filter(|message| {
            message.chat_id == row.chat_id
                && message.reply_root_id.is_none()
                && message.is_published
                && message.deleted_at.is_none()
        })
    }));
    let mut latest_by_scope: HashMap<_, _> = if latest.is_empty() {
        HashMap::new()
    } else {
        futures::executor::block_on(attach_metadata(conn, latest, media, avatars, uid))?
            .into_iter()
            .map(|message| {
                (
                    ConversationRef {
                        chat_id: message.chat_id,
                        thread_id: message.reply_root_id,
                    },
                    message,
                )
            })
            .collect()
    };

    let mut result = Projection::default();
    for &scope in scopes {
        if let Some(state) = states.remove(&scope) {
            let read = ListReadState {
                state,
                peer_last_read_message_id: receipts.remove(&scope),
            };
            if lightweight.contains(&scope) {
                result.unread_states.push(read);
                continue;
            }
            if let Some(thread_id) = scope.thread_id {
                if let (Some(row), Some(root)) =
                    (thread_rows.remove(&scope), root_previews.remove(&thread_id))
                {
                    result.threads.push(ThreadEntry {
                        read,
                        chat_kind: row.chat_kind,
                        chat_name: row.chat_name,
                        chat_avatar: row
                            .chat_avatar_key
                            .as_deref()
                            .map(|key| media.public_url(key)),
                        thread_root_message: root,
                        peer: peer(row.chat_kind, row.dm_uid1, row.dm_uid2),
                        last_reply: latest_by_scope.remove(&scope),
                        reply_count: row.reply_count,
                        last_reply_at: row.last_reply_at,
                        subscribed_at: row.subscribed_at,
                    });
                    continue;
                }
            } else if let Some(selected) = chat_rows.remove(&scope.chat_id) {
                let row = selected.row;
                let last_message = latest_by_scope.remove(&scope);
                result.chats.push(ChatEntry {
                    read,
                    membership_message_policy: MembershipMessagePolicy {
                        visibility: row.membership_visibility,
                        can_view: row.membership_allowed,
                    },
                    name: row.name,
                    avatar: row.avatar_key.as_deref().map(|key| media.public_url(key)),
                    last_message_at: last_message.as_ref().map(|message| message.created_at),
                    last_message,
                    kind: row.kind,
                    peer: peer(row.kind, row.dm_uid1, row.dm_uid2),
                });
                continue;
            }
        }
        result.removed.push(ListSyncRemoval {
            chat_id: scope.chat_id,
            thread_id: scope.thread_id,
        });
    }
    Ok(result)
}

fn dm_peer(uid: i32, kind: GroupKind, first: Option<i32>, second: Option<i32>) -> Option<i32> {
    if kind != GroupKind::Dm {
        None
    } else if first == Some(uid) {
        second
    } else if second == Some(uid) {
        first
    } else {
        None
    }
}

/// Load roots and visible latest replies for all selected threads in one batch.
fn load_thread_messages(
    conn: &mut PgConnection,
    rows: &HashMap<ConversationRef, ThreadListRow>,
) -> QueryResult<Vec<Message>> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    #[derive(QueryableByName)]
    struct LatestReply {
        #[diesel(sql_type = BigInt)]
        id: i64,
    }

    let (chat_ids, mut ids): (Vec<_>, Vec<_>) = rows
        .values()
        .map(|row| (row.chat_id, row.thread_root_id))
        .unzip();
    // Root IDs are globally unique. Check the chat after LIMIT so PostgreSQL
    // uses (reply_root_id, id DESC) instead of sorting every reply by ID.
    let replies: Vec<LatestReply> = diesel::sql_query(
        "SELECT latest.id
         FROM unnest($1::bigint[], $2::bigint[]) AS scope(chat_id, thread_id)
         CROSS JOIN LATERAL (
             SELECT id, chat_id FROM messages
             WHERE reply_root_id = scope.thread_id AND is_published AND deleted_at IS NULL
             ORDER BY id DESC LIMIT 1
         ) latest
         WHERE latest.chat_id = scope.chat_id",
    )
    .bind::<Array<BigInt>, _>(chat_ids)
    .bind::<Array<BigInt>, _>(&ids)
    .load(conn)?;
    ids.extend(replies.into_iter().map(|row| row.id));
    messages::table
        .filter(messages::id.eq_any(ids))
        .select(Message::as_select())
        .load(conn)
}
