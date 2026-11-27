//! WebSocket handler: auth handshake, lifecycle-aware presence updates, ping/pong keepalive,
//! connection registry, 300s stale timeout.

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::Response;
use axum::Json;
use futures::{stream::SplitSink, FutureExt, SinkExt, StreamExt};
use std::time::{Duration, Instant};
use std::{future::Future, ops::ControlFlow, sync::Arc};
use tokio::time::timeout;
use tracing::{debug, trace, warn};
use utoipa_axum::router::OpenApiRouter;

use crate::dto::ws::{
    ClientWsMessage, OnlineClientConnectionResponse, ServerWsMessage, TicketResponse,
};
use crate::services::authentication::verify_session;
use crate::services::client_tracking::{
    record_header_activity, should_record_client_activity, ClientTrackingService,
};
use crate::services::message_sync::{ReplayService, SyncDriver, SyncError, SyncSink};
use crate::services::presence::{
    parse_legacy_presence_watch, snapshot_after_pending_changes, PresenceChanges, PresenceWatch,
};
use crate::services::ws_registry;
use crate::utils::auth::BearerSession;
use crate::AppState;
use ws_registry::AppPresenceState;

#[utoipa::path(
    get,
    path = "/ticket",
    tag = "websocket",
    responses(
        (status = OK, body = TicketResponse),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_ws_ticket(
    BearerSession(session): BearerSession,
    State(state): State<AppState>,
) -> Result<Json<TicketResponse>, crate::errors::AppError> {
    crate::services::api::ws::get_ws_ticket(&session, &state.auth_token_service).map(Json)
}

/// Lists the caller's current, fresh WebSocket connections.
#[utoipa::path(
    get,
    path = "/clients",
    tag = "websocket",
    responses(
        (status = OK, body = Vec<OnlineClientConnectionResponse>),
    ),
    security(("bearer_jwt" = [])),
)]
async fn get_online_clients(
    BearerSession(session): BearerSession,
    State(state): State<AppState>,
) -> Result<Json<Vec<OnlineClientConnectionResponse>>, crate::errors::AppError> {
    crate::services::api::ws::get_online_clients(
        &session,
        &state.ws_registry,
        &state.client_tracking,
    )
    .map(Json)
}

const PONG_JSON: &str = r#"{"type":"pong"}"#;
const PRESENCE_REFRESH_INTERVAL: Duration = Duration::from_secs(15);
const RPC_IO_TIMEOUT: Duration = Duration::from_secs(10);

fn is_message_too_big(error: &axum::Error) -> bool {
    matches!(
        std::error::Error::source(error)
            .and_then(|source| source.downcast_ref::<tokio_tungstenite::tungstenite::Error>()),
        Some(tokio_tungstenite::tungstenite::Error::Capacity(
            tokio_tungstenite::tungstenite::error::CapacityError::MessageTooLong { .. }
        ))
    )
}

fn message_too_big_close() -> Message {
    Message::Close(Some(axum::extract::ws::CloseFrame {
        code: 1009,
        reason: "message too big".into(),
    }))
}

fn record_active_ws_activity(
    activity_tasks: &mut tokio::task::JoinSet<()>,
    tracking: &Arc<ClientTrackingService>,
    uid: i32,
    client_id: &str,
    track_client: bool,
) {
    if track_client && activity_tasks.is_empty() {
        let tracking = tracking.clone();
        let client_id = client_id.to_owned();
        activity_tasks.spawn_blocking(move || {
            if let Err(error) = tracking.record_client_activity(uid, &client_id, None) {
                warn!(?error, uid, "failed to record ws activity");
            }
        });
    }
}

fn selects_rpc(text: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .and_then(|value| {
            value
                .as_object()
                .map(|object| object.contains_key("jsonrpc"))
        })
        .unwrap_or(false)
}

async fn load_legacy_header_activity(
    state: AppState,
    headers: HeaderMap,
) -> Result<(), crate::errors::AppError> {
    tokio::task::spawn_blocking(move || record_header_activity(&state, &headers))
        .await
        .map_err(|error| {
            warn!(?error, "legacy ws header activity task failed");
            crate::errors::AppError::Internal("Failed to record client activity")
        })?
}

async fn send_legacy_presence_snapshot(
    socket: &mut WebSocket,
    state: &AppState,
    uid: i32,
    watch: &PresenceWatch,
    changes: &mut PresenceChanges,
) -> bool {
    match snapshot_after_pending_changes(&state.presence_service, changes, uid, watch).await {
        Ok(payload) => match serde_json::to_string(&ServerWsMessage::PresenceSnapshot(payload)) {
            Ok(text) => socket.send(Message::Text(text.into())).await.is_ok(),
            Err(error) => {
                warn!(?error, "failed to serialize presence snapshot");
                true
            }
        },
        Err(error) => {
            warn!(?error, uid, "failed to load presence snapshot");
            true
        }
    }
}

/// Upgrades the connection to WebSocket and initiates auth handshake.
#[utoipa::path(
    get,
    path = "/",
    tag = "websocket",
    description = "WebSocket upgrade endpoint",
    responses(
        (status = 101, description = "Switching Protocols"),
    ),
)]
async fn ws_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    ws.max_message_size(crate::rpc::session::MAX_FRAME_BYTES)
        .max_frame_size(crate::rpc::session::MAX_FRAME_BYTES)
        .on_upgrade(move |socket| handle_auth_and_socket(socket, state, headers))
}

async fn handle_auth_and_socket(mut socket: WebSocket, state: AppState, headers: HeaderMap) {
    // The selected protocol is fixed by the first complete text message. In particular,
    // malformed JSON remains a silent legacy-compatible negotiation failure.
    let first_text = match timeout(Duration::from_secs(5), socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => text,
        Ok(Some(Err(error))) if is_message_too_big(&error) => {
            let _ = timeout(RPC_IO_TIMEOUT, socket.send(message_too_big_close())).await;
            return;
        }
        _ => return,
    };

    if selects_rpc(&first_text) {
        handle_rpc_socket(socket, state, first_text.to_string()).await;
        return;
    }

    // Header authentication used to run in HTTP middleware before upgrade. It is
    // deliberately deferred until after legacy selection, so an RPC upgrade cannot
    // authenticate or track a header identity. A binding error now has no HTTP
    // response channel; close before ticket verification or registry registration.
    let track_client = should_record_client_activity(&headers);
    if let Err(error) = load_legacy_header_activity(state.clone(), headers).await {
        warn!(?error, "legacy ws header activity rejected");
        return;
    }

    let Ok(ClientWsMessage::Auth {
        ticket,
        message_sync,
    }) = serde_json::from_str::<ClientWsMessage>(&first_text)
    else {
        return;
    };
    let auth_token_service = state.auth_token_service.clone();
    let token_generation = state.token_generation.clone();
    let db = state.db.clone();
    let session = match tokio::task::spawn_blocking(move || {
        verify_session(&ticket, &auth_token_service, &token_generation, &db)
    })
    .await
    {
        Ok(Ok(session)) => session,
        Ok(Err(error)) => {
            debug!(?error, "ws auth rejected (invalid ticket)");
            return;
        }
        Err(error) => {
            warn!(?error, "ws auth worker failed");
            return;
        }
    };

    let uid = session.uid;
    let client_id = session.client_id;
    let registry = state.ws_registry.clone();
    let sync_enabled = message_sync.as_ref().and_then(serde_json::Value::as_u64) == Some(1);
    let (entry, rx) = if sync_enabled {
        registry.register_sync(uid, client_id)
    } else {
        registry.register(uid, client_id)
    };
    if sync_enabled {
        let hello = ServerWsMessage::MessageSyncHello(crate::dto::message_sync::MessageSyncHello {
            version: 1,
        });
        if TicketSyncSink(&mut socket).send(&hello).await.is_err() {
            registry.remove_connection(uid, entry.conn_id);
            return;
        }
    }
    handle_socket(socket, state, uid, registry, entry, rx, track_client).await;
}

fn rpc_services(state: &AppState) -> crate::rpc::RpcServices {
    crate::rpc::RpcServices::new(crate::rpc::RpcServiceHandles {
        db: state.db.clone(),
        id_gen: state.id_gen.clone(),
        metrics: state.metrics.clone(),
        config: state.config.clone(),
        media: state.media.clone(),
        avatars: state.avatars.clone(),
        link_previews: state.link_previews.clone(),
        authz_service: state.authz_service.clone(),
        ws_registry: state.ws_registry.clone(),
        presence_service: state.presence_service.clone(),
        push_service: state.push_service.clone(),
        unread_service: state.unread_service.clone(),
        client_tracking: state.client_tracking.clone(),
        background_service: state.background_service.clone(),
        message_search: state.message_search.clone(),
        auth_token_service: state.auth_token_service.clone(),
        token_generation: state.token_generation.clone(),
    })
}

async fn drive_rpc_processing(
    processing: impl Future<Output = ControlFlow<()>>,
    output: &mut crate::rpc::session::RpcSessionOutput,
    writer: &mut SplitSink<WebSocket, Message>,
) -> ControlFlow<()> {
    tokio::pin!(processing);
    loop {
        tokio::select! {
            result = &mut processing => {
                if result.is_break() {
                    // Flush correlated replies and lifecycle notifications already queued
                    // by the engine before closing the socket.
                    while let Some(Some(text)) = output.recv().now_or_never() {
                        if !matches!(
                            timeout(RPC_IO_TIMEOUT, writer.send(Message::Text(text.into()))).await,
                            Ok(Ok(()))
                        ) {
                            break;
                        }
                    }
                }
                return result;
            }
            outbound = output.recv() => {
                let Some(text) = outbound else {
                    return ControlFlow::Break(());
                };
                if !matches!(
                    timeout(RPC_IO_TIMEOUT, writer.send(Message::Text(text.into()))).await,
                    Ok(Ok(()))
                ) {
                    return ControlFlow::Break(());
                }
            }
        }
    }
}

async fn handle_rpc_socket(socket: WebSocket, state: AppState, first_text: String) {
    let (mut session, mut output) = crate::rpc::session::RpcSession::new(rpc_services(&state));
    let (mut writer, mut reader) = socket.split();
    if drive_rpc_processing(session.handle_text(first_text), &mut output, &mut writer)
        .await
        .is_break()
    {
        session.close();
        session.shutdown().await;
        return;
    }
    loop {
        tokio::select! {
            event = session.next_event() => {
                if drive_rpc_processing(session.handle_event(event), &mut output, &mut writer)
                    .await
                    .is_break()
                {
                    break;
                }
            }
            incoming = reader.next(), if session.accepts_input() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    if drive_rpc_processing(
                        session.handle_text(text.to_string()),
                        &mut output,
                        &mut writer,
                    ).await.is_break() {
                        break;
                    }
                }
                Some(Ok(Message::Binary(_))) => {
                    let _ = timeout(
                        RPC_IO_TIMEOUT,
                        writer.send(Message::Close(Some(axum::extract::ws::CloseFrame {
                            code: 1003,
                            reason: "binary frames are not supported".into(),
                        }))),
                    ).await;
                    break;
                }
                Some(Ok(Message::Ping(payload))) => {
                    if !matches!(
                        timeout(RPC_IO_TIMEOUT, writer.send(Message::Pong(payload))).await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    let _ = timeout(RPC_IO_TIMEOUT, writer.send(Message::Close(frame))).await;
                    break;
                }
                Some(Ok(Message::Pong(_))) => {}
                Some(Err(error)) if is_message_too_big(&error) => {
                    let _ = timeout(RPC_IO_TIMEOUT, writer.send(message_too_big_close())).await;
                    break;
                }
                Some(Err(_)) | None => break,
            },
            outbound = output.recv() => match outbound {
                Some(text) => {
                    let sent = timeout(
                        RPC_IO_TIMEOUT,
                        writer.send(Message::Text(text.into())),
                    ).await;
                    if !matches!(sent, Ok(Ok(()))) {
                        break;
                    }
                }
                None => break,
            },
        }
    }

    session.close();
    session.shutdown().await;
}

struct TicketSyncSink<'a>(&'a mut WebSocket);

impl SyncSink for TicketSyncSink<'_> {
    async fn send(&mut self, message: &ServerWsMessage) -> Result<(), SyncError> {
        let text = serde_json::to_string(message).map_err(|_| SyncError::Delivery)?;
        timeout(RPC_IO_TIMEOUT, self.0.send(Message::Text(text.into())))
            .await
            .map_err(|_| SyncError::Delivery)?
            .map_err(|_| SyncError::Delivery)
    }
}

async fn close_sync_error(socket: &mut WebSocket, error: SyncError) {
    let code = match error {
        SyncError::Protocol(_) => 1008,
        SyncError::Backend(error) => {
            warn!(?error, "message sync backend failed");
            1011
        }
        SyncError::Delivery => 1011,
    };
    let _ = socket
        .send(Message::Close(Some(axum::extract::ws::CloseFrame {
            code,
            reason: "".into(),
        })))
        .await;
}

async fn handle_socket(
    mut socket: WebSocket,
    state: AppState,
    uid: i32,
    registry: Arc<ws_registry::ConnectionRegistry>,
    entry: Arc<ws_registry::ConnectionEntry>,
    mut rx: tokio::sync::mpsc::Receiver<Arc<ServerWsMessage>>,
    track_client: bool,
) {
    let conn_id = entry.conn_id;
    let subscription = entry.message_sync.clone();
    let mut sync = subscription.as_ref().map(|subscription| {
        let replay = ReplayService::new(
            state.db.clone(),
            state.media.clone(),
            state.avatars.clone(),
            &state.config.auth.jwt_signing_key,
        );
        SyncDriver::new(uid, replay, subscription.clone())
    });
    let started_at = Instant::now();
    let mut presence_changes = state.presence_service.subscribe_changes();
    let mut activity_tasks = tokio::task::JoinSet::new();
    let mut watch: Option<PresenceWatch> = None;
    let (unread_subscription, unread_receiver) = tokio::sync::watch::channel(None);
    let (unread_output, mut unread_messages) = tokio::sync::mpsc::channel(1);
    let unread_task = tokio::spawn(crate::services::unread::watch::run(
        state.db.clone(),
        state.unread_service.clone(),
        uid,
        entry.unread_changed.clone(),
        unread_receiver,
        unread_output,
    ));
    let mut unread_request_id = None;
    let (states_subscription, states_receiver) = tokio::sync::watch::channel(None);
    let (states_output, mut states_messages) = tokio::sync::mpsc::channel(1);
    let states_task = tokio::spawn(crate::services::unread::states::run(
        state.db.clone(),
        state.unread_service.clone(),
        uid,
        entry.states_changed.clone(),
        states_receiver,
        states_output,
    ));
    let mut states_request_id = None;
    let mut presence_refresh =
        tokio::time::interval_at(tokio::time::Instant::now(), PRESENCE_REFRESH_INTERVAL);
    loop {
        tokio::select! {
            Some(result) = activity_tasks.join_next(), if !activity_tasks.is_empty() => {
                if let Err(error) = result {
                    warn!(?error, uid, "ws activity task failed");
                }
            }
            // A live socket with a dropped event cannot safely skip foreground calibration.
            _ = entry.lagged.notified() => {
                if sync.is_some() {
                    close_sync_error(&mut socket, SyncError::Delivery).await;
                }
                break;
            }
            _ = async {
                match subscription.as_ref() {
                    Some(subscription) => subscription.notified().await,
                    None => std::future::pending().await,
                }
            } => {
                if subscription.as_ref().is_some_and(|subscription| subscription.is_closed()) {
                    break;
                }
                if let Some(driver) = sync.as_mut().filter(|driver| driver.is_resumed()) {
                    if let Err(error) = driver.drain(TicketSyncSink(&mut socket)).await {
                        close_sync_error(&mut socket, error).await;
                        break;
                    }
                }
            }
            Some(message) = states_messages.recv() => {
                let request_id = match &message {
                    ServerWsMessage::ConversationStates(payload) => payload.request_id,
                    ServerWsMessage::ConversationStatesError(payload) => payload.request_id,
                    _ => unreachable!(),
                };
                if states_request_id != Some(request_id) { continue; }
                if let Ok(text) = serde_json::to_string(&message) {
                    if socket.send(Message::Text(text.into())).await.is_err() { break; }
                }
            }
            Some(message) = unread_messages.recv() => {
                let request_id = match &message {
                    ServerWsMessage::ConversationUnread(payload) => payload.request_id,
                    ServerWsMessage::ConversationUnreadError(payload) => payload.request_id,
                    _ => unreachable!(),
                };
                if unread_request_id != Some(request_id) { continue; }
                if let Ok(text) = serde_json::to_string(&message) {
                    if socket.send(Message::Text(text.into())).await.is_err() { break; }
                }
            }
            msg = rx.recv() => {
                match msg {
                    Some(ws_msg) => {
                        if let Ok(text) = serde_json::to_string(&*ws_msg) {
                            if socket.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    None => break,
                }
            }
            change = presence_changes.recv() => {
                let Some(watch) = watch.as_ref() else {
                    continue;
                };
                let relevant = !watch.user_ids.is_empty()
                    && change.map_or(true, |change| change.affects(uid, &watch.user_ids));
                if relevant && !send_legacy_presence_snapshot(&mut socket, &state, uid, watch, &mut presence_changes).await {
                    break;
                }
            }
            _ = presence_refresh.tick(), if watch.is_some() => {
                let Some(watch) = watch.as_ref() else {
                    continue;
                };
                if !send_legacy_presence_snapshot(&mut socket, &state, uid, watch, &mut presence_changes).await {
                    break;
                }
            }
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        let Ok(message) = serde_json::from_str::<ClientWsMessage>(&text) else {
                            if sync.is_some() {
                                close_sync_error(&mut socket, SyncError::Protocol("invalid WebSocket control")).await;
                                break;
                            }
                            continue;
                        };
                        match message {
                            ClientWsMessage::Ping { state: ping_state } => {
                                let app_state = ping_state
                                    .map(AppPresenceState::from)
                                    .unwrap_or(AppPresenceState::Active);
                                entry.update_ping(app_state);
                                registry.refresh_metrics();
                                trace!("ws ping received uid={} conn_id={}", uid, conn_id);
                                if app_state == AppPresenceState::Active {
                                    record_active_ws_activity(
                                        &mut activity_tasks,
                                        &state.client_tracking,
                                        uid,
                                        &entry.client_id,
                                        track_client,
                                    );
                                }
                                if socket.send(Message::Text(PONG_JSON.into())).await.is_err() {
                                    break;
                                }
                            }
                            ClientWsMessage::AppState { state: app_state } => {
                                let app_state = app_state
                                    .map(AppPresenceState::from)
                                    .unwrap_or(AppPresenceState::Inactive);
                                entry.update_app_state(app_state);
                                registry.refresh_metrics();
                                trace!(
                                    "ws app_state received uid={} conn_id={} state={:?}",
                                    uid,
                                    conn_id,
                                    app_state
                                );
                                if app_state == AppPresenceState::Active {
                                    record_active_ws_activity(
                                        &mut activity_tasks,
                                        &state.client_tracking,
                                        uid,
                                        &entry.client_id,
                                        track_client,
                                    );
                                }
                            }
                            ClientWsMessage::WatchPresence(crate::dto::rpc::presence::PresenceWatchParams { request_id, user_ids, chat_ids }) => {
                                let Some(next_watch) = parse_legacy_presence_watch(request_id, user_ids, chat_ids) else {
                                    continue;
                                };
                                watch = next_watch;
                                presence_refresh = tokio::time::interval_at(
                                    tokio::time::Instant::now() + PRESENCE_REFRESH_INTERVAL,
                                    PRESENCE_REFRESH_INTERVAL,
                                );
                                if let Some(watch) = watch.as_ref() {
                                    if !send_legacy_presence_snapshot(&mut socket, &state, uid, watch, &mut presence_changes).await {
                                        break;
                                    }
                                }
                            }
                            ClientWsMessage::WatchConversationUnread(crate::dto::rpc::conversations::ConversationsWatchUnreadParams { request_id, views, app_badge }) => {
                                if crate::services::unread::validate_conversation_views(&views).is_err() {
                                    let error = ServerWsMessage::ConversationUnreadError(
                                        crate::dto::conversations::ConversationUnreadErrorPayload { request_id }
                                    );
                                    if socket.send(Message::Text(serde_json::to_string(&error).unwrap().into())).await.is_err() { break; }
                                    continue;
                                }
                                unread_request_id = Some(request_id);
                                unread_subscription.send_replace(if views.is_empty() && !app_badge { None } else {
                                    Some(crate::services::unread::watch::UnreadWatch {
                                        request_id,
                                        generation: 0,
                                        views,
                                        app_badge,
                                    })
                                });
                            }
                            ClientWsMessage::WatchConversationStates(crate::dto::rpc::conversations::ConversationsWatchStatesParams { request_id, conversations }) => {
                                if !crate::services::unread::states::valid_scopes(&conversations) {
                                    let error = ServerWsMessage::ConversationStatesError(
                                        crate::dto::conversations::ConversationUnreadErrorPayload { request_id }
                                    );
                                    if socket.send(Message::Text(serde_json::to_string(&error).unwrap().into())).await.is_err() { break; }
                                    continue;
                                }
                                states_request_id = Some(request_id);
                                states_subscription.send_replace(if conversations.is_empty() { None } else {
                                    Some(crate::services::unread::states::StateWatch {
                                        request_id,
                                        generation: 0,
                                        conversations,
                                    })
                                });
                            }
                            ClientWsMessage::MessageSyncResume(params) => {
                                if let Some(driver) = sync.as_mut() {
                                    let last = params.last;
                                    if let Err(error) = driver.resume(params, TicketSyncSink(&mut socket)).await {
                                        close_sync_error(&mut socket, error).await;
                                        break;
                                    }
                                    if last && TicketSyncSink(&mut socket).send(
                                        &ServerWsMessage::MessageSyncResumed(crate::dto::message_sync::MessageSyncResumed {}),
                                    ).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            ClientWsMessage::MessageSyncPage(params) => {
                                if let Some(driver) = sync.as_mut() {
                                    if let Err(error) = driver.page(params, TicketSyncSink(&mut socket)).await {
                                        close_sync_error(&mut socket, error).await;
                                        break;
                                    }
                                }
                            }
                            ClientWsMessage::Auth { .. } | ClientWsMessage::Unknown => {}
                        }
                    }
                    Some(Err(error)) if is_message_too_big(&error) => {
                        let _ = timeout(RPC_IO_TIMEOUT, socket.send(message_too_big_close())).await;
                        break;
                    }
                    Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }
    }
    unread_task.abort();
    states_task.abort();
    registry.remove_connection(uid, conn_id);
    state
        .metrics
        .ws
        .record_connection_duration(started_at.elapsed().as_secs_f64());
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new()
        .routes(utoipa_axum::routes!(ws_handler))
        .routes(utoipa_axum::routes!(get_ws_ticket))
        .routes(utoipa_axum::routes!(get_online_clients))
}

#[cfg(test)]
mod rpc_tests;

#[cfg(test)]
mod tests {
    use super::selects_rpc;
    use crate::services::presence::parse_legacy_presence_watch;

    #[test]
    fn first_object_with_jsonrpc_selects_rpc_without_falling_back_to_legacy() {
        assert!(selects_rpc(
            r#"{"jsonrpc":"2.0","method":"session.open","id":"1"}"#
        ));
        assert!(selects_rpc(
            r#"{"jsonrpc":null,"type":"auth","ticket":"legacy"}"#
        ));
        assert!(!selects_rpc(r#"{"type":"auth","ticket":"legacy"}"#));
        assert!(!selects_rpc(r#"["jsonrpc"]"#));
        assert!(!selects_rpc(r#"{"jsonrpc""2.0"}"#));
    }

    #[test]
    fn legacy_presence_watch_replaces_with_empty_scope_without_publication() {
        assert!(matches!(
            parse_legacy_presence_watch(Some(4), Some(Vec::new()), Some(Vec::new())),
            Some(None)
        ));
    }

    #[test]
    fn legacy_presence_watch_rejects_scopes_above_protocol_bounds() {
        assert!(parse_legacy_presence_watch(Some(4), Some((0..101).collect()), None).is_none());
    }

    #[tokio::test]
    async fn oversized_ws_frames_close_with_1009_via_axum_downcast() {
        use axum::{extract::ws::WebSocketUpgrade, routing::get, Router};
        use futures::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::{
            connect_async,
            tungstenite::{
                protocol::frame::{
                    coding::{CloseCode, Data, OpCode},
                    Frame,
                },
                Message as ClientMessage,
            },
        };

        let limit = crate::rpc::session::MAX_FRAME_BYTES;
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| async move {
                ws.max_message_size(limit).max_frame_size(limit).on_upgrade(
                    |mut socket| async move {
                        while let Some(incoming) = socket.recv().await {
                            if let Err(error) = incoming {
                                if super::is_message_too_big(&error) {
                                    let _ = socket.send(super::message_too_big_close()).await;
                                }
                                break;
                            }
                        }
                    },
                )
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let url = format!("ws://{addr}/ws");

        for fragmented in [false, true] {
            let (mut client, _) = connect_async(&url).await.unwrap();
            let oversized = "x".repeat(limit + 1);
            if fragmented {
                let bytes = oversized.into_bytes();
                let split = bytes.len() / 2;
                client
                    .send(ClientMessage::Frame(Frame::message(
                        bytes[..split].to_vec(),
                        OpCode::Data(Data::Text),
                        false,
                    )))
                    .await
                    .unwrap();
                let _ = client
                    .send(ClientMessage::Frame(Frame::message(
                        bytes[split..].to_vec(),
                        OpCode::Data(Data::Continue),
                        true,
                    )))
                    .await;
            } else {
                let _ = client.send(ClientMessage::Text(oversized.into())).await;
            }

            let close = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                match client.next().await.expect("close frame").expect("ws frame") {
                    ClientMessage::Close(Some(frame)) => frame,
                    other => panic!("expected close frame, got {other:?}"),
                }
            })
            .await
            .expect("close frame deadline");
            assert_eq!(close.code, CloseCode::Size);
        }

        server.abort();
    }
}
