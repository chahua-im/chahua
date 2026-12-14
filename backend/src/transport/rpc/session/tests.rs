use super::*;
use serde_json::json;

fn budget(bytes: usize) -> RpcByteBudget {
    RpcByteBudget {
        permits: Arc::new(Semaphore::new(bytes)),
    }
}

async fn receive_json(output: &mut RpcSessionOutput) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            let frame = output.recv().await.expect("RPC output remains open");
            let (text, _lease) = frame.into_parts();
            let message: Value = serde_json::from_str(&text).expect("valid JSON-RPC message");
            if message["method"]
                .as_str()
                .is_some_and(|method| method.starts_with("events."))
            {
                continue;
            }
            return message;
        }
    })
    .await
    .expect("RPC protocol response deadline")
}

async fn open_authenticated(
    services: RpcServices,
    token: String,
) -> (
    RpcSessionInput,
    RpcSessionOutput,
    tokio::task::JoinHandle<()>,
) {
    let (input_rx, output_tx, dependencies, transport) = rpc_session_channels(services);
    let task = tokio::spawn(serve_rpc_session(input_rx, output_tx, dependencies));
    let RpcSessionTransport { input, mut output } = transport;
    input
        .send(
            json!({
                "jsonrpc": "2.0",
                "id": "open",
                "method": "session.open",
                "params": {
                    "protocolVersion": 1,
                    "token": token,
                    "appVersion": "rpc-session-test",
                },
            })
            .to_string(),
        )
        .await
        .expect("session input accepts handshake");
    let response = receive_json(&mut output).await;
    assert_eq!(response["id"], "open");
    assert_eq!(response["result"]["authenticated"], true);
    (input, output, task)
}

async fn close_session(
    input: RpcSessionInput,
    output: RpcSessionOutput,
    task: tokio::task::JoinHandle<()>,
) {
    input.close();
    drop(input);
    drop(output);
    timeout(Duration::from_secs(5), task)
        .await
        .expect("RPC session cleanup deadline")
        .expect("RPC session completes successfully");
}

#[tokio::test]
async fn prepared_response_failures_record_the_actual_outcome() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let oversized = RpcResponse::success(RpcId::Null, Value::String("x".repeat(MAX_FRAME_BYTES)));
    let prepared = prepare_recorded(
        &services,
        "session.ping",
        Instant::now(),
        Some(oversized),
        None,
        &budget(MAX_FRAME_BYTES),
    )
    .unwrap()
    .unwrap();
    assert!(!prepared.success);
    assert!(prepared.frame.text.contains("\"code\":1013"));
    let failed = prepare_recorded(
        &services,
        "session.ping",
        Instant::now(),
        Some(RpcResponse::success(RpcId::Null, Value::Null)),
        None,
        &budget(0),
    );
    assert!(failed.is_err());
    let metrics = services.metrics.render().unwrap();
    assert!(metrics.contains("api_requests_total{api=\"session.ping\",error_code=\"1013\",status=\"413\",transport=\"rpc\"} 1\n"));
    assert!(metrics.contains("api_requests_total{api=\"session.ping\",error_code=\"1429\",status=\"429\",transport=\"rpc\"} 1\n"));
}

#[tokio::test]
async fn batch_calls_notifications_and_errors_are_counted_individually() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, &uuid::Uuid::new_v4().to_string(), 0)
        .unwrap();
    let (input, mut output, task) = open_authenticated(services.clone(), token).await;
    input
        .send(
            json!([
                {"jsonrpc":"2.0","id":"ok","method":"session.ping","params":{}},
                {"jsonrpc":"2.0","method":"session.ping","params":{}},
                {"jsonrpc":"2.0","id":"bad","method":"session.ping","params":[]},
                {"jsonrpc":"2.0","id":"unknown","method":"arbitrary.unregistered"},
                {"jsonrpc":"2.0","id":"peer-response","result":null}
            ])
            .to_string(),
        )
        .await
        .unwrap();
    let response = receive_json(&mut output).await;
    assert_eq!(response.as_array().unwrap().len(), 3);
    timeout(Duration::from_secs(5), async {
        loop {
            let metrics = services.metrics.render().unwrap();
            if metrics.contains("api_requests_total{api=\"session.ping\",error_code=\"none\",status=\"200\",transport=\"rpc\"} 2\n")
                && metrics.contains("api_requests_total{api=\"session.ping\",error_code=\"-32602\",status=\"400\",transport=\"rpc\"} 1\n")
                && metrics.contains("api_requests_total{api=\"unknown\",error_code=\"-32601\",status=\"404\",transport=\"rpc\"} 1\n") {
                assert!(!metrics.contains("arbitrary.unregistered"));
                break;
            }
            tokio::task::yield_now().await;
        }
    }).await.expect("all batch calls recorded");
    close_session(input, output, task).await;
}

#[tokio::test]
async fn authenticated_session_verifies_once_across_operations_and_refresh() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, &uuid::Uuid::new_v4().to_string(), 0)
        .unwrap();
    let (input, mut output, task) = open_authenticated(services.clone(), token.clone()).await;
    assert_eq!(services.auth_token_service.verifier_invocations(), 1);

    for id in 0..10 {
        input
            .send(
                json!({
                    "jsonrpc": "2.0",
                    "id": format!("ping-{id}"),
                    "method": "session.ping",
                    "params": {},
                })
                .to_string(),
            )
            .await
            .unwrap();
        let response = receive_json(&mut output).await;
        assert_eq!(response["id"], format!("ping-{id}"));
        assert_eq!(response["result"], Value::Null);
    }
    for id in 0..10 {
        input
            .send(
                json!({
                    "jsonrpc": "2.0",
                    "id": format!("me-{id}"),
                    "method": "users.getMe",
                    "params": {},
                })
                .to_string(),
            )
            .await
            .unwrap();
        let response = receive_json(&mut output).await;
        assert_eq!(response["id"], format!("me-{id}"));
        assert_eq!(response["result"]["uid"], 1);
    }
    input
        .send(
            json!({
                "jsonrpc": "2.0",
                "id": "refresh",
                "method": "auth.refresh",
                "params": {},
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(receive_json(&mut output).await["result"]["token"].is_string());
    assert_eq!(services.auth_token_service.verifier_invocations(), 1);
    close_session(input, output, task).await;

    let (input, output, task) = open_authenticated(services.clone(), token).await;
    assert_eq!(services.auth_token_service.verifier_invocations(), 2);
    close_session(input, output, task).await;
}

#[tokio::test]
async fn in_memory_session_keeps_protocol_errors_and_duplicate_ids_transport_neutral() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, &uuid::Uuid::new_v4().to_string(), 0)
        .unwrap();
    let (input, mut output, task) = open_authenticated(services, token).await;

    input.send("{".into()).await.unwrap();
    assert_eq!(receive_json(&mut output).await["error"]["code"], -32700);

    input
        .send(
            json!([
                {
                    "jsonrpc": "2.0",
                    "id": "ping",
                    "method": "session.ping",
                    "params": {},
                },
                {
                    "jsonrpc": "2.0",
                    "id": "missing",
                    "method": "unknown.operation",
                    "params": {},
                },
                {
                    "jsonrpc": "2.0",
                    "method": "session.setAppState",
                    "params": {},
                },
            ])
            .to_string(),
        )
        .await
        .unwrap();
    let batch = receive_json(&mut output).await;
    let responses = batch.as_array().expect("batch response");
    assert_eq!(responses.len(), 2);
    assert!(responses
        .iter()
        .any(|response| response["id"] == "ping" && response.get("result").is_some()));
    assert!(responses
        .iter()
        .any(|response| response["id"] == "missing" && response["error"]["code"] == -32601));

    input
        .send(
            json!([
                {
                    "jsonrpc": "2.0",
                    "id": "duplicate",
                    "method": "session.ping",
                    "params": {},
                },
                {
                    "jsonrpc": "2.0",
                    "id": "duplicate",
                    "method": "session.ping",
                    "params": {},
                },
            ])
            .to_string(),
        )
        .await
        .unwrap();
    let duplicate = receive_json(&mut output).await;
    assert_eq!(duplicate["id"], Value::Null);
    assert_eq!(duplicate["error"]["code"], -32600);
    close_session(input, output, task).await;
}

#[tokio::test]
async fn revocation_rejects_the_correlated_call_before_session_invalidation() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, &uuid::Uuid::new_v4().to_string(), 0)
        .unwrap();
    let (input, mut output, task) = open_authenticated(services.clone(), token).await;
    {
        let mut connection = services.db.get().unwrap();
        services.token_generation.bump(&mut connection, 1).unwrap();
    }

    input
        .send(
            json!({
                "jsonrpc": "2.0",
                "id": "after-revocation",
                "method": "session.ping",
                "params": {},
            })
            .to_string(),
        )
        .await
        .unwrap();
    let rejected = receive_json(&mut output).await;
    assert_eq!(rejected["id"], "after-revocation");
    assert_eq!(rejected["error"]["code"], 1001);
    let invalidated = receive_json(&mut output).await;
    assert_eq!(invalidated["method"], "session.invalidated");
    assert_eq!(invalidated["params"]["reason"], "revoked");
    close_session(input, output, task).await;
}

#[test]
fn byte_leases_cover_active_outbound_frames_until_the_writer_drops_them() {
    let budget = budget(3);
    let lease = budget.reserve(3).unwrap();
    assert!(matches!(
        budget.reserve(1),
        Err(RpcIoError::BudgetExhausted)
    ));
    drop(lease);
    assert!(budget.reserve(3).is_ok());
}

#[tokio::test]
async fn outbound_pair_keeps_bytes_reserved_through_transport_consumption() {
    let budget = budget(3);
    let state = TransportState::new();
    let (tx, mut rx) = mpsc::channel(1);
    let (permit_tx, mut permit_rx) = mpsc::channel(1);
    let sink = RpcOutputSink {
        tx,
        permits: permit_tx,
        pair_lock: Arc::new(Mutex::new(())),
        budget: budget.clone(),
        state,
    };

    sink.send_text("rpc".into()).await.unwrap();
    assert_eq!(rx.recv().await.as_deref(), Some("rpc"));
    assert!(matches!(
        budget.reserve(1),
        Err(RpcIoError::BudgetExhausted)
    ));
    let lease = permit_rx.recv().await.unwrap();
    drop(lease);
    assert!(budget.reserve(3).is_ok());
}

#[test]
fn oversized_correlatable_request_preserves_numeric_id_without_precision_loss() {
    let id =
        oversized_request_id(r#"{"jsonrpc":"2.0","id":9007199254740993,"method":"messages.list"}"#)
            .unwrap();
    assert_eq!(
        serde_json::to_value(id).unwrap(),
        json!(9007199254740993_u64)
    );
}

#[tokio::test]
async fn batch_assembly_reserves_the_complete_array_before_enqueueing() {
    let response = RpcResponse::success(RpcId::String("a".into()), json!(1));
    let member_bytes = serde_json::to_string(&response).unwrap().len();
    let budget = budget(member_bytes + 1);
    let response = prepare_response(response, &budget).unwrap();
    let mut batch = BatchAssembly::new();
    batch.push(response, false);
    let sink = RpcOutputSink {
        tx: mpsc::channel(1).0,
        permits: mpsc::channel(1).0,
        pair_lock: Arc::new(Mutex::new(())),
        budget: budget.clone(),
        state: TransportState::new(),
    };
    assert!(matches!(
        flush_batch(batch, &sink, &budget).await,
        Err(RpcIoError::BudgetExhausted)
    ));
}

#[tokio::test]
async fn inbound_pair_holds_its_byte_lease_until_core_dispatch_takes_it() {
    let budget = budget(3);
    let state = TransportState::new();
    let (tx, mut rx) = mpsc::channel(1);
    let (permit_tx, mut permit_rx) = mpsc::channel(1);
    let input = RpcSessionInput {
        tx,
        permits: permit_tx,
        pair_lock: Arc::new(Mutex::new(())),
        budget: budget.clone(),
        metrics: crate::metrics::Metrics::new().api,
        state: state.clone(),
    };

    input.send("rpc".into()).await.unwrap();
    assert_eq!(rx.recv().await.as_deref(), Some("rpc"));
    assert!(matches!(
        budget.reserve(1),
        Err(RpcIoError::BudgetExhausted)
    ));
    let (InputLease::Frame(lease), _) = permit_rx.recv().await.unwrap() else {
        panic!("normal frame must carry a byte lease");
    };
    drop(lease);
    assert!(budget.reserve(3).is_ok());

    input.close();
    assert_eq!(input.send("x".into()).await, Err(RpcIoError::Closed));
}

mod activity_tests;

mod lease_safety_tests;

mod watch_publication_tests;

mod protocol_tests;

mod batch_id_tests;
