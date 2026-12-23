use tokio::sync::oneshot;

use crate::features::identity::dto::auth::AuthTokenResponse;
use crate::features::messages::dto::message_sync::{
    MessageSyncPageParams, MessageSyncResumeParams, ThreadDiscoveryParams,
};
use crate::transport::rpc::dto::session::EmptyResult;
use crate::transport::rpc::error::{RpcError, RpcErrorCode};
use crate::transport::rpc::session::{ControlReply, RpcControlCommand, SyncOperation};
use crate::transport::rpc::{RpcCallContext, RpcServices};
use crate::{
    features::{
        inbox::dto::conversations::{
            ConversationsWatchStatesParams, ConversationsWatchUnreadParams,
        },
        presence::dto::PresenceWatchParams,
    },
    transport::rpc::dto::{
        auth::{AuthCreateDevSessionParams, AuthCreateDevSessionResult, AuthRefreshParams},
        session::{
            SessionOpenParams, SessionOpenResult, SessionPingParams, SessionSetAppStateParams,
        },
    },
};

async fn command<T>(
    context: &RpcCallContext,
    make: impl FnOnce(ControlReply<T>) -> RpcControlCommand,
) -> Result<T, RpcError> {
    let (reply, result) = oneshot::channel();
    let command = make(reply);
    if let Some(slot) = &context.sync_control {
        slot.send(command);
    } else {
        match context.controls.try_send(command) {
            Ok(()) => {}
            Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                if let Some(close_session) = &context.close_session {
                    close_session.close();
                }
                return Err(RpcError::new(RpcErrorCode::Overloaded));
            }
            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                return Err(RpcError::with_message(
                    RpcErrorCode::Unavailable,
                    "Session unavailable",
                ));
            }
        }
    }
    let outcome = result
        .await
        .map_err(|_| RpcError::with_message(RpcErrorCode::Unavailable, "Session unavailable"))?;
    if context.rpc_id.is_none() {
        if let Err(error) = &outcome {
            if let (Some(failure), Some(guard_failures)) =
                (error.lifecycle_failure(), &context.guard_failures)
            {
                let _ = guard_failures.send(failure);
            }
        }
    }
    outcome
}

pub async fn open(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: SessionOpenParams,
) -> Result<SessionOpenResult, RpcError> {
    command(context, |reply| RpcControlCommand::Open { params, reply }).await
}

async fn sync_command(
    context: &RpcCallContext,
    operation: SyncOperation,
) -> Result<EmptyResult, RpcError> {
    command(context, |reply| RpcControlCommand::MessageSync {
        sync_seq: context
            .sync_control
            .as_ref()
            .expect("sync control slot")
            .seq,
        operation,
        reply,
    })
    .await
}

pub async fn message_sync_resume(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: MessageSyncResumeParams,
) -> Result<EmptyResult, RpcError> {
    sync_command(context, SyncOperation::Resume(params)).await
}

pub async fn message_sync_page(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: MessageSyncPageParams,
) -> Result<EmptyResult, RpcError> {
    sync_command(context, SyncOperation::Page(params)).await
}

pub async fn thread_discovery_snapshot(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: ThreadDiscoveryParams,
) -> Result<EmptyResult, RpcError> {
    sync_command(context, SyncOperation::Discovery(params)).await
}

pub async fn create_dev_session(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: AuthCreateDevSessionParams,
) -> Result<AuthCreateDevSessionResult, RpcError> {
    command(context, |reply| RpcControlCommand::CreateDevSession {
        params,
        reply,
    })
    .await
}

pub async fn refresh(
    context: &RpcCallContext,
    _services: &RpcServices,
    _params: AuthRefreshParams,
) -> Result<AuthTokenResponse, RpcError> {
    command(context, |reply| RpcControlCommand::Refresh { reply }).await
}

pub async fn ping(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: SessionPingParams,
) -> Result<(), RpcError> {
    command(context, |reply| RpcControlCommand::Ping { params, reply }).await
}

pub async fn set_app_state(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: SessionSetAppStateParams,
) -> Result<(), RpcError> {
    command(context, |reply| RpcControlCommand::SetAppState {
        params,
        reply,
    })
    .await
}

pub async fn watch_presence(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: PresenceWatchParams,
) -> Result<(), RpcError> {
    command(context, |reply| RpcControlCommand::WatchPresence {
        params,
        reply,
    })
    .await
}

pub async fn watch_unread(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: ConversationsWatchUnreadParams,
) -> Result<(), RpcError> {
    command(context, |reply| RpcControlCommand::WatchUnread {
        params,
        reply,
    })
    .await
}

pub async fn watch_states(
    context: &RpcCallContext,
    _services: &RpcServices,
    params: ConversationsWatchStatesParams,
) -> Result<(), RpcError> {
    command(context, |reply| RpcControlCommand::WatchStates {
        params,
        reply,
    })
    .await
}
