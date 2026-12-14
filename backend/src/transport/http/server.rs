use axum::body::{Body, Bytes};
use axum::http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, ORIGIN};
use axum::http::{HeaderValue, Method, Request};
use axum::{middleware, routing::get, Router};
use tower::ServiceBuilder;
use tower_http::cors::CorsLayer;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::request_id::{MakeRequestId, RequestId};
use tower_http::trace::{DefaultOnRequest, DefaultOnResponse, TraceLayer};
use tower_http::LatencyUnit;
use tower_http::ServiceBuilderExt;
use tracing::{debug_span, info, Level};

use super::auth::{X_APP_VERSION, X_CLIENT_ID};
use super::{activity, api_router, metrics, openapi};
use crate::transport::rpc;
use crate::AppState;

/// Produces a request ID from the `X-Request-ID` header or generates a new UUID.
#[derive(Clone, Default)]
struct RequestIdMaker;

impl MakeRequestId for RequestIdMaker {
    fn make_request_id<B>(&mut self, _request: &Request<B>) -> Option<RequestId> {
        let id = uuid::Uuid::new_v4().to_string();
        let hv = HeaderValue::try_from(id.as_str())
            .unwrap_or_else(|_| HeaderValue::from_static("unknown"));
        Some(RequestId::new(hv))
    }
}

const MAX_REQUEST_BODY_BYTES: usize = 50 * 1024 * 1024;

/// Apply request limits, tracing and client tracking to the API. Documentation
/// shares the outer metrics and cross-origin layers, not the authenticated routes.
pub fn router(state: AppState, cors_allowed_origins: Option<Vec<HeaderValue>>) -> Router {
    let trace_layer = TraceLayer::new_for_http()
        .make_span_with(|request: &Request<Body>| {
            let request_id = request
                .extensions()
                .get::<RequestId>()
                .and_then(|id| id.header_value().to_str().ok())
                .unwrap_or_default();
            debug_span!(
                "request",
                method = %request.method(),
                uri = %request.uri(),
                request_id = %request_id,
            )
        })
        .on_request(DefaultOnRequest::new().level(Level::DEBUG))
        .on_response(
            DefaultOnResponse::new()
                .level(Level::DEBUG)
                .latency_unit(LatencyUnit::Micros),
        );

    let http_metrics = state.metrics.api.clone();

    let (api_router, routes) = api_router().split_for_parts();
    let openapi_doc = openapi::from_routes(routes);
    let openrpc_document = Bytes::from(
        serde_json::to_vec(&rpc::schema::openrpc_document(&openapi_doc))
            .expect("OpenRPC document is serializable"),
    );

    let app = Router::new()
        .route(
            "/api-docs/openrpc.json",
            get(move || {
                let openrpc_document = openrpc_document.clone();
                async move { ([(CONTENT_TYPE, "application/json")], openrpc_document) }
            }),
        )
        .merge(api_router)
        // Keep enough headroom for sticker multipart uploads; per-feature logic still
        // enforces tighter file-size checks where needed.
        .layer(RequestBodyLimitLayer::new(MAX_REQUEST_BODY_BYTES))
        .layer(
            ServiceBuilder::new()
                .set_x_request_id(RequestIdMaker)
                .propagate_x_request_id()
                .layer(trace_layer),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            activity::track_client_activity,
        ))
        .with_state(state);

    let app = app
        .merge(
            utoipa_swagger_ui::SwaggerUi::new("/docs").url("/api-docs/openapi.json", openapi_doc),
        )
        .layer(middleware::from_fn_with_state(
            http_metrics,
            metrics::track_http_metrics,
        ));
    if let Some(allowed_origins) = cors_allowed_origins {
        info!(
            allowed_origins = ?allowed_origins,
            "Enabling CORS for configured origins"
        );
        app.layer(
            CorsLayer::new()
                .allow_origin(allowed_origins)
                .allow_credentials(true)
                .allow_methods([
                    Method::GET,
                    Method::POST,
                    Method::PUT,
                    Method::PATCH,
                    Method::DELETE,
                    Method::OPTIONS,
                ])
                .allow_headers([
                    ACCEPT,
                    AUTHORIZATION,
                    CONTENT_TYPE,
                    ORIGIN,
                    axum::http::header::HeaderName::from_static(X_APP_VERSION),
                    axum::http::header::HeaderName::from_static(X_CLIENT_ID),
                ]),
        )
    } else {
        app
    }
}
