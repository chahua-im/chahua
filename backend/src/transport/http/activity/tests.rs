use std::time::Duration;

use axum::{http::HeaderValue, middleware, routing::get, Router};
use tokio::time::timeout;

use super::*;
use crate::transport::http::api_router;
use crate::transport::rpc::{test_support, RpcServices};

#[test]
fn automation_credentials_are_excluded_from_client_tracking() {
    let mut headers = HeaderMap::new();
    // Header eligibility remains shared by HTTP and the deferred legacy
    // WebSocket path; RPC never uses it after first-frame selection.
    assert!(should_record_client_activity(&headers));
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_static("Bearer user-session"),
    );
    assert!(should_record_client_activity(&headers));

    let credential = format!("Bearer svc_{}_{}", "ab".repeat(16), "cd".repeat(32));
    headers.insert(AUTHORIZATION, HeaderValue::from_str(&credential).unwrap());
    assert!(!should_record_client_activity(&headers));
    headers.insert(X_ON_BEHALF_OF, HeaderValue::from_static("42"));
    assert!(!should_record_client_activity(&headers));

    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_static("Bearer user-session"),
    );
    assert!(!should_record_client_activity(&headers));
}

#[test]
fn only_real_websocket_upgrades_defer_header_authentication_and_activity() {
    let mut headers = HeaderMap::new();
    assert!(!is_websocket_upgrade_request(&Method::GET, "/ws", &headers));
    headers.insert(UPGRADE, HeaderValue::from_static("websocket"));
    headers.insert(CONNECTION, HeaderValue::from_static("keep-alive, Upgrade"));
    assert!(!is_websocket_upgrade_request(&Method::GET, "/ws", &headers));
    headers.insert(SEC_WEBSOCKET_KEY, HeaderValue::from_static("test-key"));
    headers.insert(SEC_WEBSOCKET_VERSION, HeaderValue::from_static("13"));

    assert!(is_websocket_upgrade_request(&Method::GET, "/ws", &headers));
    assert!(is_websocket_upgrade_request(&Method::GET, "/ws/", &headers));
    assert!(!is_websocket_upgrade_request(
        &Method::POST,
        "/ws",
        &headers
    ));
    assert!(!is_websocket_upgrade_request(
        &Method::GET,
        "/ws/ticket",
        &headers
    ));
    assert!(!is_websocket_upgrade_request(
        &Method::GET,
        "/ws/clients",
        &headers
    ));
}

#[test]
fn app_version_header_is_trimmed_and_empty_values_are_ignored() {
    let mut headers = HeaderMap::new();
    headers.insert(X_APP_VERSION, HeaderValue::from_static("  1.2.3  "));
    assert_eq!(app_version_from_headers(&headers), Some("1.2.3"));

    headers.insert(X_APP_VERSION, HeaderValue::from_static("   "));
    assert_eq!(app_version_from_headers(&headers), None);
}

fn router(services: &RpcServices) -> Router {
    let state = AppState(services.0.clone());
    api_router()
        .split_for_parts()
        .0
        .route("/activity-probe", get(|| async { "ok" }))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            track_client_activity,
        ))
        .with_state(state)
}

#[tokio::test]
async fn activity_and_authenticated_routes_share_only_the_current_request_identity() {
    use tower::ServiceExt;

    let Some(services) = test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, "http-identity", 0)
        .unwrap();
    let app = router(&services);
    for path in ["/users/me", "/friends"] {
        for (bearer, status) in [
            (token.as_str(), axum::http::StatusCode::OK),
            ("invalid", axum::http::StatusCode::UNAUTHORIZED),
        ] {
            let before = services.auth_token_service.verifier_invocations();
            let request = Request::builder()
                .uri(path)
                .header(AUTHORIZATION, format!("Bearer {bearer}"))
                .body(axum::body::Body::empty())
                .unwrap();
            assert_eq!(
                app.clone().oneshot(request).await.unwrap().status(),
                status,
                "{path}"
            );
            assert_eq!(
                services.auth_token_service.verifier_invocations(),
                before + 1
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn warmed_http_activity_does_not_wait_for_a_database_connection() {
    use tower::ServiceExt;

    let Some(services) = test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, "http-warm-activity", 0)
        .unwrap();
    let app = router(&services);
    let request = |version: &str| {
        axum::http::Request::builder()
            .uri("/activity-probe")
            .header("authorization", format!("Bearer {token}"))
            .header("x-app-version", version)
            .body(axum::body::Body::empty())
            .unwrap()
    };
    assert_eq!(
        app.clone()
            .oneshot(request("first"))
            .await
            .unwrap()
            .status(),
        axum::http::StatusCode::OK
    );

    let connection = services.db.get().expect("hold the only DB connection");
    let response = timeout(Duration::from_secs(1), app.oneshot(request("second"))).await;
    drop(connection);
    assert_eq!(
        response
            .expect("warmed tracking must not wait for the pool")
            .unwrap()
            .status(),
        axum::http::StatusCode::OK
    );
}

#[tokio::test]
async fn waiting_http_database_operation_does_not_stall_other_requests() {
    use tower::ServiceExt;

    let Some(services) = test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, "http-database-isolation", 0)
        .unwrap();
    let app = router(&services);
    let request = || {
        axum::http::Request::builder()
            .uri("/friends")
            .header("authorization", format!("Bearer {token}"))
            .body(axum::body::Body::empty())
            .unwrap()
    };
    assert_eq!(
        app.clone().oneshot(request()).await.unwrap().status(),
        axum::http::StatusCode::OK
    );
    let connection = services.db.get().unwrap();
    let pending = tokio::spawn(app.clone().oneshot(request()));
    tokio::time::sleep(Duration::from_millis(10)).await;
    let probe = timeout(
        Duration::from_secs(1),
        app.oneshot(
            axum::http::Request::builder()
                .uri("/activity-probe")
                .body(axum::body::Body::empty())
                .unwrap(),
        ),
    )
    .await;
    let still_waiting = !pending.is_finished();
    drop(connection);
    assert_eq!(
        probe
            .expect("pool wait must not stall the executor")
            .unwrap()
            .status(),
        axum::http::StatusCode::OK
    );
    assert!(still_waiting, "database work must wait for a connection");
    assert_eq!(
        timeout(Duration::from_secs(5), pending)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .status(),
        axum::http::StatusCode::OK
    );
}

#[tokio::test]
async fn service_token_authentication_wait_does_not_stall_other_requests() {
    use tower::ServiceExt;

    let Some(services) = test_support::services().await else {
        return;
    };
    let app = Router::new()
        .route(
            "/principal",
            get(|_: crate::features::identity::authentication::Principal| async { "authorized" }),
        )
        .route("/probe", get(|| async { "responsive" }))
        .with_state(AppState(services.0.clone()));
    let credential = services
        .identity
        .generate_service_credential()
        .unwrap()
        .credential;
    let connection = services.db.get().unwrap();
    let pending = tokio::spawn(
        app.clone().oneshot(
            axum::http::Request::builder()
                .uri("/principal")
                .header("authorization", format!("Bearer {credential}"))
                .header("x-on-behalf-of", "invalid")
                .body(axum::body::Body::empty())
                .unwrap(),
        ),
    );
    tokio::time::sleep(Duration::from_millis(10)).await;
    let probe = timeout(
        Duration::from_secs(1),
        app.oneshot(
            axum::http::Request::builder()
                .uri("/probe")
                .body(axum::body::Body::empty())
                .unwrap(),
        ),
    )
    .await;
    let still_waiting = !pending.is_finished();
    drop(connection);
    assert_eq!(
        probe
            .expect("authentication pool wait must not stall the executor")
            .unwrap()
            .status(),
        axum::http::StatusCode::OK
    );
    assert!(still_waiting);
    assert_eq!(
        timeout(Duration::from_secs(5), pending)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .status(),
        axum::http::StatusCode::UNAUTHORIZED,
        "invalid credentials must still take precedence over malformed delegation"
    );
}
