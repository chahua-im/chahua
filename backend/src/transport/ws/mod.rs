//! WebSocket upgrade, protocol selection, RPC frame transport and legacy sessions.

pub mod dto;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::Response;
use futures::{SinkExt, StreamExt};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time::timeout;
use tracing::{debug, trace, warn};
use utoipa_axum::router::OpenApiRouter;

use crate::features::identity::authentication::verify_session;
use crate::features::messages::message_sync::{SyncDriver, SyncError, SyncSink};
use crate::features::presence::client_tracking::ClientTrackingService;
use crate::features::presence::snapshot::{
    parse_legacy_presence_watch, snapshot_after_pending_changes, PresenceChanges, PresenceWatch,
};
use crate::services::ws_registry;
use crate::transport::http::activity::load_legacy_header_activity;
use crate::transport::rpc::{session, RpcServices};
use crate::AppState;
use crate::{
    features::inbox::dto::conversations::UnreadSyncHello, services::events::ServerWsMessage,
    transport::ws::dto::ClientWsMessage,
};
use ws_registry::{AppPresenceState, ConnectionCapabilities};

const PONG_JSON: &str = r#"{"type":"pong"}"#;
const PRESENCE_REFRESH_INTERVAL: Duration = Duration::from_secs(15);
const RPC_IO_TIMEOUT: Duration = Duration::from_secs(10);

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
    ws.on_upgrade(move |socket| handle_auth_and_socket(socket, state, headers))
}

/// The first text frame fixes the protocol. Malformed JSON remains a silent
/// legacy-compatible negotiation failure.
async fn handle_auth_and_socket(mut socket: WebSocket, state: AppState, headers: HeaderMap) {
    let first_text = match timeout(Duration::from_secs(5), socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => text,
        _ => return,
    };

    if selects_rpc(&first_text) {
        handle_rpc_socket(socket, state, first_text.to_string()).await;
        return;
    }

    // RPC must not authenticate or track a header identity. On legacy binding
    // failure, close before ticket verification or registry registration.
    let track_client = match load_legacy_header_activity(&state, headers).await {
        Ok(track_client) => track_client,
        Err(error) => {
            warn!(?error, "legacy ws header activity rejected");
            return;
        }
    };

    let Ok(ClientWsMessage::Auth {
        ticket,
        message_sync,
        unread_sync,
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

    let uid = session.uid();
    let client_id = session.client_id;
    let registry = state.ws_registry.clone();
    let capabilities = ConnectionCapabilities {
        message_sync: message_sync.as_ref().and_then(serde_json::Value::as_u64) == Some(1),
        unread_sync: unread_sync.as_ref().and_then(serde_json::Value::as_u64) == Some(1),
    };
    let (entry, rx) = registry.register_with_capabilities(uid, client_id, capabilities);
    let hellos = [
        capabilities
            .message_sync
            .then_some(ServerWsMessage::MessageSyncHello(
                crate::features::messages::dto::message_sync::MessageSyncHello { version: 1 },
            )),
        capabilities
            .unread_sync
            .then_some(ServerWsMessage::UnreadSyncHello(UnreadSyncHello {
                version: 1,
            })),
    ];
    for hello in hellos.into_iter().flatten() {
        if TicketSyncSink(&mut socket).send(&hello).await.is_err() {
            registry.remove_connection(uid, entry.conn_id);
            return;
        }
    }
    handle_socket(socket, state, uid, registry, entry, rx, track_client).await;
}

/// Forward the negotiation frame before reading further input, and hold each
/// outbound frame's lease until the socket write completes or times out.
async fn handle_rpc_socket(socket: WebSocket, state: AppState, first_text: String) {
    let (input_rx, output_tx, dependencies, transport) =
        session::rpc_session_channels(RpcServices(state.0));
    let mut session_task = tokio::spawn(session::serve_rpc_session(
        input_rx,
        output_tx,
        dependencies,
    ));
    let session::RpcSessionTransport { input, mut output } = transport;

    if !matches!(
        timeout(RPC_IO_TIMEOUT, input.send(first_text)).await,
        Ok(Ok(()))
    ) {
        input.close();
        let _ = timeout(RPC_IO_TIMEOUT, &mut session_task).await;
        return;
    }

    let (mut writer, mut reader) = socket.split();
    loop {
        tokio::select! {
            incoming = reader.next() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    if !matches!(
                        timeout(RPC_IO_TIMEOUT, input.send(text.to_string())).await,
                        Ok(Ok(()))
                    ) {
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
                Some(Err(_)) | None => break,
            },
            outbound = output.recv() => match outbound {
                Some(frame) => {
                    let (text, lease) = frame.into_parts();
                    let sent = timeout(
                        RPC_IO_TIMEOUT,
                        writer.send(Message::Text(text.into())),
                    ).await;
                    drop(lease);
                    if !matches!(sent, Ok(Ok(()))) {
                        break;
                    }
                }
                None => break,
            },
        }
    }

    input.close();
    drop(output);
    let _ = timeout(RPC_IO_TIMEOUT, &mut session_task).await;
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

/// Drive the registered legacy connection, multiplexing live events, watch
/// results and sync pages until the socket closes or delivery fails.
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
    let mut sync = subscription
        .as_ref()
        .map(|subscription| SyncDriver::new(uid, state.replay.clone(), subscription.clone()));
    let started_at = Instant::now();
    let mut presence_changes = state.presence_service.subscribe_changes();
    let mut activity_tasks = tokio::task::JoinSet::new();
    let mut watch: Option<PresenceWatch> = None;
    let (unread_subscription, unread_receiver) = tokio::sync::watch::channel(None);
    let (unread_output, mut unread_messages) = tokio::sync::mpsc::channel(1);
    let unread_task = tokio::spawn(crate::features::inbox::unread::watch::run(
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
    let states_task = tokio::spawn(crate::features::inbox::unread::states::run(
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
                            ClientWsMessage::WatchPresence(crate::features::presence::dto::PresenceWatchParams { request_id, user_ids, chat_ids }) => {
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
                            ClientWsMessage::WatchConversationUnread(crate::features::inbox::dto::conversations::ConversationsWatchUnreadParams { request_id, views, app_badge }) => {
                                if crate::features::inbox::unread::validate_conversation_views(&views).is_err() {
                                    let error = ServerWsMessage::ConversationUnreadError(
                                        crate::features::inbox::dto::conversations::ConversationUnreadErrorPayload { request_id }
                                    );
                                    if socket.send(Message::Text(serde_json::to_string(&error).unwrap().into())).await.is_err() { break; }
                                    continue;
                                }
                                unread_request_id = Some(request_id);
                                unread_subscription.send_replace(if views.is_empty() && !app_badge { None } else {
                                    Some(crate::features::inbox::unread::watch::UnreadWatch {
                                        request_id,
                                        generation: 0,
                                        views,
                                        app_badge,
                                    })
                                });
                            }
                            ClientWsMessage::WatchConversationStates(crate::features::inbox::dto::conversations::ConversationsWatchStatesParams { request_id, conversations }) => {
                                if !crate::features::inbox::unread::states::valid_scopes(&conversations) {
                                    let error = ServerWsMessage::ConversationStatesError(
                                        crate::features::inbox::dto::conversations::ConversationUnreadErrorPayload { request_id }
                                    );
                                    if socket.send(Message::Text(serde_json::to_string(&error).unwrap().into())).await.is_err() { break; }
                                    continue;
                                }
                                states_request_id = Some(request_id);
                                states_subscription.send_replace(if conversations.is_empty() { None } else {
                                    Some(crate::features::inbox::unread::states::StateWatch {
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
                                        &ServerWsMessage::MessageSyncResumed(crate::features::messages::dto::message_sync::MessageSyncResumed {}),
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
                            ClientWsMessage::ThreadDiscoverySnapshot(params) => {
                                if let Some(driver) = sync.as_mut() {
                                    if let Err(error) = driver.discovery(params, TicketSyncSink(&mut socket)).await {
                                        close_sync_error(&mut socket, error).await;
                                        break;
                                    }
                                }
                            }
                            ClientWsMessage::Auth { .. } | ClientWsMessage::Unknown => {}
                        }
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

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(utoipa_axum::routes!(ws_handler))
}

#[cfg(test)]
mod rpc_tests;

#[cfg(test)]
mod tests;
