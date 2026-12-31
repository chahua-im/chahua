use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    io,
    sync::Arc,
};

use diesel::prelude::*;

use crate::{
    constants::MAX_FRAME_BYTES,
    errors::AppError,
    features::messages::{
        dto::{
            message_sync::{
                MessageSyncBatch, MessageSyncPageParams, MessageSyncPageResult, MessageSyncReady,
                MessageSyncReset, MessageSyncResumeParams, MessageSyncRevoked,
                ThreadDiscoveryParams, ThreadDiscoverySnapshot,
            },
            ListMessagesQuery,
        },
        operations::load_history,
        threads::activity,
    },
    models::GroupKind,
    schema::{group_membership, groups},
    services::{events::ServerWsMessage, sync_projection::check_projection},
};

use super::{replay::ResumeCheck, Advance, ReplayService, SyncSubscription};

const CHUNK_LIMIT: usize = 128;

#[derive(Debug)]
pub(crate) enum SyncError {
    Protocol(&'static str),
    Backend(AppError),
    Delivery,
}

impl From<AppError> for SyncError {
    fn from(error: AppError) -> Self {
        Self::Backend(error)
    }
}

pub(crate) trait SyncSink {
    fn send(
        &mut self,
        frame: &ServerWsMessage,
    ) -> impl Future<Output = Result<(), SyncError>> + Send;
}

#[derive(Default)]
struct Manifest {
    bytes: usize,
    named: BTreeMap<i64, (Option<String>, bool)>,
    priority: Option<i64>,
}

/// Both transports serialize operations on this driver, including enqueuing
/// their results. Registry wakes never need to take the driver's lock.
pub(crate) struct SyncDriver {
    uid: i32,
    replay: ReplayService,
    subscription: Arc<SyncSubscription>,
    manifest: Option<Manifest>,
    installed: HashMap<i64, String>,
}

impl SyncDriver {
    pub(crate) fn new(
        uid: i32,
        replay: ReplayService,
        subscription: Arc<SyncSubscription>,
    ) -> Self {
        Self {
            uid,
            replay,
            subscription,
            manifest: Some(Manifest::default()),
            installed: HashMap::new(),
        }
    }

    pub(crate) fn is_resumed(&self) -> bool {
        self.manifest.is_none()
    }

    pub(crate) async fn resume(
        &mut self,
        params: MessageSyncResumeParams,
        mut send: impl SyncSink,
    ) -> Result<(), SyncError> {
        let manifest = self
            .manifest
            .as_mut()
            .ok_or(SyncError::Protocol("message sync was already resumed"))?;
        if params.chats.len() > CHUNK_LIMIT {
            return Err(SyncError::Protocol(
                "message sync resume chunk has more than 128 chats",
            ));
        }
        let mut budget = ManifestBudget(MAX_FRAME_BYTES - manifest.bytes);
        serde_json::to_writer(&mut budget, &params)
            .map_err(|_| SyncError::Protocol("message sync manifest exceeds the frame limit"))?;
        manifest.bytes = MAX_FRAME_BYTES - budget.0;
        if let Some(chat_id) = params.thread_discovery_chat_id {
            self.replay.discovery_chat = Some(chat_id);
        }
        if let Some(priority) = params.priority_chat_id {
            manifest.priority = Some(priority);
        }
        manifest.named.extend(
            params
                .chats
                .into_iter()
                .map(|entry| (entry.chat_id, (entry.cursor, true))),
        );
        if !params.last {
            return Ok(());
        }

        let mut manifest = self
            .manifest
            .take()
            .expect("resume manifest exists until last chunk");
        let uid = self.uid;
        let memberships = self
            .replay
            .snapshot(move |_, conn| {
                Ok(group_membership::table
                    .filter(group_membership::uid.eq(uid))
                    .select(group_membership::chat_id)
                    .load::<i64>(conn)?)
            })
            .await?;
        for chat_id in memberships {
            manifest.named.entry(chat_id).or_insert((None, false));
        }
        self.subscription.attach(manifest.named.keys().copied());
        let priority = manifest
            .priority
            .and_then(|id| manifest.named.remove_entry(&id));
        let mut pending = priority.into_iter().chain(manifest.named).peekable();
        while pending.peek().is_some() {
            let batch: Vec<_> = pending.by_ref().take(CHUNK_LIMIT).collect();
            let positions = if batch.len() == 1 {
                None
            } else {
                let ids: Vec<_> = batch.iter().map(|(id, _)| *id).collect();
                Some(
                    self.replay
                        .snapshot(move |_, conn| {
                            Ok(ReplayService::resume_positions(conn, uid, &ids)?)
                        })
                        .await?,
                )
            };
            for (chat_id, (cursor, named)) in batch {
                let check = positions.as_ref().map_or(ResumeCheck::Replay, |positions| {
                    self.replay
                        .resume_check(positions.get(&chat_id), cursor.as_deref())
                });
                let advance = match check {
                    ResumeCheck::Complete(result) => result,
                    // Revalidate membership, visibility and retention in the
                    // same snapshot as the messages, after any earlier sends.
                    ResumeCheck::Replay => {
                        self.replay.advance(uid, chat_id, cursor.clone()).await?
                    }
                };
                self.resume_chat(chat_id, cursor, named, advance, &mut send)
                    .await?;
            }
        }
        // The RPC worker may have received a notification before resume. The
        // dirty IDs were left alone and must run now, even without another wake.
        self.subscription.notify_if_dirty();
        Ok(())
    }

    async fn resume_chat(
        &mut self,
        chat_id: i64,
        cursor: Option<String>,
        named: bool,
        advance: Advance,
        send: &mut impl SyncSink,
    ) -> Result<(), SyncError> {
        match advance {
            Advance::Unchanged => {
                let frame = ServerWsMessage::MessageSyncReady(MessageSyncReady {
                    chat_id,
                    cursor: cursor.expect("continuous resume requires a cursor"),
                });
                send.send(&frame).await?;
                let ServerWsMessage::MessageSyncReady(payload) = frame else {
                    unreachable!()
                };
                self.installed.insert(chat_id, payload.cursor);
            }
            Advance::Batch { .. } => {
                self.apply(chat_id, cursor, advance, named, send).await?;
                send.send(&ServerWsMessage::MessageSyncReady(MessageSyncReady {
                    chat_id,
                    cursor: self.installed[&chat_id].clone(),
                }))
                .await?;
            }
            _ => self.apply(chat_id, cursor, advance, named, send).await?,
        }
        Ok(())
    }

    pub(crate) async fn drain(&mut self, mut send: impl SyncSink) -> Result<(), SyncError> {
        if self.subscription.is_closed() {
            return Err(SyncError::Delivery);
        }
        if !self.is_resumed() {
            return Ok(());
        }
        for chat_id in self.subscription.take_dirty() {
            let cursor = self.installed.get(&chat_id).cloned();
            let attached = cursor.is_some();
            // Attach before checking membership. A concurrent settings change
            // must see either this attachment or the read's newer snapshot.
            if !attached {
                self.subscription.attach([chat_id]);
            }
            let advance = self
                .replay
                .advance(self.uid, chat_id, cursor.clone())
                .await?;
            self.apply(chat_id, cursor, advance, attached, &mut send)
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn page(
        &mut self,
        params: MessageSyncPageParams,
        mut send: impl SyncSink,
    ) -> Result<(), SyncError> {
        if !self.is_resumed() {
            return Err(SyncError::Protocol("message sync resume is not complete"));
        }
        let MessageSyncPageParams {
            request_id,
            chat_id,
            thread_id,
            before,
            after,
            around,
            max,
        } = params;
        let mut result = MessageSyncPageResult {
            request_id,
            chat_id,
            at: None,
            page: None,
        };
        result.page = self
            .aligned_read(chat_id, &mut send, move |service, conn, uid| {
                futures::executor::block_on(load_history(
                    uid,
                    chat_id,
                    ListMessagesQuery {
                        before,
                        after,
                        around,
                        max,
                        thread_id,
                    },
                    conn,
                    &service.media,
                    &service.avatars,
                ))
            })
            .await?;
        result.at = self.installed.get(&chat_id).cloned();
        send.send(&ServerWsMessage::MessageSyncPageResult(result))
            .await
    }

    pub(crate) async fn discovery(
        &mut self,
        params: ThreadDiscoveryParams,
        mut send: impl SyncSink,
    ) -> Result<(), SyncError> {
        if !self.is_resumed() {
            return Err(SyncError::Protocol("message sync resume is not complete"));
        }
        let ThreadDiscoveryParams {
            request_id,
            chat_id,
            stop,
        } = params;
        let mut result = ThreadDiscoverySnapshot {
            request_id,
            chat_id,
            at: None,
            server_now: chrono::Utc::now(),
            items: Vec::new(),
        };
        if stop {
            if self.replay.discovery_chat == Some(chat_id) {
                self.replay.discovery_chat = None;
            }
        } else {
            let data = self
                .aligned_read(chat_id, &mut send, move |service, conn, _| {
                    if groups::table
                        .find(chat_id)
                        .select(groups::kind)
                        .first::<GroupKind>(conn)?
                        != GroupKind::Group
                    {
                        return Ok(None);
                    }
                    let now = chrono::Utc::now();
                    let items = activity::snapshot(conn, chat_id, now, &service.avatars)?;
                    Ok(Some((now, items)))
                })
                .await?;
            if let Some((now, items)) = data.flatten() {
                result.at = self.installed.get(&chat_id).cloned();
                result.server_now = now;
                result.items = items;
                self.replay.discovery_chat = Some(chat_id);
            }
        }
        send.send(&ServerWsMessage::ThreadDiscoverySnapshot(result))
            .await
    }

    /// Serialize the checkpoint advance and the aligned read on this connection.
    /// No database connection is held across the network send.
    async fn aligned_read<T: Send + 'static>(
        &mut self,
        chat_id: i64,
        send: &mut impl SyncSink,
        read: impl FnOnce(&ReplayService, &mut PgConnection, i32) -> Result<T, AppError>
            + Send
            + 'static,
    ) -> Result<Option<T>, SyncError> {
        let Some(cursor) = self.installed.get(&chat_id).cloned() else {
            return Ok(None);
        };
        let uid = self.uid;
        let (advance, cursor, data) = self
            .replay
            .snapshot(move |service, conn| {
                let advance = service.advance_in_snapshot(conn, uid, chat_id, Some(&cursor))?;
                let data = if matches!(advance, Advance::Revoked) {
                    None
                } else {
                    let data = read(service, conn, uid)?;
                    check_projection(conn)?;
                    Some(data)
                };
                Ok((advance, cursor, data))
            })
            .await?;
        self.apply(chat_id, Some(cursor), advance, true, send)
            .await?;
        Ok(data)
    }

    async fn apply(
        &mut self,
        chat_id: i64,
        from: Option<String>,
        advance: Advance,
        report_revoked: bool,
        send: &mut impl SyncSink,
    ) -> Result<(), SyncError> {
        let event = match advance {
            Advance::Revoked => {
                if report_revoked {
                    send.send(&ServerWsMessage::MessageSyncRevoked(MessageSyncRevoked {
                        chat_id,
                    }))
                    .await?;
                }
                if self.replay.discovery_chat == Some(chat_id) {
                    self.replay.discovery_chat = None;
                }
                self.subscription.detach(chat_id);
                self.installed.remove(&chat_id);
                return Ok(());
            }
            Advance::Unchanged => {
                // A continuous resume without a batch installs at Ready instead.
                return Ok(());
            }
            Advance::Reset {
                cursor,
                reason,
                messages_unchanged,
            } => ServerWsMessage::MessageSyncReset(MessageSyncReset {
                chat_id,
                cursor,
                reason,
                messages_unchanged: messages_unchanged.then_some(true),
            }),
            Advance::Batch { to, changes } => ServerWsMessage::MessageSyncBatch(MessageSyncBatch {
                chat_id,
                from: from.expect("batch requires a previous cursor"),
                to,
                changes,
            }),
        };
        send.send(&event).await?;
        let cursor = match event {
            ServerWsMessage::MessageSyncReset(payload) => payload.cursor,
            ServerWsMessage::MessageSyncBatch(payload) => payload.to,
            _ => unreachable!(),
        };
        self.installed.insert(chat_id, cursor);
        Ok(())
    }
}

struct ManifestBudget(usize);

impl io::Write for ManifestBudget {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(buf.len())
            .ok_or(io::ErrorKind::FileTooLarge)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
