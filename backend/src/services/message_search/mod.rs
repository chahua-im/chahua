use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fmt::Write as _;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use diesel::prelude::*;
use diesel::PgConnection;
use futures::io::Cursor;
use meilisearch_sdk::client::Client;
use meilisearch_sdk::documents::DocumentsQuery;
use meilisearch_sdk::errors::Error as MeiliError;
use meilisearch_sdk::search::Selectors;
use meilisearch_sdk::settings::{
    FilterFeatureModes, FilterFeatures, FilterableAttribute, FilterableAttributesSettings, Settings,
};
use meilisearch_sdk::task_info::TaskInfo;
use meilisearch_sdk::tasks::Task;
use serde::{Deserialize, Serialize};
use tokio::time::{timeout_at, Instant as TokioInstant};
use tokio::{runtime::Handle, sync::mpsc, task::spawn_blocking};

use crate::models::{Message, MessageType};
use crate::schema::messages;
use crate::state::DbPool;
mod metrics;
pub use metrics::MessageSearchMetrics;

pub const DEFAULT_INDEX_UID: &str = "messages_v1";
const LIVE_BATCH_SIZE: usize = 200;

// Leave room below the default Meilisearch request limit (100 MB).
const MAX_INDEX_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;

const SEARCHABLE_ATTRIBUTES: &[&str] = &["text"];
const SORTABLE_ATTRIBUTES: &[&str] = &["createdAtMillis"];
const RANKING_RULES: &[&str] = &[
    // `sort` is ignored for relevance searches that do not pass a sort parameter,
    // but should dominate when the user explicitly asks for newest results.
    "sort",
    "words",
    "typo",
    "proximity",
    "attributeRank",
    "wordPosition",
    "exactness",
    // Default relevance search should use recency only after text relevance ties.
    "createdAtMillis:desc",
];
const DISPLAYED_ATTRIBUTES: &[&str] = &["id", "messageId", "chatId", "createdAtMillis", "version"];
const INDEX_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const TASK_WAIT_INTERVAL: Duration = Duration::from_millis(50);
const TASK_WAIT_TIMEOUT: Duration = Duration::from_secs(30);
const REINDEX_TIMEOUT: Duration = Duration::from_secs(120);
const SETUP_TASK_WAIT_TIMEOUT: Duration = Duration::from_secs(15 * 60);

fn settings_update(current: Settings) -> Option<Settings> {
    fn changed<T: PartialEq>(current: Option<T>, desired: T) -> Option<T> {
        (current.as_ref() != Some(&desired)).then_some(desired)
    }

    let equality_fields = [
        "chatId",
        "senderUid",
        "hasAttachment",
        "hasLink",
        "timelineScopes",
    ];
    let strings = |values: &[&str]| values.iter().map(|value| (*value).to_owned()).collect();
    let rule = |names: &[&str], equality| {
        FilterableAttribute::Settings(FilterableAttributesSettings {
            attribute_patterns: strings(names),
            features: FilterFeatures {
                facet_search: false,
                filter: FilterFeatureModes {
                    equality,
                    comparison: !equality,
                },
            },
        })
    };
    let update = Settings {
        searchable_attributes: changed(
            current.searchable_attributes,
            strings(SEARCHABLE_ATTRIBUTES),
        ),
        filterable_attributes: changed(
            current.filterable_attributes,
            vec![
                rule(&equality_fields, true),
                rule(&["createdAtMillis"], false),
            ],
        ),
        sortable_attributes: changed(current.sortable_attributes, strings(SORTABLE_ATTRIBUTES)),
        ranking_rules: changed(current.ranking_rules, strings(RANKING_RULES)),
        displayed_attributes: changed(current.displayed_attributes, strings(DISPLAYED_ATTRIBUTES)),
        ..Settings::default()
    };
    (update.searchable_attributes.is_some()
        || update.filterable_attributes.is_some()
        || update.sortable_attributes.is_some()
        || update.ranking_rules.is_some()
        || update.displayed_attributes.is_some())
    .then_some(update)
}

#[derive(Clone)]
pub struct MessageSearchConfig {
    pub meili_url: String,
    pub meili_master_key: String,
    pub index_uid: String,
}

#[derive(Clone)]
pub struct MessageSearchService {
    client: Client,
    index_uid: String,
    metrics: Arc<MessageSearchMetrics>,
    setup_ready: Arc<AtomicBool>,
    indexer: Arc<OnceLock<mpsc::UnboundedSender<IndexRequest>>>,
}

struct IndexRequest {
    message_ids: Vec<i64>,
    enqueued_at: Instant,
}

struct IndexWrite {
    operation: &'static str,
    document_count: usize,
    task: Result<TaskInfo, MessageSearchError>,
}

#[derive(Default)]
struct UpsertBatch {
    body: Vec<u8>,
    document_count: usize,
}

impl UpsertBatch {
    fn push(
        &mut self,
        document: MessageSearchDocument,
        max_documents: usize,
        max_bytes: usize,
    ) -> Result<Option<Self>, MessageSearchError> {
        let start = self.body.len();
        if let Err(err) = serde_json::to_writer(&mut self.body, &document) {
            self.body.truncate(start);
            return Err(MessageSearchError::DocumentEncoding(err));
        }
        self.body.push(b'\n');
        let bytes = self.body.len() - start;
        if bytes > max_bytes {
            self.body.truncate(start);
            return Err(MessageSearchError::DocumentTooLarge {
                id: document.id,
                bytes,
            });
        }
        if self.body.len() > max_bytes || self.document_count == max_documents {
            let next_body = self.body.split_off(start);
            return Ok(Some(std::mem::replace(
                self,
                Self {
                    body: next_body,
                    document_count: 1,
                },
            )));
        }
        self.document_count += 1;
        Ok(None)
    }
}

#[derive(Debug)]
pub enum MessageSearchError {
    Meili(MeiliError),
    Db(diesel::result::Error),
    Pool(diesel::r2d2::PoolError),
    Join(tokio::task::JoinError),
    TaskFailed(String),
    DocumentEncoding(serde_json::Error),
    DocumentTooLarge { id: String, bytes: usize },
    SubmissionBudgetExhausted,
    SubmissionTimedOut,
    InvalidPrimaryKey(Option<String>),
    NotReady,
}

impl fmt::Display for MessageSearchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Meili(err) => write!(f, "meilisearch error: {err}"),
            Self::Db(err) => write!(f, "database error: {err}"),
            Self::Pool(err) => write!(f, "database pool error: {err}"),
            Self::Join(err) => write!(f, "message search blocking task failed: {err}"),
            Self::TaskFailed(task) => write!(f, "meilisearch task failed: {task}"),
            Self::DocumentEncoding(err) => write!(f, "cannot encode search document: {err}"),
            Self::DocumentTooLarge { id, bytes } => {
                write!(
                    f,
                    "search document {id} is {bytes} bytes and exceeds the index payload limit"
                )
            }
            Self::SubmissionBudgetExhausted => {
                write!(
                    f,
                    "Meilisearch submission deadline elapsed before sending this batch"
                )
            }
            Self::SubmissionTimedOut => write!(
                f,
                "Meilisearch write submission timed out; outcome unknown, reindex after recovery"
            ),
            Self::InvalidPrimaryKey(key) => {
                write!(
                    f,
                    "message search index primary key must be id, got {key:?}"
                )
            }
            Self::NotReady => write!(f, "message search index setup is not complete"),
        }
    }
}

impl std::error::Error for MessageSearchError {}

impl From<MeiliError> for MessageSearchError {
    fn from(err: MeiliError) -> Self {
        Self::Meili(err)
    }
}

impl From<diesel::result::Error> for MessageSearchError {
    fn from(err: diesel::result::Error) -> Self {
        Self::Db(err)
    }
}

impl From<diesel::r2d2::PoolError> for MessageSearchError {
    fn from(err: diesel::r2d2::PoolError) -> Self {
        Self::Pool(err)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageSearchDocument {
    pub id: String,
    pub message_id: String,
    pub chat_id: String,
    pub timeline_scopes: Vec<String>,
    pub sender_uid: i32,
    pub created_at_millis: i64,
    pub version: i64,
    pub has_attachment: bool,
    pub has_link: bool,
    pub text: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageSearchHitDocument {
    message_id: String,
    version: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchHitCandidate {
    pub message_id: i64,
    pub version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageSearchCandidatePage {
    pub candidates: Vec<SearchHitCandidate>,
    pub next_offset: Option<usize>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SearchCandidateDropCounts {
    pub missing_db_row: usize,
    pub wrong_chat: usize,
    pub not_searchable: usize,
    pub stale_version: usize,
    pub filter_mismatch: usize,
}

#[derive(Debug, Clone)]
pub struct AuthoritativeSearchHits {
    pub messages: Vec<Message>,
    pub drops: SearchCandidateDropCounts,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum MessageSearchSort {
    Relevance,
    Newest,
}

impl MessageSearchSort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Relevance => "relevance",
            Self::Newest => "newest",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ThreadScope {
    #[default]
    Any,
    MainTimeline,
    Thread(i64),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MessageSearchFilter {
    /// Sorted, deduplicated chats the requester may search; never empty when searching.
    pub chat_ids: Vec<i64>,
    pub thread: ThreadScope,
    pub sender_uid: Option<i32>,
    pub created_from_millis: Option<i64>,
    pub created_before_millis: Option<i64>,
    pub has_attachment: bool,
    pub has_link: bool,
}

impl MessageSearchFilter {
    fn meili_expression(&self) -> String {
        let mut expression = String::from("chatId IN [");
        for (index, chat_id) in self.chat_ids.iter().enumerate() {
            if index != 0 {
                expression.push_str(", ");
            }
            write!(expression, r#""{chat_id}""#).unwrap();
        }
        expression.push(']');

        match self.thread {
            ThreadScope::Any => {}
            ThreadScope::MainTimeline => expression.push_str(r#" AND timelineScopes = "main""#),
            ThreadScope::Thread(id) => {
                write!(expression, r#" AND timelineScopes = "{id}""#).unwrap()
            }
        }
        if let Some(uid) = self.sender_uid {
            write!(expression, " AND senderUid = {uid}").unwrap();
        }
        if let Some(from) = self.created_from_millis {
            write!(expression, " AND createdAtMillis >= {from}").unwrap();
        }
        if let Some(before) = self.created_before_millis {
            write!(expression, " AND createdAtMillis < {before}").unwrap();
        }
        if self.has_attachment {
            expression.push_str(" AND hasAttachment = true");
        }
        if self.has_link {
            expression.push_str(" AND hasLink = true");
        }
        expression
    }

    fn matches(&self, document: &MessageSearchDocument) -> bool {
        let thread_matches = match self.thread {
            ThreadScope::Any => true,
            ThreadScope::MainTimeline => {
                document.timeline_scopes.iter().any(|scope| scope == "main")
            }
            ThreadScope::Thread(id) => document.timeline_scopes.contains(&id.to_string()),
        };
        thread_matches
            && self.sender_uid.is_none_or(|uid| document.sender_uid == uid)
            && self
                .created_from_millis
                .is_none_or(|from| document.created_at_millis >= from)
            && self
                .created_before_millis
                .is_none_or(|before| document.created_at_millis < before)
            && (!self.has_attachment || document.has_attachment)
            && (!self.has_link || document.has_link)
    }
}

impl MessageSearchService {
    pub fn new(
        config: MessageSearchConfig,
        metrics: Arc<MessageSearchMetrics>,
    ) -> Result<Self, MessageSearchError> {
        let client = Client::new(config.meili_url, Some(config.meili_master_key))?;
        Ok(Self {
            client,
            index_uid: config.index_uid,
            metrics,
            setup_ready: Arc::new(AtomicBool::new(false)),
            indexer: Arc::new(OnceLock::new()),
        })
    }

    fn index(&self) -> meilisearch_sdk::indexes::Index {
        self.client.index(&self.index_uid)
    }

    pub async fn ensure_healthy(&self) -> Result<(), MessageSearchError> {
        self.client.health().await?;
        Ok(())
    }

    pub async fn ensure_ready(&self) -> Result<(), MessageSearchError> {
        self.ensure_healthy().await?;
        self.ensure_index_and_settings().await?;
        self.mark_setup_ready();
        Ok(())
    }

    pub fn start_setup_best_effort(self: &Arc<Self>) {
        let service = self.clone();
        tokio::spawn(async move {
            if let Err(err) = service.ensure_ready().await {
                tracing::warn!(
                    index_uid = service.index_uid.as_str(),
                    ?err,
                    "message search index setup failed"
                );
            } else {
                tracing::info!(
                    index_uid = service.index_uid.as_str(),
                    "message search index setup completed"
                );
            }
        });
    }

    pub fn is_setup_ready(&self) -> bool {
        self.setup_ready.load(Ordering::Acquire)
    }

    fn mark_setup_ready(&self) {
        self.setup_ready.store(true, Ordering::Release);
    }

    async fn ensure_index_and_settings(&self) -> Result<(), MessageSearchError> {
        self.ensure_index_exists().await?;
        self.apply_settings().await?;
        Ok(())
    }

    pub async fn search_candidates(
        &self,
        query: Option<&str>,
        filter: &MessageSearchFilter,
        sort: MessageSearchSort,
        limit: usize,
        offset: usize,
    ) -> Result<MessageSearchCandidatePage, MessageSearchError> {
        if !self.is_setup_ready() {
            return Err(MessageSearchError::NotReady);
        }

        let expression = filter.meili_expression();
        let sort_fields = ["createdAtMillis:desc"];
        let attributes_to_retrieve = DISPLAYED_ATTRIBUTES;
        let index = self.index();
        let mut search = index.search();

        search
            .with_query(query.unwrap_or(""))
            .with_filter(&expression)
            .with_limit(limit)
            .with_offset(offset)
            .with_attributes_to_retrieve(Selectors::Some(attributes_to_retrieve));
        if sort == MessageSearchSort::Newest {
            search.with_sort(&sort_fields);
        }

        let result = search.execute::<MessageSearchHitDocument>().await?;
        let candidates = result
            .hits
            .into_iter()
            .filter_map(|hit| {
                let message_id = hit.result.message_id.parse::<i64>().ok()?;
                Some(SearchHitCandidate {
                    message_id,
                    version: hit.result.version,
                })
            })
            .collect::<Vec<_>>();

        let next_offset = result
            .estimated_total_hits
            .and_then(|total| (offset + limit < total).then_some(offset + limit))
            .or_else(|| (candidates.len() == limit).then_some(offset + limit));

        Ok(MessageSearchCandidatePage {
            candidates,
            next_offset,
        })
    }

    pub fn index_messages(&self, message_ids: Vec<i64>) {
        if message_ids.is_empty() {
            return;
        }

        let count = message_ids.len();
        let request = IndexRequest {
            message_ids,
            enqueued_at: Instant::now(),
        };
        if self
            .indexer
            .get()
            .is_none_or(|sender| sender.send(request).is_err())
        {
            tracing::error!(count, "message search indexer is not running");
        }
    }

    pub fn start_indexer(self: &Arc<Self>, db: DbPool) {
        let (sender, mut receiver) = mpsc::unbounded_channel::<IndexRequest>();
        if self.indexer.set(sender).is_err() {
            return;
        }

        let service = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(IndexRequest {
                mut message_ids,
                enqueued_at,
            }) = receiver.recv().await
            {
                let mut started_at = enqueued_at;
                while let Ok(request) = receiver.try_recv() {
                    started_at = started_at.min(request.enqueued_at);
                    message_ids.extend(request.message_ids);
                }

                // A settings rebuild can take longer than a document write may wait.
                while !service.is_setup_ready() {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }

                message_ids.sort_unstable();
                message_ids.dedup();
                for chunk in message_ids.chunks(LIVE_BATCH_SIZE) {
                    let count = chunk.len();
                    let ids = chunk.to_vec();
                    let worker = Arc::clone(&service);
                    let db = db.clone();
                    let runtime = Handle::current();
                    let result = spawn_blocking(move || {
                        let mut conn = db.get()?;
                        conn.transaction::<_, MessageSearchError, _>(|conn| {
                            acquire_write_lock(conn)?;
                            let (documents, deletes) = plan_live_index_writes(conn, ids)?;
                            Ok(runtime.block_on(worker.submit_writes(
                                documents,
                                deletes,
                                LIVE_BATCH_SIZE,
                                INDEX_REQUEST_TIMEOUT,
                            )))
                        })
                    })
                    .await;
                    let result = match result {
                        Ok(Ok(writes)) => {
                            service
                                .finish_writes(writes, started_at, TASK_WAIT_TIMEOUT)
                                .await
                        }
                        Ok(Err(err)) => Err(err),
                        Err(err) => Err(MessageSearchError::Join(err)),
                    };
                    if let Err(err) = result {
                        tracing::error!(?err, count, "message search index update failed");
                    }
                }
            }
        });
    }

    pub async fn run_reindex(
        &self,
        db: &DbPool,
        batch_size: u32,
    ) -> Result<usize, MessageSearchError> {
        let started_at = Instant::now();
        let result = self.run_reindex_inner(db, batch_size).await;
        let (result_label, document_count) = match &result {
            Ok((indexed, 0)) => ("success", *indexed),
            Ok((indexed, failed_batches)) => {
                tracing::warn!(
                    indexed,
                    failed_batches,
                    "message search reindex finished with incomplete batches"
                );
                ("failure", *indexed)
            }
            Err(_) => ("failure", 0),
        };
        self.metrics.record_reindex(
            result_label,
            started_at.elapsed().as_secs_f64(),
            document_count,
        );
        result.map(|(indexed, _)| indexed)
    }

    async fn run_reindex_inner(
        &self,
        db: &DbPool,
        batch_size: u32,
    ) -> Result<(usize, usize), MessageSearchError> {
        self.ensure_index_and_settings().await?;

        let boundary = {
            let db = db.clone();
            spawn_blocking(move || {
                let mut conn = db.get()?;
                let boundary = messages::table
                    .select(diesel::dsl::max(messages::id))
                    .first::<Option<i64>>(&mut conn)?;
                Ok::<_, MessageSearchError>(boundary)
            })
            .await
            .map_err(MessageSearchError::Join)??
        };
        let Some(boundary) = boundary else {
            return Ok((0, 0));
        };
        tracing::info!(boundary, "message search reindex started");

        let mut after_id = i64::MIN;
        let mut indexed = 0;
        let mut failed_batches = 0;
        let mut rows_per_second = None;
        while after_id < boundary {
            let started_at = Instant::now();
            let service = self.clone();
            let db = db.clone();
            let runtime = Handle::current();
            let batch = spawn_blocking(move || {
                let mut conn = db.get()?;
                conn.transaction::<_, MessageSearchError, _>(|conn| {
                    acquire_write_lock(conn)?;
                    let rows = load_reindex_batch(conn, after_id, boundary, i64::from(batch_size))?;
                    let Some(last) = rows.last() else {
                        return Ok(None);
                    };
                    let hi = last.id;
                    let mut min_created_ms = last.created_at.timestamp_millis();
                    let mut max_created_ms = min_created_ms;
                    let ids: Vec<_> = rows
                        .iter()
                        .map(|row| {
                            let created_ms = row.created_at.timestamp_millis();
                            min_created_ms = min_created_ms.min(created_ms);
                            max_created_ms = max_created_ms.max(created_ms);
                            row.id
                        })
                        .collect();
                    let row_count = ids.len();
                    let row_ids: HashSet<_> = ids.iter().copied().collect();
                    let (documents, mut deletes) = plan_index_writes(&ids, rows);
                    let upserted = documents.len();
                    let writes = runtime.block_on(async {
                        // Allow for time skew between nodes that assign message IDs.
                        const MARGIN_MS: i64 = 60_000;
                        let indexed = tokio::time::timeout(
                            REINDEX_TIMEOUT,
                            service.document_ids_created_between(
                                min_created_ms - MARGIN_MS,
                                max_created_ms + MARGIN_MS,
                            ),
                        )
                        .await
                        .map_err(|_| MeiliError::Timeout)??;
                        deletes.extend(orphan_ids(after_id, hi, &row_ids, indexed));
                        Ok::<_, MessageSearchError>(
                            service
                                .submit_writes(
                                    documents,
                                    deletes,
                                    batch_size as usize,
                                    REINDEX_TIMEOUT,
                                )
                                .await,
                        )
                    });
                    Ok(Some((hi, row_count, upserted, writes)))
                })
            })
            .await
            .map_err(MessageSearchError::Join)??;

            let Some((hi, row_count, upserted, writes)) = batch else {
                break;
            };
            let outcome = match writes {
                Ok(writes) => {
                    self.finish_writes(writes, started_at, REINDEX_TIMEOUT)
                        .await
                }
                Err(err) => Err(err),
            };
            match outcome {
                Ok(()) => indexed += upserted,
                Err(err) => {
                    failed_batches += 1;
                    tracing::error!(
                        after_id,
                        last_id = hi,
                        row_count,
                        ?err,
                        "message search reindex batch failed; continuing"
                    );
                }
            }
            let rate = reindex_rows_per_second(rows_per_second, row_count, started_at.elapsed());
            rows_per_second = Some(rate);
            after_id = hi;
            tracing::info!(
                last_id = hi,
                indexed,
                failed_batches,
                rows_per_second = rate,
                "message search reindex batch completed"
            );
        }

        Ok((indexed, failed_batches))
    }

    async fn document_ids_created_between(
        &self,
        from_ms: i64,
        to_ms: i64,
    ) -> Result<Vec<i64>, MessageSearchError> {
        #[derive(Deserialize)]
        struct IndexedId {
            id: String,
        }

        const PAGE_SIZE: usize = 1_000;
        let index = self.index();
        let filter = format!("createdAtMillis >= {from_ms} AND createdAtMillis <= {to_ms}");
        let mut query = DocumentsQuery::new(&index);
        query
            .with_filter(&filter)
            .with_fields(["id"])
            .with_limit(PAGE_SIZE);
        let mut ids = Vec::new();
        for offset in (0..).step_by(PAGE_SIZE) {
            let page = query.with_offset(offset).execute::<IndexedId>().await?;
            let last_page = page.results.len() < PAGE_SIZE;
            ids.extend(
                page.results
                    .into_iter()
                    .filter_map(|document| document.id.parse::<i64>().ok()),
            );
            if last_page {
                break;
            }
        }
        Ok(ids)
    }

    async fn ensure_index_exists(&self) -> Result<(), MessageSearchError> {
        match self.client.get_index(&self.index_uid).await {
            Ok(mut index) => {
                let primary_key = index.get_primary_key().await?.map(str::to_string);
                match primary_key.as_deref() {
                    Some("id") => Ok(()),
                    None => {
                        self.wait_for_setup_task(index.set_primary_key("id").await?)
                            .await
                    }
                    Some(_) => Err(MessageSearchError::InvalidPrimaryKey(primary_key)),
                }
            }
            Err(_) => {
                let task = self
                    .client
                    .create_index(&self.index_uid, Some("id"))
                    .await?;
                self.wait_for_setup_task(task).await
            }
        }
    }

    async fn apply_settings(&self) -> Result<(), MessageSearchError> {
        let index = self.index();
        let current = index.get_settings().await?;
        if let Some(update) = settings_update(current) {
            self.wait_for_setup_task(index.set_settings(&update).await?)
                .await?;
        }
        Ok(())
    }

    // Meilisearch applies document writes in enqueue order. Hold the database
    // lock through submission, but release it before polling the task IDs.
    async fn submit_writes(
        &self,
        documents: Vec<MessageSearchDocument>,
        deletes: Vec<i64>,
        max_documents: usize,
        timeout: Duration,
    ) -> Vec<IndexWrite> {
        let index = self.index();
        let mut writes = Vec::with_capacity(2);
        let deadline = TokioInstant::now() + timeout;
        let submit = |batch: UpsertBatch| {
            submit_index_write(
                "upsert",
                batch.document_count,
                deadline,
                index.add_documents_ndjson(Cursor::new(batch.body), Some("id")),
            )
        };
        let mut batch = UpsertBatch::default();
        for document in documents {
            match batch.push(document, max_documents, MAX_INDEX_PAYLOAD_BYTES) {
                Ok(Some(full)) => writes.push(submit(full).await),
                Ok(None) => {}
                Err(err) => writes.push(IndexWrite {
                    operation: "upsert",
                    document_count: 1,
                    task: Err(err),
                }),
            }
        }
        if batch.document_count != 0 {
            writes.push(submit(batch).await);
        }

        // Give deletes their own budget even when an upsert failed or timed out.
        let deadline = TokioInstant::now() + timeout;
        for chunk in deletes.chunks(max_documents) {
            let ids: Vec<_> = chunk.iter().map(i64::to_string).collect();
            writes.push(
                submit_index_write("delete", ids.len(), deadline, index.delete_documents(&ids))
                    .await,
            );
        }
        writes
    }

    async fn finish_writes(
        &self,
        writes: Vec<IndexWrite>,
        started_at: Instant,
        timeout: Duration,
    ) -> Result<(), MessageSearchError> {
        let mut result = Ok(());
        for write in writes {
            let outcome = match write.task {
                Ok(task) => self.wait_for_task_with_timeout(task, timeout).await,
                Err(err) => Err(err),
            };
            self.record_index_result(write.operation, write.document_count, started_at, &outcome);
            result = result.and(outcome);
        }
        result
    }

    fn record_index_result(
        &self,
        operation: &'static str,
        document_count: usize,
        started_at: Instant,
        result: &Result<(), MessageSearchError>,
    ) {
        let duration_seconds = started_at.elapsed().as_secs_f64();
        match result {
            Ok(()) => {
                self.metrics.record_index_operation(operation, "success");
                self.metrics.record_index_operation_duration(
                    operation,
                    "success",
                    duration_seconds,
                );
                self.metrics
                    .record_index_documents(operation, "success", document_count);
            }
            Err(err) => {
                self.metrics.record_index_operation(operation, "failure");
                self.metrics.record_index_operation_duration(
                    operation,
                    "failure",
                    duration_seconds,
                );
                self.metrics
                    .record_index_documents(operation, "failure", document_count);
                tracing::error!(
                    operation,
                    document_count,
                    error = %err,
                    "message search index update failed"
                );
            }
        }
    }

    async fn wait_for_setup_task(&self, task: TaskInfo) -> Result<(), MessageSearchError> {
        self.wait_for_task_with_timeout(task, SETUP_TASK_WAIT_TIMEOUT)
            .await
    }

    async fn wait_for_task_with_timeout(
        &self,
        task: TaskInfo,
        timeout: Duration,
    ) -> Result<(), MessageSearchError> {
        let task = tokio::time::timeout(
            timeout,
            task.wait_for_completion(&self.client, Some(TASK_WAIT_INTERVAL), Some(timeout)),
        )
        .await
        .map_err(|_| MeiliError::Timeout)??;
        ensure_task_success(task)
    }
}

fn reindex_rows_per_second(previous: Option<f64>, rows: usize, elapsed: Duration) -> f64 {
    let seconds = elapsed.as_secs_f64();
    if seconds == 0.0 {
        return previous.unwrap_or_default();
    }
    let sample = rows as f64 / seconds;
    // A one-minute half-life, independent of how often batches finish.
    let weight = -(-std::f64::consts::LN_2 * seconds / 60.0).exp_m1();
    previous.map_or(sample, |rate| rate + weight * (sample - rate))
}

async fn submit_index_write(
    operation: &'static str,
    document_count: usize,
    deadline: TokioInstant,
    request: impl Future<Output = Result<TaskInfo, MeiliError>>,
) -> IndexWrite {
    let task = if TokioInstant::now() >= deadline {
        Err(MessageSearchError::SubmissionBudgetExhausted)
    } else {
        match timeout_at(deadline, request).await {
            Ok(result) => result.map_err(Into::into),
            // Never replay this snapshot: the server may have accepted the write.
            Err(_) => Err(MessageSearchError::SubmissionTimedOut),
        }
    };
    IndexWrite {
        operation,
        document_count,
        task,
    }
}

#[cfg(test)]
#[tokio::test(start_paused = true)]
async fn stalled_index_submission_reports_unknown_outcome() {
    for timeout in [INDEX_REQUEST_TIMEOUT, REINDEX_TIMEOUT] {
        let start = TokioInstant::now();
        let write = submit_index_write("upsert", 1, start + timeout, std::future::pending()).await;
        assert!(matches!(
            write.task,
            Err(MessageSearchError::SubmissionTimedOut)
        ));
        assert_eq!(start.elapsed(), timeout);
    }
}

pub fn normalize_search_text(input: &str) -> Option<String> {
    let mut result = String::with_capacity(input.len());
    let mut last_was_space = true;
    let mut copied_since_token = 0;
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < input.len() {
        if let Some(next) = parse_mention_token_end(input, i) {
            append_normalized_segment(
                &input[copied_since_token..i],
                &mut result,
                &mut last_was_space,
            );
            copied_since_token = next;
            i = next;
            continue;
        }

        i += utf8_char_width(bytes[i]);
    }

    append_normalized_segment(
        &input[copied_since_token..],
        &mut result,
        &mut last_was_space,
    );
    if result.ends_with(' ') {
        result.pop();
    }

    (!result.is_empty()).then_some(result)
}

fn searchable_message_text(text: &str, mentions_everyone: bool) -> Option<String> {
    if mentions_everyone {
        normalize_search_text(&super::all_mentions::replace(text, ""))
    } else {
        normalize_search_text(text)
    }
}

pub fn project_message_document(message: &Message) -> Option<MessageSearchDocument> {
    if message.deleted_at.is_some()
        || !message.is_published
        || !matches!(
            message.message_type,
            MessageType::Text | MessageType::File | MessageType::Audio
        )
    {
        return None;
    }

    let raw_text = message.message.as_deref();
    let text = raw_text
        .and_then(|text| {
            searchable_message_text(text, super::all_mentions::active(message.metadata.as_ref()))
        })
        .unwrap_or_default();

    Some(MessageSearchDocument {
        id: message.id.to_string(),
        message_id: message.id.to_string(),
        chat_id: message.chat_id.to_string(),
        timeline_scopes: match message.reply_root_id {
            Some(root) => vec![root.to_string()],
            None if message.has_thread => vec!["main".into(), message.id.to_string()],
            None => vec!["main".into()],
        },
        sender_uid: message.sender_uid,
        created_at_millis: message.created_at.timestamp_millis(),
        version: message_version(message),
        has_attachment: message.has_attachments,
        has_link: raw_text.is_some_and(super::link_previews::contains_link),
        text,
    })
}

pub fn filter_authoritative_hits_with_counts(
    filter: &MessageSearchFilter,
    candidates: &[SearchHitCandidate],
    rows: Vec<Message>,
) -> AuthoritativeSearchHits {
    let mut rows_by_id = rows
        .into_iter()
        .map(|message| (message.id, message))
        .collect::<HashMap<_, _>>();
    let mut drops = SearchCandidateDropCounts::default();

    let messages = candidates
        .iter()
        .filter_map(|candidate| {
            let Some(message) = rows_by_id.remove(&candidate.message_id) else {
                drops.missing_db_row += 1;
                return None;
            };

            if filter.chat_ids.binary_search(&message.chat_id).is_err() {
                drops.wrong_chat += 1;
                return None;
            }

            let Some(document) = project_message_document(&message) else {
                drops.not_searchable += 1;
                return None;
            };

            if document.version != candidate.version {
                drops.stale_version += 1;
                return None;
            }
            if !filter.matches(&document) {
                drops.filter_mismatch += 1;
                return None;
            }

            Some(message)
        })
        .collect();

    AuthoritativeSearchHits { messages, drops }
}

fn acquire_write_lock(conn: &mut PgConnection) -> QueryResult<()> {
    #[derive(diesel::QueryableByName)]
    struct AdvisoryLockAcquired {
        #[diesel(sql_type = diesel::sql_types::Integer)]
        _lock_acquired: i32,
    }

    // Serialize the row read and the index write with every other writer.
    let _ = diesel::sql_query(
        "SELECT 1 AS _lock_acquired \
         FROM pg_advisory_xact_lock(hashtextextended('message_search_write', 0))",
    )
    .get_result::<AdvisoryLockAcquired>(conn)?;
    Ok(())
}

fn plan_live_index_writes(
    conn: &mut PgConnection,
    mut ids: Vec<i64>,
) -> QueryResult<(Vec<MessageSearchDocument>, Vec<i64>)> {
    let mut rows: Vec<Message> = messages::table
        .filter(messages::id.eq_any(&ids))
        .select(Message::as_select())
        .load(conn)?;
    // Any reply update can follow a publish or recall. Re-read its root under
    // the same write lock so the root's timeline membership follows Postgres.
    let mut roots: Vec<_> = rows
        .iter()
        .filter_map(|row| row.reply_root_id)
        .filter(|root| ids.binary_search(root).is_err())
        .collect();
    if !roots.is_empty() {
        roots.sort_unstable();
        roots.dedup();
        rows.extend(
            messages::table
                .filter(messages::id.eq_any(&roots))
                .select(Message::as_select())
                .load::<Message>(conn)?,
        );
        ids.extend(roots);
    }
    Ok(plan_index_writes(&ids, rows))
}

fn plan_index_writes(ids: &[i64], rows: Vec<Message>) -> (Vec<MessageSearchDocument>, Vec<i64>) {
    let mut rows_by_id: HashMap<_, _> = rows.into_iter().map(|row| (row.id, row)).collect();
    let mut documents = Vec::new();
    let mut deletes = Vec::new();
    for &id in ids {
        match rows_by_id
            .remove(&id)
            .and_then(|row| project_message_document(&row))
        {
            Some(document) => documents.push(document),
            None => deletes.push(id),
        }
    }
    (documents, deletes)
}

fn message_version(message: &Message) -> i64 {
    message
        .updated_at
        .unwrap_or(message.created_at)
        .timestamp_micros()
}

fn load_reindex_batch(
    conn: &mut PgConnection,
    after_id: i64,
    through_id: i64,
    batch_size: i64,
) -> QueryResult<Vec<Message>> {
    use crate::schema::messages::dsl;

    messages::table
        .filter(dsl::id.gt(after_id).and(dsl::id.le(through_id)))
        .order(dsl::id.asc())
        .limit(batch_size)
        .select(Message::as_select())
        .load(conn)
}

fn orphan_ids(after_id: i64, through_id: i64, rows: &HashSet<i64>, indexed: Vec<i64>) -> Vec<i64> {
    indexed
        .into_iter()
        .filter(|id| after_id < *id && *id <= through_id && !rows.contains(id))
        .collect()
}

fn ensure_task_success(task: Task) -> Result<(), MessageSearchError> {
    if task.is_success() {
        Ok(())
    } else {
        Err(MessageSearchError::TaskFailed(format!("{task:?}")))
    }
}

fn append_normalized_segment(segment: &str, output: &mut String, last_was_space: &mut bool) {
    for ch in segment.chars() {
        if ch.is_whitespace() {
            if !*last_was_space {
                output.push(' ');
                *last_was_space = true;
            }
        } else {
            output.push(ch);
            *last_was_space = false;
        }
    }
}

fn parse_mention_token_end(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'@') || bytes.get(start + 1) != Some(&b'[') {
        return None;
    }

    let rest = text.get(start + 2..)?;
    let close = rest.find(']')?;
    let inner = &rest[..close];
    inner.strip_prefix("uid:")?.parse::<i32>().ok()?;

    Some(start + 2 + close + 1)
}

fn utf8_char_width(byte: u8) -> usize {
    if byte < 0x80 {
        1
    } else if byte < 0xE0 {
        2
    } else if byte < 0xF0 {
        3
    } else {
        4
    }
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};

    use std::sync::Arc;
    use std::time::Duration;

    use crate::models::{Message, MessageType, TranscodeStatus};

    use super::{
        filter_authoritative_hits_with_counts, normalize_search_text, orphan_ids,
        plan_index_writes, project_message_document, reindex_rows_per_second, MessageSearchConfig,
        MessageSearchDocument, MessageSearchError, MessageSearchFilter, MessageSearchMetrics,
        MessageSearchService, SearchHitCandidate, ThreadScope, UpsertBatch, RANKING_RULES,
        SETUP_TASK_WAIT_TIMEOUT, TASK_WAIT_TIMEOUT,
    };

    fn message(id: i64, text: Option<&str>) -> Message {
        Message {
            system_kind: None,
            forwarded_from_message_id: None,
            id,
            message: text.map(str::to_owned),
            metadata: None,
            message_type: MessageType::Text,
            reply_to_id: None,
            reply_root_id: None,
            client_generated_id: format!("client-{id}"),
            sender_uid: 7,
            chat_id: 10,
            created_at: Utc
                .timestamp_millis_opt(1_700_000_000_000 + id)
                .single()
                .unwrap(),
            updated_at: None,
            deleted_at: None,
            has_attachments: false,
            has_thread: false,
            has_reactions: false,
            sticker_id: None,
            is_published: true,
            transcode_status: TranscodeStatus::None,
            forwarded_bundle_id: None,
        }
    }

    #[test]
    fn reindex_speed_decays_by_elapsed_time_not_batch_count() {
        let initial = reindex_rows_per_second(None, 200, Duration::from_secs(2));
        assert_eq!(initial, 100.0);
        let after_minute = reindex_rows_per_second(Some(initial), 3000, Duration::from_secs(60));
        assert!((after_minute - 75.0).abs() < 1e-10);

        let halfway = reindex_rows_per_second(Some(initial), 1500, Duration::from_secs(30));
        let after_two_batches =
            reindex_rows_per_second(Some(halfway), 1500, Duration::from_secs(30));
        assert!((after_two_batches - after_minute).abs() < 1e-10);
        assert_eq!(
            reindex_rows_per_second(Some(initial), 10, Duration::ZERO),
            initial,
        );
    }

    #[test]
    fn upsert_batches_use_exact_encoded_bytes_and_preserve_documents() {
        let document =
            |id| project_message_document(&message(id, Some(r#"quote=" slash=\ 你好"#))).unwrap();
        let limit = (serde_json::to_vec(&document(1)).unwrap().len() + 1) * 2;
        let mut batch = UpsertBatch::default();
        assert!(batch.push(document(1), 1000, limit).unwrap().is_none());
        assert!(batch.push(document(2), 1000, limit).unwrap().is_none());
        let full = batch.push(document(3), 1000, limit).unwrap().unwrap();
        assert_eq!(full.body.len(), limit);

        let decode = |body: Vec<u8>| {
            serde_json::Deserializer::from_slice(&body)
                .into_iter::<MessageSearchDocument>()
                .map(|doc| doc.unwrap().id)
                .collect::<Vec<_>>()
        };
        let oversized = project_message_document(&message(4, Some(&"x".repeat(limit)))).unwrap();
        assert!(matches!(
            batch.push(oversized, 1000, limit),
            Err(MessageSearchError::DocumentTooLarge { id, .. }) if id == "4"
        ));
        assert!(batch.push(document(5), 1000, limit).unwrap().is_none());
        assert_eq!(decode(full.body), ["1", "2"]);
        assert_eq!(decode(batch.body), ["3", "5"]);
    }

    #[tokio::test]
    async fn rejected_upsert_does_not_stop_later_upserts_or_deletes() {
        use axum::{http::StatusCode, response::IntoResponse, routing::post, Json, Router};
        use serde_json::json;

        let router = Router::new()
            .route(
                "/indexes/messages_test/documents",
                post(|body: String| async move {
                    let docs: Vec<_> = body
                        .lines()
                        .map(|line| {
                            serde_json::from_str::<MessageSearchDocument>(line)
                                .unwrap()
                                .id
                        })
                        .collect();
                    if docs.first().is_some_and(|id| id == "1") {
                        assert_eq!(
                            docs,
                            (1..=1000).map(|id| id.to_string()).collect::<Vec<_>>()
                        );
                        StatusCode::PAYLOAD_TOO_LARGE.into_response()
                    } else {
                        assert_eq!(docs, ["1001"]);
                        (StatusCode::ACCEPTED, Json(json!({
                        "taskUid": 21, "indexUid": "messages_test", "status": "enqueued",
                        "type": "documentAdditionOrUpdate", "enqueuedAt": "2026-01-01T00:00:00Z"
                    }))).into_response()
                    }
                }),
            )
            .route(
                "/indexes/messages_test/documents/delete-batch",
                post(|Json(ids): Json<Vec<String>>| async move {
                    assert_eq!(ids, ["1002"]);
                    (
                        StatusCode::ACCEPTED,
                        Json(json!({
                            "taskUid": 22, "indexUid": "messages_test", "status": "enqueued",
                            "type": "documentDeletion", "enqueuedAt": "2026-01-01T00:00:00Z"
                        })),
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service = MessageSearchService::new(
            MessageSearchConfig {
                meili_url: format!("http://{}", listener.local_addr().unwrap()),
                meili_master_key: "test-key".into(),
                index_uid: "messages_test".into(),
            },
            Arc::new(MessageSearchMetrics::new(&prometheus::Registry::new())),
        )
        .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let documents = (1..=1001)
            .map(|id| project_message_document(&message(id, Some("hello"))).unwrap())
            .collect();
        let writes = service
            .submit_writes(documents, vec![1002], 1000, super::REINDEX_TIMEOUT)
            .await;
        server.abort();

        assert!(matches!(&writes[0].task, Err(MessageSearchError::Meili(_))));
        assert_eq!(writes[1].task.as_ref().unwrap().get_task_uid(), 21);
        assert_eq!(writes[2].task.as_ref().unwrap().get_task_uid(), 22);
    }

    #[test]
    fn index_write_plan_uses_current_rows_and_deletes_recalled_or_missing_messages() {
        let visible = message(1, Some("visible"));
        let mut recalled = message(2, Some("recalled"));
        recalled.deleted_at = Some(recalled.created_at);
        let mut edited = message(3, Some("edited text"));
        let updated_at = edited.created_at + chrono::TimeDelta::seconds(1);
        edited.updated_at = Some(updated_at);

        let (documents, deletes) =
            plan_index_writes(&[1, 2, 3, 4], vec![edited, recalled, visible]);
        assert_eq!(
            documents
                .iter()
                .map(|doc| doc.id.as_str())
                .collect::<Vec<_>>(),
            ["1", "3"]
        );
        assert_eq!(documents[1].text, "edited text");
        assert_eq!(documents[1].version, updated_at.timestamp_micros());
        assert_eq!(deletes, [2, 4]);
    }

    #[test]
    fn orphan_discovery_keeps_only_missing_ids_inside_the_batch() {
        assert_eq!(
            orphan_ids(
                10,
                20,
                &[11, 15].into_iter().collect(),
                vec![9, 10, 11, 12, 20, 21]
            ),
            [12, 20]
        );
    }

    #[test]
    fn normalization_strips_mentions_and_preserves_cjk_text() {
        assert_eq!(
            normalize_search_text(" @[uid:7] 你好，世界 \n  hello\t@[uid:8] "),
            Some("你好，世界 hello".to_string())
        );
    }

    #[test]
    fn normalization_accepts_one_character_but_not_blank_or_mention_only_text() {
        assert_eq!(normalize_search_text(" 你 ").as_deref(), Some("你"));
        assert_eq!(normalize_search_text(" \t "), None);
        assert_eq!(normalize_search_text("@[uid:7]"), None);
    }

    #[test]
    fn ranking_rules_support_newest_sort_and_relevance_recency_tiebreaker() {
        assert_eq!(RANKING_RULES.first().copied(), Some("sort"));
        assert_eq!(RANKING_RULES.last().copied(), Some("createdAtMillis:desc"));
        assert!(RANKING_RULES.contains(&"words"));
        assert!(RANKING_RULES.contains(&"attributeRank"));
        assert!(RANKING_RULES.contains(&"wordPosition"));
    }

    #[test]
    fn setup_task_timeout_is_longer_than_live_index_timeout() {
        assert!(SETUP_TASK_WAIT_TIMEOUT > TASK_WAIT_TIMEOUT);
    }

    #[test]
    fn service_starts_not_ready_until_index_setup_completes() {
        let service = MessageSearchService::new(
            MessageSearchConfig {
                meili_url: "http://localhost:7700".to_string(),
                meili_master_key: "master-key".to_string(),
                index_uid: "messages_test".to_string(),
            },
            Arc::new(MessageSearchMetrics::new(&prometheus::Registry::new())),
        )
        .unwrap();

        assert!(!service.is_setup_ready());
        service.mark_setup_ready();
        assert!(service.is_setup_ready());
    }

    #[test]
    fn settings_update_skips_matching_settings_and_replaces_legacy_filters() {
        use meilisearch_sdk::settings::Settings;
        let desired = super::settings_update(Settings::default()).unwrap();
        assert!(super::settings_update(desired.clone()).is_none());
        let legacy = desired.with_filterable_attributes(["messageId", "replyRootId"]);
        let patch = serde_json::to_value(super::settings_update(legacy).unwrap()).unwrap();
        assert_eq!(
            patch,
            serde_json::json!({
                "filterableAttributes": [
                    {"attributePatterns": ["chatId", "senderUid", "hasAttachment", "hasLink", "timelineScopes"],
                     "features": {"facetSearch": false, "filter": {"equality": true, "comparison": false}}},
                    {"attributePatterns": ["createdAtMillis"],
                     "features": {"facetSearch": false, "filter": {"equality": false, "comparison": true}}}
                ]
            })
        );
    }

    #[test]
    fn timeline_scopes_preserve_roots_in_the_main_timeline() {
        let id = 104550883917824000;
        let mut root = message(1, Some("root"));
        root.id = id;
        assert_eq!(
            project_message_document(&root).unwrap().timeline_scopes,
            ["main"]
        );
        root.has_thread = true;
        let mut reply = message(2, Some("reply"));
        reply.reply_root_id = Some(id);
        assert_eq!(
            project_message_document(&root).unwrap().timeline_scopes,
            ["main", "104550883917824000"]
        );
        assert_eq!(
            project_message_document(&reply).unwrap().timeline_scopes,
            ["104550883917824000"]
        );
    }

    #[test]
    fn live_reply_indexing_refreshes_the_root_scope_after_publish_and_recall() {
        use diesel::{connection::SimpleConnection, Connection, PgConnection};
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.test_transaction::<_, diesel::result::Error, _>(|conn| {
            let root = 9876762301_i64;
            let reply = 9876762302;
            conn.batch_execute(
                "INSERT INTO groups (id, name) VALUES (9876762300, 'search scope test');
                 INSERT INTO messages (id, chat_id, sender_uid, message_type, message, client_generated_id, created_at, reply_root_id, has_thread)
                 VALUES (9876762301, 9876762300, 1, 'text', 'root', 'index-scope-root', now(), NULL, true),
                        (9876762302, 9876762300, 1, 'text', 'reply', 'index-scope-reply', now(), 9876762301, false);",
            )?;
            let (docs, deleted) = super::plan_live_index_writes(conn, vec![reply])?;
            assert!(deleted.is_empty());
            assert_eq!(docs[0].timeline_scopes, ["9876762301"]);
            assert_eq!(docs[1].timeline_scopes, ["main", "9876762301"]);

            conn.batch_execute(
                "UPDATE messages SET deleted_at = now() WHERE id = 9876762302;
                 UPDATE messages SET has_thread = false WHERE id = 9876762301;",
            )?;
            let (docs, deleted) = super::plan_live_index_writes(conn, vec![reply])?;
            assert_eq!(deleted, [reply]);
            assert_eq!(docs[0].id, root.to_string());
            assert_eq!(docs[0].timeline_scopes, ["main"]);
            Ok(())
        });
    }

    #[test]
    fn projection_indexes_visible_text_files_and_audio() {
        let visible = message(1, Some("hello 你好"));
        assert_eq!(
            project_message_document(&visible).unwrap().text,
            "hello 你好"
        );

        let mut deleted = message(2, Some("deleted"));
        deleted.deleted_at = Some(Utc::now());
        assert!(project_message_document(&deleted).is_none());

        let mut file = message(3, None);
        file.message_type = MessageType::File;
        file.has_attachments = true;
        let document = project_message_document(&file).unwrap();
        assert_eq!(document.text, "");
        assert!(document.has_attachment);

        let mut audio = message(4, None);
        audio.message_type = MessageType::Audio;
        assert!(project_message_document(&audio).is_some());
        audio.is_published = false;
        assert!(project_message_document(&audio).is_none());

        for kind in [
            MessageType::Sticker,
            MessageType::System,
            MessageType::Forwarded,
            MessageType::Invite,
            MessageType::Placeholder,
        ] {
            let mut excluded = message(5, Some("not indexed"));
            excluded.message_type = kind;
            assert!(project_message_document(&excluded).is_none());
        }

        for (text, expected) in [
            ("see https://example.com/a", true),
            ("http://example.com", false),
            ("plain", false),
        ] {
            assert_eq!(
                project_message_document(&message(5, Some(text)))
                    .unwrap()
                    .has_link,
                expected
            );
        }
        assert_eq!(
            project_message_document(&message(5, Some("@[uid:7]")))
                .unwrap()
                .text,
            ""
        );
        let mut broadcast = message(6, Some("@[all]"));
        assert_eq!(project_message_document(&broadcast).unwrap().text, "@[all]");
        broadcast.metadata = Some(serde_json::json!({"mentionsEveryone": true}));
        assert_eq!(project_message_document(&broadcast).unwrap().text, "");
        broadcast.message = Some("通知 @[all] @[uid:7] 示例 `@[all]`".into());
        assert_eq!(
            project_message_document(&broadcast).unwrap().text,
            "通知 示例 `@[all]`"
        );
    }

    #[test]
    fn authoritative_filter_preserves_candidate_order_and_drops_stale_rows() {
        let fresh = message(1, Some("fresh"));
        let wrong_chat = message(2, Some("wrong chat"));
        let mut deleted = message(3, Some("deleted"));
        let edited = {
            let mut msg = message(4, Some("edited"));
            msg.updated_at = Some(
                Utc.timestamp_millis_opt(1_700_000_100_000)
                    .single()
                    .unwrap(),
            );
            msg
        };
        deleted.deleted_at = Some(Utc::now());

        let rows = vec![fresh.clone(), wrong_chat, deleted, edited.clone()];
        let candidates = vec![
            SearchHitCandidate {
                message_id: edited.id,
                version: 1,
            },
            SearchHitCandidate {
                message_id: fresh.id,
                version: project_message_document(&fresh).unwrap().version,
            },
            SearchHitCandidate {
                message_id: 2,
                version: 1,
            },
            SearchHitCandidate {
                message_id: 3,
                version: 1,
            },
        ];

        let filter = MessageSearchFilter {
            chat_ids: vec![10],
            ..Default::default()
        };
        let filtered = filter_authoritative_hits_with_counts(&filter, &candidates, rows).messages;

        assert_eq!(
            filtered
                .iter()
                .map(|message| message.id)
                .collect::<Vec<_>>(),
            vec![1]
        );
    }

    #[test]
    fn authoritative_filter_counts_drop_reasons() {
        let fresh = message(1, Some("fresh"));
        let mut wrong_chat = message(2, Some("wrong chat"));
        wrong_chat.chat_id = 11;
        let mut deleted = message(3, Some("deleted"));
        deleted.deleted_at = Some(Utc::now());
        let edited = {
            let mut msg = message(4, Some("edited"));
            msg.updated_at = Some(
                Utc.timestamp_millis_opt(1_700_000_100_000)
                    .single()
                    .unwrap(),
            );
            msg
        };

        let rows = vec![fresh.clone(), wrong_chat.clone(), deleted, edited.clone()];
        let candidates = vec![
            SearchHitCandidate {
                message_id: 99,
                version: 1,
            },
            SearchHitCandidate {
                message_id: wrong_chat.id,
                version: project_message_document(&wrong_chat).unwrap().version,
            },
            SearchHitCandidate {
                message_id: 3,
                version: 1,
            },
            SearchHitCandidate {
                message_id: edited.id,
                version: 1,
            },
            SearchHitCandidate {
                message_id: fresh.id,
                version: project_message_document(&fresh).unwrap().version,
            },
        ];

        let filter = MessageSearchFilter {
            chat_ids: vec![10],
            ..Default::default()
        };
        let result = filter_authoritative_hits_with_counts(&filter, &candidates, rows);

        assert_eq!(
            result
                .messages
                .iter()
                .map(|message| message.id)
                .collect::<Vec<_>>(),
            vec![fresh.id]
        );
        assert_eq!(result.drops.missing_db_row, 1);
        assert_eq!(result.drops.wrong_chat, 1);
        assert_eq!(result.drops.not_searchable, 1);
        assert_eq!(result.drops.stale_version, 1);
    }

    #[test]
    fn filter_expression_combines_every_field_and_thread_scope() {
        let mut filter = MessageSearchFilter {
            chat_ids: vec![10, 11],
            thread: ThreadScope::Thread(20),
            sender_uid: Some(7),
            created_from_millis: Some(1000),
            created_before_millis: Some(2000),
            has_attachment: true,
            has_link: true,
        };
        assert_eq!(
            filter.meili_expression(),
            concat!(
                r#"chatId IN ["10", "11"] AND timelineScopes = "20""#,
                " AND senderUid = 7 AND createdAtMillis >= 1000 AND createdAtMillis < 2000",
                " AND hasAttachment = true AND hasLink = true",
            )
        );
        filter.thread = ThreadScope::MainTimeline;
        assert_eq!(
            filter.meili_expression(),
            concat!(
                r#"chatId IN ["10", "11"] AND timelineScopes = "main""#,
                " AND senderUid = 7 AND createdAtMillis >= 1000 AND createdAtMillis < 2000",
                " AND hasAttachment = true AND hasLink = true",
            )
        );
    }

    #[test]
    fn authoritative_filter_checks_chat_link_and_main_timeline_against_current_rows() {
        let candidate = |row: &Message| SearchHitCandidate {
            message_id: row.id,
            version: row.created_at.timestamp_micros(),
        };
        let mut root = message(1, Some("https://example.com/"));
        root.has_thread = true;
        let mut no_link = message(2, Some("plain"));
        no_link.chat_id = 11;
        let mut wrong_chat = message(3, Some("https://example.com/"));
        wrong_chat.chat_id = 12;
        let mut reply = message(4, Some("https://example.com/"));
        reply.reply_root_id = Some(root.id);

        let filter = MessageSearchFilter {
            chat_ids: vec![10, 11],
            has_link: true,
            ..Default::default()
        };
        let candidates = [
            candidate(&root),
            candidate(&no_link),
            candidate(&wrong_chat),
        ];
        let result = filter_authoritative_hits_with_counts(
            &filter,
            &candidates,
            vec![root.clone(), no_link, wrong_chat],
        );
        assert_eq!(result.drops.wrong_chat, 1);
        assert_eq!(result.drops.filter_mismatch, 1);
        assert_eq!(
            result.messages.iter().map(|row| row.id).collect::<Vec<_>>(),
            [root.id]
        );

        let filter = MessageSearchFilter {
            thread: ThreadScope::MainTimeline,
            ..filter
        };
        let candidates = [candidate(&reply), candidate(&root)];
        let result = filter_authoritative_hits_with_counts(&filter, &candidates, vec![root, reply]);
        assert_eq!(result.drops.filter_mismatch, 1);
        assert_eq!(
            result.messages.iter().map(|row| row.id).collect::<Vec<_>>(),
            [1]
        );
    }
}
