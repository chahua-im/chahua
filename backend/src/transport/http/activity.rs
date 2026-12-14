//! Header-based client activity for HTTP requests and legacy WebSocket upgrades.

use axum::extract::State;
use axum::http::{
    header::{AUTHORIZATION, CONNECTION, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_VERSION, UPGRADE},
    HeaderMap, Method, Request,
};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use tracing::{error, warn};

use crate::errors::AppError;
use crate::features::identity::service_tokens;
use crate::transport::http::auth::{bearer_token, HeaderSession, X_APP_VERSION, X_ON_BEHALF_OF};
use crate::AppState;

const WS_UPGRADE_PATHS: [&str; 2] = ["/ws", "/ws/"];

/// Defer header authentication on upgrades until the first frame selects
/// legacy WebSocket or RPC. Ordinary HTTP requests still bind before routing.
pub async fn track_client_activity(
    State(state): State<AppState>,
    request: Request<axum::body::Body>,
    next: Next,
) -> Response {
    let request =
        if !is_websocket_upgrade_request(request.method(), request.uri().path(), request.headers())
            && request.headers().contains_key(AUTHORIZATION)
            && should_record_client_activity(request.headers())
        {
            match tokio::task::spawn_blocking(move || {
                let result = record_header_activity(&state, request.headers());
                (request, result)
            })
            .await
            {
                Ok((mut request, Ok(session))) => {
                    request.extensions_mut().insert(session);
                    request
                }
                Ok((_, Err(error))) => return error.into_response(),
                Err(error) => {
                    error!(?error, "client activity worker failed");
                    return AppError::Internal("Failed to record client activity").into_response();
                }
            }
        } else {
            request
        };

    next.run(request).await
}

/// Missing or malformed credentials are ignored, but a binding failure
/// must reject the request or close the newly upgraded legacy socket.
fn record_header_activity(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<HeaderSession, AppError> {
    let session = HeaderSession::verify(headers, state);
    if let Ok(auth) = &session.0 {
        state.client_tracking.record_activity(
            auth.uid(),
            &auth.client_id,
            app_version_from_headers(headers),
        )?;
    }
    Ok(session)
}

fn should_record_client_activity(headers: &HeaderMap) -> bool {
    !headers.contains_key(X_ON_BEHALF_OF)
        && bearer_token(headers).is_ok_and(|token| {
            !token.is_some_and(|token| token.starts_with(service_tokens::TOKEN_PREFIX))
        })
}

/// Matches the WebSocket extractor's HTTP-upgrade shape so ordinary `/ws`
/// requests, including ticket and client endpoints, retain middleware auth.
fn is_websocket_upgrade_request(method: &Method, path: &str, headers: &HeaderMap) -> bool {
    method == Method::GET
        && WS_UPGRADE_PATHS.contains(&path)
        && headers
            .get(UPGRADE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
        && headers
            .get_all(CONNECTION)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .any(|value| {
                value
                    .split(',')
                    .any(|item| item.trim().eq_ignore_ascii_case("upgrade"))
            })
        && headers.contains_key(SEC_WEBSOCKET_KEY)
        && headers.contains_key(SEC_WEBSOCKET_VERSION)
}

fn app_version_from_headers(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(X_APP_VERSION)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|version| !version.is_empty())
}

/// Bind eligible header credentials before ticket verification and keep only
/// the tracking decision for subsequent activity on the socket.
pub(in crate::transport) async fn load_legacy_header_activity(
    state: &AppState,
    headers: HeaderMap,
) -> Result<bool, AppError> {
    if !should_record_client_activity(&headers) {
        return Ok(false);
    }
    let state = state.clone();
    tokio::task::spawn_blocking(move || record_header_activity(&state, &headers))
        .await
        .map_err(|error| {
            warn!(?error, "legacy ws header activity task failed");
            AppError::Internal("Failed to record client activity")
        })??;
    Ok(true)
}

#[cfg(test)]
mod tests;
