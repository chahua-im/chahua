use std::{net::SocketAddr, time::Duration};

use axum::middleware;
use diesel::{connection::SimpleConnection, prelude::*};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::{net::TcpListener, task::JoinHandle, time::timeout};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};

use crate::transport::http::{activity::track_client_activity, api_router};
use crate::transport::rpc::{test_support, RpcServices};
use crate::AppState;

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

struct Server {
    address: SocketAddr,
    task: JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn router(services: &RpcServices) -> axum::Router {
    let state = AppState(services.0.clone());
    api_router()
        .split_for_parts()
        .0
        .layer(middleware::from_fn_with_state(
            state.clone(),
            track_client_activity,
        ))
        .with_state(state)
}
async fn server(services: &RpcServices) -> Server {
    let app = router(services);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    Server { address, task }
}

async fn connect(server: &Server, bearer: &str) -> Client {
    let mut request = format!("ws://{}/ws", server.address)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {bearer}").parse().unwrap());
    connect_async(request).await.unwrap().0
}

async fn rpc(client: &mut Client, id: &str, method: &str, params: Value) -> Value {
    client
        .send(Message::Text(
            json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    timeout(Duration::from_secs(10), async {
        while let Some(message) = client.next().await {
            if let Message::Text(text) = message.unwrap() {
                let response: Value = serde_json::from_str(&text).unwrap();
                assert_eq!(response["jsonrpc"], "2.0");
                assert!(
                    response.get("type").is_none(),
                    "RPC must never receive a legacy envelope"
                );
                if response["id"] == id {
                    assert!(
                        response.get("error").is_none(),
                        "{method}: {:?}",
                        response["error"]
                    );
                    return response["result"].clone();
                }
            }
        }
        panic!("RPC connection closed before {method} completed");
    })
    .await
    .expect("RPC response deadline")
}

async fn wait_removed(services: &RpcServices) {
    timeout(Duration::from_secs(5), async {
        while !services.ws_registry.online_connections(1).is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("registry cleanup deadline");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rpc_upgrade_ignores_conflicting_bearer_and_verifies_once_while_legacy_keeps_header_tracking(
) {
    let Some(services) = test_support::services().await else {
        return;
    };
    let server = server(&services).await;
    let body_client = uuid::Uuid::new_v4().to_string();
    let header_client = uuid::Uuid::new_v4().to_string();
    let token = services
        .auth_token_service
        .issue_session(1, &body_client, 0)
        .unwrap();
    let header_token = services
        .auth_token_service
        .issue_session(2, &header_client, 0)
        .unwrap();
    assert_eq!(services.auth_token_service.verifier_invocations(), 0);
    let mut client = connect(&server, &header_token).await;
    let opened = rpc(
        &mut client,
        "open",
        "session.open",
        json!({"protocolVersion":1,"token":token,"appVersion":"test"}),
    )
    .await;
    assert_eq!(opened["uid"], 1);
    assert_eq!(opened["clientId"], body_client);
    assert_eq!(services.auth_token_service.verifier_invocations(), 1);
    for index in 0..20 {
        let method = if index % 2 == 0 {
            "users.getMe"
        } else {
            "session.ping"
        };
        let result = rpc(&mut client, &format!("call-{index}"), method, json!({})).await;
        if method == "users.getMe" {
            assert_eq!(result["uid"], 1);
        } else {
            assert_eq!(result, Value::Null);
        }
    }
    let refreshed = rpc(&mut client, "refresh", "auth.refresh", json!({})).await;
    assert!(refreshed["token"].is_string());
    assert_eq!(services.auth_token_service.verifier_invocations(), 1);
    {
        let mut connection = services.db.get().unwrap();
        let count = crate::schema::clients::table
            .filter(crate::schema::clients::client_id.eq(&header_client))
            .count()
            .get_result::<i64>(&mut connection)
            .unwrap();
        assert_eq!(count, 0, "RPC must not record the upgrade-header client");
    }
    client.close(None).await.unwrap();
    wait_removed(&services).await;

    let mut reconnected = connect(&server, &header_token).await;
    assert_eq!(
        rpc(
            &mut reconnected,
            "reopen",
            "session.open",
            json!({"protocolVersion":1,"token":token})
        )
        .await["uid"],
        1
    );
    assert_eq!(services.auth_token_service.verifier_invocations(), 2);
    reconnected.close(None).await.unwrap();
    wait_removed(&services).await;

    let ticket = services
        .auth_token_service
        .issue_legacy_session(1, &body_client, 0)
        .unwrap();
    let mut legacy = connect(&server, &header_token).await;
    legacy
        .send(Message::Text(
            json!({"type":"auth","ticket":ticket}).to_string().into(),
        ))
        .await
        .unwrap();
    legacy
        .send(Message::Text(json!({"type":"ping"}).to_string().into()))
        .await
        .unwrap();
    let pong = timeout(Duration::from_secs(5), async {
        loop {
            let text = legacy.next().await.unwrap().unwrap().into_text().unwrap();
            let message: Value = serde_json::from_str(&text).unwrap();
            if message["type"] == "pong" {
                break text;
            }
            assert_eq!(message["type"], "presenceUpdate");
        }
    })
    .await
    .unwrap();
    assert_eq!(pong, r#"{"type":"pong"}"#);
    assert_eq!(
        services.auth_token_service.verifier_invocations(),
        4,
        "legacy verifies header and ticket"
    );
    {
        let mut connection = services.db.get().unwrap();
        let owner = crate::schema::clients::table
            .filter(crate::schema::clients::client_id.eq(&header_client))
            .select(crate::schema::clients::last_active_uid)
            .first::<i32>(&mut connection)
            .unwrap();
        assert_eq!(
            owner, 2,
            "legacy retains header-derived bookkeeping identity"
        );
    }
    legacy.close(None).await.unwrap();
    wait_removed(&services).await;

    let failed_client = uuid::Uuid::new_v4().to_string();
    services.db.get().unwrap().batch_execute(&format!(
        "ALTER TABLE clients ADD CONSTRAINT rpc_header_failure CHECK (client_id <> '{failed_client}')",
    )).unwrap();
    let failed_header = services
        .auth_token_service
        .issue_session(2, &failed_client, 0)
        .unwrap();
    let mut failed_legacy = connect(&server, &failed_header).await;
    failed_legacy
        .send(Message::Text(
            json!({"type":"auth","ticket":ticket}).to_string().into(),
        ))
        .await
        .unwrap();
    let closed = timeout(Duration::from_secs(5), failed_legacy.next())
        .await
        .unwrap();
    assert!(
        !matches!(closed, Some(Ok(Message::Text(_)))),
        "failed tracking must not send a new application frame"
    );
    assert_eq!(
        services.auth_token_service.verifier_invocations(),
        5,
        "failure precedes ticket verification"
    );
    assert!(
        services.ws_registry.online_connections(1).is_empty(),
        "failed legacy upgrade must not register"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pipelined_upgrade_frames_cannot_replace_the_first_authenticated_identity() {
    let Some(services) = test_support::services().await else {
        return;
    };
    let server = server(&services).await;
    let first = services
        .auth_token_service
        .issue_session(1, "first-upgrade-frame", 0)
        .unwrap();
    let later = services
        .auth_token_service
        .issue_session(2, "later-upgrade-frame", 0)
        .unwrap();
    let header = services
        .auth_token_service
        .issue_session(3, "ignored-upgrade-header", 0)
        .unwrap();
    let mut client = connect(&server, &header).await;
    for request in [
        json!({"jsonrpc":"2.0","id":"first","method":"session.open","params":{"protocolVersion":1,"token":first}}),
        json!({"jsonrpc":"2.0","id":"later","method":"session.open","params":{"protocolVersion":1,"token":later}}),
        json!({"jsonrpc":"2.0","id":"profile","method":"users.getMe"}),
    ] {
        client
            .send(Message::Text(request.to_string().into()))
            .await
            .unwrap();
    }
    let replies = timeout(Duration::from_secs(10), async {
        let mut replies = std::collections::BTreeMap::new();
        let mut first_frame = true;
        while replies.len() < 3 {
            let message = client.next().await.expect("socket remains open").unwrap();
            if let Message::Text(text) = message {
                let reply: Value = serde_json::from_str(&text).unwrap();
                if first_frame {
                    assert_eq!(
                        reply["id"], "first",
                        "the first handshake response precedes events"
                    );
                    first_frame = false;
                }
                if let Some(id) = reply["id"].as_str() {
                    replies.insert(id.to_owned(), reply);
                }
            }
        }
        replies
    })
    .await
    .expect("pipelined responses deadline");
    assert_eq!(replies["first"]["result"]["uid"], 1);
    assert_eq!(replies["later"]["error"]["code"], 1009);
    assert_eq!(replies["profile"]["result"]["uid"], 1);
    assert_eq!(services.auth_token_service.verifier_invocations(), 1);
    assert_eq!(services.ws_registry.online_connections(1).len(), 1);
    assert!(services.ws_registry.online_connections(2).is_empty());
    assert!(services.ws_registry.online_connections(3).is_empty());
    assert_eq!(
        rpc(&mut client, "after-conflict", "users.getMe", json!({})).await["uid"],
        1
    );
    client.close(None).await.unwrap();
    wait_removed(&services).await;
}

async fn send_wire(client: &mut Client, value: Value) {
    client
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn next_wire(client: &mut Client) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            match client.next().await.expect("socket remains open").unwrap() {
                Message::Text(text) => return serde_json::from_str(&text).unwrap(),
                Message::Close(frame) => panic!("unexpected close {frame:?}"),
                _ => {}
            }
        }
    })
    .await
    .expect("wire frame deadline")
}

async fn after_presence(client: &mut Client) -> Value {
    loop {
        let frame = next_wire(client).await;
        if frame["method"] != "events.presenceUpdate" && frame["type"] != "presenceUpdate" {
            return frame;
        }
    }
}

async fn next_notification(client: &mut Client, method: &str) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            let frame = next_wire(client).await;
            if frame["method"] == method {
                return frame["params"].clone();
            }
        }
    })
    .await
    .expect("notification deadline")
}

async fn send_call(client: &mut Client, id: &str, method: &str, params: Value) {
    send_wire(
        client,
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unread_sync_negotiates_independently_and_delivers_to_mixed_connections() {
    use crate::{
        features::inbox::dto::{
            conversations::{AdvanceReadResponse, ConversationRef, ReadChange},
            read_receipts::ReadReceiptChangedPayload,
        },
        services::events::ServerWsMessage,
    };
    use std::sync::Arc;

    let Some(services) = test_support::services().await else {
        return;
    };
    let server = server(&services).await;
    let issue = |client_id| {
        services
            .auth_token_service
            .issue_session(1, client_id, 0)
            .unwrap()
    };
    let header = issue("unread-header");
    let ticket_token = services
        .auth_token_service
        .issue_legacy_session(1, "unread-ticket", 0)
        .unwrap();
    let mut upgraded_ticket = connect(&server, &header).await;
    send_wire(
        &mut upgraded_ticket,
        json!({"type":"auth", "ticket":ticket_token, "messageSync":1, "unreadSync":1}),
    )
    .await;
    assert_eq!(
        next_wire(&mut upgraded_ticket).await,
        json!({"type":"messageSyncHello", "payload":{"version":1}})
    );
    assert_eq!(
        next_wire(&mut upgraded_ticket).await,
        json!({"type":"unreadSyncHello", "payload":{"version":1}})
    );
    let mut legacy_ticket = connect(&server, &header).await;
    send_wire(
        &mut legacy_ticket,
        json!({"type":"auth", "ticket":ticket_token, "unreadSync":"1"}),
    )
    .await;
    assert_eq!(
        next_wire(&mut legacy_ticket).await["type"],
        "presenceUpdate"
    );

    let mut upgraded_rpc = connect(&server, &header).await;
    send_call(
        &mut upgraded_rpc,
        "open",
        "session.open",
        json!({"protocolVersion":1, "token":issue("unread-rpc"), "unreadSync":1}),
    )
    .await;
    let opened = next_wire(&mut upgraded_rpc).await;
    assert_eq!(opened["id"], "open");
    assert_eq!(opened["result"]["unreadSync"], 1);
    assert!(opened["result"].get("messageSync").is_none());
    let mut legacy_rpc = connect(&server, &header).await;
    send_call(
        &mut legacy_rpc,
        "open",
        "session.open",
        json!({"protocolVersion":1, "token":issue("message-only-rpc"), "messageSync":1, "unreadSync":2}),
    )
    .await;
    let opened = next_wire(&mut legacy_rpc).await;
    assert_eq!(opened["id"], "open");
    assert_eq!(opened["result"]["messageSync"], 1);
    assert!(opened["result"].get("unreadSync").is_none());

    services.ws_registry.publish_read_change(
        1,
        ReadChange::Advanced {
            conversation: ConversationRef {
                chat_id: 42,
                thread_id: None,
            },
            progress: AdvanceReadResponse {
                last_read_message_id: Some(88),
                caught_up: true,
                personal_revision: 2,
            },
        },
    );
    let invalidation = ReadReceiptChangedPayload {
        chat_id: 42,
        privacy_changed: None,
        reader_uid: None,
        thread_root_id: None,
        peer_last_read_message_id: None,
        personal_revision: None,
    };
    let receipt = ReadReceiptChangedPayload {
        peer_last_read_message_id: Some(99),
        personal_revision: Some(3),
        ..invalidation.clone()
    };
    services.ws_registry.publish_receipt(
        1,
        Arc::new(ServerWsMessage::ReadReceiptChanged(invalidation)),
        Arc::new(ServerWsMessage::ReadReceiptChanged(receipt)),
    );

    let ticket_change = after_presence(&mut upgraded_ticket).await;
    let rpc_change = after_presence(&mut upgraded_rpc).await;
    assert_eq!(ticket_change["type"], "conversationReadStateChanged");
    assert_eq!(rpc_change["method"], "events.conversationReadStateChanged");
    assert_eq!(rpc_change["params"], ticket_change["payload"]);

    let legacy_payload = json!({"chatId":"42"});
    let upgraded_payload = json!({
        "chatId":"42", "peerLastReadMessageId":"99", "personalRevision":"3"
    });
    for (client, payload) in [
        (&mut upgraded_ticket, &upgraded_payload),
        (&mut legacy_ticket, &legacy_payload),
    ] {
        assert_eq!(
            after_presence(client).await,
            json!({"type":"readReceiptChanged", "payload":payload})
        );
    }
    for (client, params) in [
        (&mut upgraded_rpc, &upgraded_payload),
        (&mut legacy_rpc, &legacy_payload),
    ] {
        assert_eq!(
            after_presence(client).await,
            json!({"jsonrpc":"2.0", "method":"events.readReceiptChanged", "params":params})
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invitation_approval_is_shared_by_http_and_rpc() {
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;

    let Some(services) = test_support::services().await else {
        return;
    };
    services
        .db
        .get()
        .unwrap()
        .batch_execute(
            "INSERT INTO groups (id, name, visibility)
         VALUES (9876780000, 'Review destination', 'private'), (9876780001, 'Source', 'private');
         INSERT INTO group_membership (chat_id, uid, role)
         VALUES (9876780000, 1, 'admin'), (9876780001, 1, 'member'), (9876780001, 2, 'member');",
        )
        .unwrap();

    let admin_token = services
        .auth_token_service
        .issue_session(1, "invite-review-admin", 0)
        .unwrap();
    let applicant_token = services
        .auth_token_service
        .issue_session(2, "invite-review-applicant", 0)
        .unwrap();
    let server = server(&services).await;
    let mut admin = connect(&server, &admin_token).await;
    let mut applicant = connect(&server, &applicant_token).await;
    for (client, token) in [
        (&mut admin, &admin_token),
        (&mut applicant, &applicant_token),
    ] {
        rpc(
            client,
            "open",
            "session.open",
            json!({"protocolVersion": 1, "token": token}),
        )
        .await;
    }

    let chat_id = "9876780000";
    let question = "你是在哪里看到这个群的？";
    let invite = rpc(&mut admin, "create", "invites.create", json!({
        "chatId": chat_id, "inviteType": "generic", "requirement": {"type": "chatMembership", "chatId": "9876780001"}, "requiresApproval": true,
        "approvalQuestion": format!("  {question}  "),
    })).await;
    assert_eq!(invite["requiredChatId"], "9876780001");
    let request = |method, path: &str, body: Value| {
        Request::builder()
            .method(method)
            .uri(path)
            .header("authorization", format!("Bearer {applicant_token}"))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };
    let app = router(&services);
    let code = invite["code"].as_str().unwrap();
    let card = rpc(
        &mut applicant,
        "card",
        "invites.getCard",
        json!({"inviteCode": code}),
    )
    .await;
    assert_eq!(
        card,
        json!({"name": "Review destination", "description": null, "avatar": null, "expiresAt": null})
    );
    let response = app
        .clone()
        .oneshot(request(
            "GET",
            &format!("/invites/invite?inviteCode={code}"),
            Value::Null,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let preview: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(preview["canApply"], true);
    assert_eq!(preview["canJoin"], false);
    assert!(preview["invite"]["requiredChatId"].is_null());
    assert_eq!(preview["invite"]["requiresApproval"], true);
    assert_eq!(preview["invite"]["approvalQuestion"], question);
    let response = app
        .clone()
        .oneshot(request("POST", "/invites/redeem", json!({"code": code})))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = app
        .clone()
        .oneshot(request(
            "POST",
            "/invites/join-requests",
            json!({"code": code}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let answer = "通过周末计划群";
    let response = app
        .clone()
        .oneshot(request(
            "POST",
            "/invites/join-requests",
            json!({"code": code, "verificationMessage": format!("  {answer}  ")}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let application: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(application["status"], "pending");
    assert_eq!(
        next_notification(&mut admin, "events.inviteJoinRequestsChanged").await,
        json!({"chatId": chat_id})
    );
    let repeated = rpc(
        &mut applicant,
        "retry",
        "invites.apply",
        json!({"code": code, "verificationMessage": "replace attempt"}),
    )
    .await;
    assert_eq!(repeated["id"], application["id"]);
    assert_eq!(repeated["verificationMessage"], answer);
    assert_eq!(
        rpc(&mut applicant, "counts", "invites.pendingChats", json!({})).await["chats"],
        json!([])
    );

    let queue = rpc(
        &mut admin,
        "list",
        "invites.listJoinRequests",
        json!({"chatId": chat_id}),
    )
    .await;
    assert_eq!(queue["requests"][0]["id"], application["id"]);
    assert_eq!(queue["requests"][0]["applicantUid"], 2);
    assert!(queue["requests"][0]["applicantName"].is_string());
    assert_eq!(queue["requests"][0]["verificationQuestion"], question);
    assert_eq!(queue["requests"][0]["verificationMessage"], answer);
    let counts = rpc(&mut admin, "counts", "invites.pendingChats", json!({})).await;
    assert_eq!(counts["chats"][0]["count"], 1);
    rpc(
        &mut admin,
        "expire",
        "invites.update",
        json!({
            "inviteId": invite["id"], "expiresAt": "2001-01-01T00:00:00Z",
        }),
    )
    .await;
    let preview = rpc(
        &mut applicant,
        "expired",
        "invites.getByCode",
        json!({"inviteCode": code}),
    )
    .await;
    assert_eq!(preview["requestStatus"], "pending");
    assert_eq!(preview["canApply"], false);
    let approved = rpc(
        &mut admin,
        "approve",
        "invites.decideJoinRequest",
        json!({
            "requestId": application["id"], "decision": "approve",
        }),
    )
    .await;
    assert_eq!(approved["status"], "approved");
    assert_eq!(
        rpc(
            &mut admin,
            "counts-after",
            "invites.pendingChats",
            json!({})
        )
        .await["chats"],
        json!([])
    );
    assert_eq!(
        next_notification(&mut applicant, "events.chatMembershipChanged").await["chatId"],
        chat_id
    );
    let response = app
        .oneshot(request(
            "GET",
            &format!("/invites/join-requests/mine?chatId={chat_id}"),
            Value::Null,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mine: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(mine["request"], approved);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn message_sync_both_protocols_isolate_live_events_and_order_rpc_pages() {
    let Some(services) = test_support::services().await else {
        return;
    };
    services
        .db
        .get()
        .unwrap()
        .batch_execute(
            "-- These are temp tables. Resume should attach only the fixture chat.
         DELETE FROM group_membership WHERE uid IN (1, 2);
         INSERT INTO groups (id, name, membership_message_visibility)
             VALUES (9876770000, 'sync wire', 'admins');
         INSERT INTO group_membership (chat_id, uid, role)
             VALUES (9876770000, 1, 'member'), (9876770000, 2, 'admin');",
        )
        .unwrap();
    let server = server(&services).await;
    let token = |uid, client, ticket| {
        if ticket {
            services
                .auth_token_service
                .issue_legacy_session(uid, client, 0)
                .unwrap()
        } else {
            services
                .auth_token_service
                .issue_session(uid, client, 0)
                .unwrap()
        }
    };
    let chat_id = "9876770000";
    let mut ticket = connect(&server, &token(1, "sync-ticket-header", false)).await;
    send_wire(
        &mut ticket,
        json!({"type": "auth", "ticket": token(1, "sync-ticket", true), "messageSync": 1}),
    )
    .await;
    assert_eq!(
        next_wire(&mut ticket).await,
        json!({"type": "messageSyncHello", "payload": {"version": 1}})
    );
    assert_eq!(next_wire(&mut ticket).await["type"], "presenceUpdate");
    send_wire(
        &mut ticket,
        json!({"type": "messageSyncResume", "chats": [], "last": true, "priorityChatId": chat_id}),
    )
    .await;
    let frame = after_presence(&mut ticket).await;
    assert_eq!(frame["type"], "messageSyncReset");
    assert_eq!(frame["payload"]["chatId"], chat_id);
    assert_eq!(
        after_presence(&mut ticket).await,
        json!({"type": "messageSyncResumed", "payload": {}})
    );
    let request_id = 4_294_967_296_u64;
    send_wire(
        &mut ticket,
        json!({"type": "messageSyncPage", "requestId": request_id, "chatId": chat_id}),
    )
    .await;
    let ticket_page = after_presence(&mut ticket).await;
    assert_eq!(ticket_page["type"], "messageSyncPageResult");
    assert_eq!(ticket_page["payload"]["requestId"], request_id);
    assert_eq!(ticket_page["payload"]["at"], frame["payload"]["cursor"]);
    assert_eq!(ticket_page["payload"]["page"]["messages"], json!([]));

    let mut legacy_ticket = connect(&server, &token(1, "old-ticket-header", false)).await;
    send_wire(
        &mut legacy_ticket,
        json!({"type": "auth", "ticket": token(1, "old-ticket", true), "messageSync": 9}),
    )
    .await;
    assert_eq!(
        next_wire(&mut legacy_ticket).await["type"],
        "presenceUpdate"
    );
    let mut legacy_rpc = connect(&server, &token(1, "old-rpc-header", false)).await;
    let opened = rpc(
        &mut legacy_rpc,
        "open",
        "session.open",
        json!({
            "protocolVersion": 1, "token": token(1, "old-rpc", false), "messageSync": 9,
        }),
    )
    .await;
    assert!(opened.get("messageSync").is_none());
    send_call(
        &mut legacy_rpc,
        "disabled",
        "messageSync.resume",
        json!({"chats": [], "last": true}),
    )
    .await;
    let disabled = after_presence(&mut legacy_rpc).await;
    assert_eq!(disabled["id"], "disabled");
    assert_eq!(
        disabled["error"]["message"],
        "message sync is not enabled for this session"
    );

    let receiver_token = token(1, "sync-rpc", false);
    let mut receiver = connect(&server, &receiver_token).await;
    let opened = rpc(
        &mut receiver,
        "open",
        "session.open",
        json!({
            "protocolVersion": 1, "token": &receiver_token, "messageSync": 1,
        }),
    )
    .await;
    assert_eq!(opened["messageSync"], 1);
    send_call(
        &mut receiver,
        "first-chunk",
        "messageSync.resume",
        json!({
            "chats": [{"chatId": chat_id}],
            "last": false,
        }),
    )
    .await;
    send_call(
        &mut receiver,
        "resume",
        "messageSync.resume",
        json!({
            "chats": [], "last": true, "priorityChatId": chat_id,
        }),
    )
    .await;
    let mut saw_reset = false;
    let mut replies = std::collections::HashSet::new();
    while replies.len() < 2 {
        let frame = after_presence(&mut receiver).await;
        if frame["method"] == "events.messageSyncReset" {
            assert!(!saw_reset);
            assert_eq!(frame["params"]["chatId"], chat_id);
            saw_reset = true;
        } else {
            let id = frame["id"].as_str().unwrap();
            assert!(id == "first-chunk" || (id == "resume" && saw_reset));
            assert_eq!(frame["result"], json!({}));
            assert!(replies.insert(id.to_owned()));
        }
    }

    let sender_token = token(2, "sync-test-sender", false);
    let mut sender = connect(&server, &sender_token).await;
    rpc(
        &mut sender,
        "open",
        "session.open",
        json!({"protocolVersion": 1, "token": &sender_token}),
    )
    .await;
    let sent = rpc(&mut sender, "send", "messages.send", json!({
        "chatId": chat_id, "message": "live", "messageType": "text", "clientGeneratedId": "sync-wire-send",
    })).await;
    let msg_id = sent["id"].as_str().unwrap();
    let live = after_presence(&mut receiver).await;
    assert_eq!(live["method"], "events.messageSyncBatch");
    assert_eq!(live["params"]["changes"][0]["message"]["id"], msg_id);
    assert_eq!(live["params"]["changes"][0]["appeared"], true);
    let ticket_live = after_presence(&mut ticket).await;
    assert_eq!(ticket_live["type"], "messageSyncBatch");
    assert_eq!(
        ticket_live["payload"]["changes"][0]["message"]["id"],
        msg_id
    );
    assert_eq!(
        after_presence(&mut legacy_rpc).await["method"],
        "events.message"
    );
    assert_eq!(after_presence(&mut legacy_ticket).await["type"], "message");

    rpc(
        &mut sender,
        "announce",
        "groups.addMember",
        json!({"chatId": chat_id, "uid": 3}),
    )
    .await;
    let hidden = after_presence(&mut receiver).await;
    assert_eq!(hidden["method"], "events.messageSyncBatch");
    assert_eq!(hidden["params"]["from"], live["params"]["to"]);
    assert_eq!(hidden["params"]["changes"], json!([]));
    let checkpoint = hidden["params"]["to"].clone();
    assert_ne!(checkpoint, live["params"]["to"]);
    let ticket_hidden = after_presence(&mut ticket).await;
    assert_eq!(ticket_hidden["type"], "messageSyncBatch");
    assert_eq!(ticket_hidden["payload"], hidden["params"]);
    receiver.close(None).await.unwrap();
    let edit = |body| {
        diesel::update(crate::schema::messages::table.find(msg_id.parse::<i64>().unwrap()))
            .set(crate::schema::messages::message.eq(body))
            .execute(&mut services.db.get().unwrap())
            .unwrap();
    };
    edit("while offline");
    let mut receiver = connect(&server, &receiver_token).await;
    rpc(
        &mut receiver,
        "open",
        "session.open",
        json!({
            "protocolVersion": 1, "token": &receiver_token, "messageSync": 1,
        }),
    )
    .await;
    // Cross the batch boundary with explicitly named inaccessible chats.
    // The higher priority chat must still replay before any revocations.
    let absent: Vec<_> = (1..=128)
        .map(|id| json!({"chatId": id.to_string()}))
        .collect();
    send_call(
        &mut receiver,
        "absent",
        "messageSync.resume",
        json!({
            "chats": absent, "last": false,
        }),
    )
    .await;
    assert_eq!(after_presence(&mut receiver).await["result"], json!({}));
    send_call(
        &mut receiver,
        "resume",
        "messageSync.resume",
        json!({
            "chats": [{"chatId": chat_id, "cursor": checkpoint}], "last": true,
            "priorityChatId": chat_id,
        }),
    )
    .await;
    let resumed = after_presence(&mut receiver).await;
    assert_eq!(resumed["method"], "events.messageSyncBatch");
    assert_eq!(resumed["params"]["from"], checkpoint);
    assert_eq!(
        resumed["params"]["changes"][0]["message"]["message"],
        "while offline"
    );
    let ready = after_presence(&mut receiver).await;
    assert_eq!(ready["method"], "events.messageSyncReady");
    assert_eq!(ready["params"]["cursor"], resumed["params"]["to"]);
    for id in 1..=128 {
        let revoked = after_presence(&mut receiver).await;
        assert_eq!(revoked["method"], "events.messageSyncRevoked");
        assert_eq!(revoked["params"]["chatId"], id.to_string());
    }
    assert_eq!(after_presence(&mut receiver).await["result"], json!({}));

    edit("inside page snapshot");
    send_call(
        &mut receiver,
        "page",
        "messageSync.page",
        json!({"requestId": request_id, "chatId": chat_id}),
    )
    .await;
    let batch = after_presence(&mut receiver).await;
    assert_eq!(batch["method"], "events.messageSyncBatch");
    let page = after_presence(&mut receiver).await;
    assert_eq!(page["method"], "events.messageSyncPageResult");
    assert_eq!(page["params"]["at"], batch["params"]["to"]);
    assert_eq!(page["params"]["requestId"], request_id);
    assert_eq!(
        page["params"]["page"]["messages"][0]["message"],
        "inside page snapshot"
    );
    assert_eq!(after_presence(&mut receiver).await["result"], json!({}));

    rpc(
        &mut sender,
        "role",
        "groups.updateMember",
        json!({"chatId": chat_id, "uid": 1, "role": "admin"}),
    )
    .await;
    let reset = next_notification(&mut receiver, "events.messageSyncReset").await;
    assert_eq!(reset["chatId"], chat_id);
    assert_eq!(reset["reason"], "visibilityChanged");

    rpc(
        &mut sender,
        "remove",
        "groups.removeMember",
        json!({"chatId": chat_id, "uid": 1}),
    )
    .await;
    let revoked = next_notification(&mut receiver, "events.messageSyncRevoked").await;
    assert_eq!(revoked, json!({"chatId": chat_id}));
    send_call(
        &mut receiver,
        "revoked",
        "messageSync.page",
        json!({"requestId": 5, "chatId": chat_id}),
    )
    .await;
    let page = next_notification(&mut receiver, "events.messageSyncPageResult").await;
    assert_eq!(
        page,
        json!({"requestId": 5, "chatId": chat_id, "at": null, "page": null})
    );
    assert_eq!(after_presence(&mut receiver).await["result"], json!({}));

    rpc(
        &mut sender,
        "rejoin",
        "groups.addMember",
        json!({"chatId": chat_id, "uid": 1}),
    )
    .await;
    let reset = next_notification(&mut receiver, "events.messageSyncReset").await;
    assert_eq!(reset["chatId"], chat_id);
    assert_eq!(reset["reason"], "noBaseline");

    send_call(
        &mut receiver,
        "duplicate",
        "messageSync.resume",
        json!({"chats": [], "last": true}),
    )
    .await;
    let error = timeout(Duration::from_secs(5), async {
        loop {
            let frame = next_wire(&mut receiver).await;
            if frame["id"] == "duplicate" {
                return frame;
            }
        }
    })
    .await
    .expect("duplicate resume error deadline");
    assert_eq!(error["error"]["code"], -32602);
    let closed = timeout(Duration::from_secs(5), receiver.next())
        .await
        .unwrap();
    use tokio_tungstenite::tungstenite::{error::ProtocolError, Error};
    assert!(matches!(
        closed,
        None | Some(Ok(Message::Close(_)))
            | Some(Err(Error::Protocol(
                ProtocolError::ResetWithoutClosingHandshake
            )))
    ));
}

#[tokio::test]
async fn message_sync_ticket_closes_when_pruned_before_final_resume_chunk() {
    use tokio_tungstenite::tungstenite::{error::ProtocolError, Error};

    let Some(services) = test_support::services().await else {
        return;
    };
    let server = server(&services).await;
    let header = services
        .auth_token_service
        .issue_session(1, "prune-header", 0)
        .unwrap();
    let ticket = services
        .auth_token_service
        .issue_legacy_session(1, "prune-ticket", 0)
        .unwrap();
    let mut client = connect(&server, &header).await;
    send_wire(
        &mut client,
        json!({"type": "auth", "ticket": ticket, "messageSync": 1}),
    )
    .await;
    assert_eq!(next_wire(&mut client).await["type"], "messageSyncHello");
    send_wire(
        &mut client,
        json!({"type": "messageSyncResume", "chats": [], "last": false}),
    )
    .await;
    send_wire(&mut client, json!({"type": "ping", "state": "inactive"})).await;
    assert_eq!(after_presence(&mut client).await["type"], "pong");

    // Heartbeats have second precision. Prune without sending a final chunk.
    timeout(Duration::from_secs(3), async {
        while !services.ws_registry.online_connections(1).is_empty() {
            services.ws_registry.prune_stale(0);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let closed = timeout(Duration::from_secs(2), client.next())
        .await
        .unwrap();
    assert!(matches!(
        closed,
        None | Some(Ok(Message::Close(_)))
            | Some(Err(Error::Protocol(
                ProtocolError::ResetWithoutClosingHandshake
            )))
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn thread_discovery_follows_unsubscribed_roots_and_stops_on_request() {
    let Some(services) = test_support::services().await else {
        return;
    };
    services.db.get().unwrap().batch_execute("
        INSERT INTO groups(id,name) VALUES (9876900000,'discovery');
        INSERT INTO group_membership(chat_id,uid) VALUES(9876900000,1),(9876900000,2);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at)
        VALUES(9876900001,9876900000,2,'text','old topic','discovery-root',now()-interval '1 year');
    ").unwrap();
    let server = server(&services).await;
    let chat = "9876900000";
    let root = "9876900001";
    let token = services
        .auth_token_service
        .issue_session(1, "discovery-viewer", 0)
        .unwrap();
    let mut receiver = connect(&server, &token).await;
    rpc(
        &mut receiver,
        "open",
        "session.open",
        json!({"protocolVersion":1,"token":token,"messageSync":1}),
    )
    .await;
    rpc(
        &mut receiver,
        "resume",
        "messageSync.resume",
        json!({"chats":[],"last":true}),
    )
    .await;
    let snapshot = |id, stop| json!({"chatId":chat,"requestId":id,"stop":stop});
    send_call(
        &mut receiver,
        "snapshot",
        "threadDiscovery.snapshot",
        snapshot(1, false),
    )
    .await;
    let initial = next_notification(&mut receiver, "events.threadDiscoverySnapshot").await;
    assert_eq!(initial["items"], json!([]));
    assert!(initial["at"].is_string());
    let sender_token = services
        .auth_token_service
        .issue_session(2, "discovery-sender", 0)
        .unwrap();
    let mut sender = connect(&server, &sender_token).await;
    rpc(
        &mut sender,
        "open",
        "session.open",
        json!({"protocolVersion":1,"token":sender_token}),
    )
    .await;
    let reply = |id| json!({"chatId":chat,"threadId":root,"message":"new","messageType":"text","clientGeneratedId":id});
    let sent = rpc(
        &mut sender,
        "reply",
        "messages.sendInThread",
        reply("discovery-reply"),
    )
    .await;
    let batch = next_notification(&mut receiver, "events.messageSyncBatch").await;
    assert_eq!(batch["from"], initial["at"]);
    let root_info = |batch: &Value| {
        batch["changes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["message"]["id"] == root)
            .unwrap()["message"]["threadInfo"]
            .clone()
    };
    let notices = |batch: &Value| {
        batch["changes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|change| &change["message"])
            .filter(|row| {
                row["systemKind"] == "thread_started" || row["systemKind"] == "thread_revived"
            })
            .cloned()
            .collect::<Vec<_>>()
    };
    let events = notices(&batch);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["systemKind"], "thread_started");
    assert_eq!(events[0]["systemLinks"]["messageId"], root);
    assert!(
        events[0]["systemLinks"]["threadIntervalDays"]
            .as_i64()
            .unwrap()
            >= 365
    );
    assert_eq!(events[0]["threadTargetPreview"]["message"], "old topic");
    assert!(events[0]["replyRootId"].is_null());
    assert!(events[0]["replyToMessage"].is_null());
    let info = root_info(&batch);
    assert_eq!(info["replyCount"], 1);
    assert!(info["activity"]["activeUntil"].is_string());
    assert!(info["activity"].get("warmUntil").is_none());
    assert!(info["activity"].get("hotUntil").is_none());
    send_call(
        &mut receiver,
        "active",
        "threadDiscovery.snapshot",
        snapshot(2, false),
    )
    .await;
    let active = next_notification(&mut receiver, "events.threadDiscoverySnapshot").await;
    assert_eq!(active["at"], batch["to"]);
    assert_eq!(active["items"][0]["threadRootId"], root);
    assert_eq!(active["items"][0]["rootPreview"]["message"], "old topic");
    assert_eq!(active["items"][0]["activity"], info["activity"]);

    rpc(
        &mut sender,
        "remove",
        "messages.delete",
        json!({"chatId":chat,"messageId":sent["id"]}),
    )
    .await;
    let removed = next_notification(&mut receiver, "events.messageSyncBatch").await;
    assert!(root_info(&removed).is_null());
    send_call(
        &mut receiver,
        "stop",
        "threadDiscovery.snapshot",
        snapshot(3, true),
    )
    .await;
    let stopped = next_notification(&mut receiver, "events.threadDiscoverySnapshot").await;
    assert!(stopped["at"].is_null());
    rpc(
        &mut sender,
        "again",
        "messages.sendInThread",
        reply("discovery-again"),
    )
    .await;
    let quiet = next_notification(&mut receiver, "events.messageSyncBatch").await;
    assert!(notices(&quiet).is_empty());
    assert_eq!(root_info(&quiet)["replyCount"], 1);
    assert!(root_info(&quiet).get("activity").is_none());

    // A resumed watch must include activity in the initial catch-up batch.
    let mut resumed = connect(&server, &token).await;
    rpc(
        &mut resumed,
        "open",
        "session.open",
        json!({"protocolVersion":1,"token":token,"messageSync":1}),
    )
    .await;
    send_call(&mut resumed,"resume","messageSync.resume",json!({
        "chats":[{"chatId":chat,"cursor":removed["to"]}],"last":true,"threadDiscoveryChatId":chat
    })).await;
    let replay = next_notification(&mut resumed, "events.messageSyncBatch").await;
    assert!(root_info(&replay)["activity"]["activeUntil"].is_string());
    services
        .db
        .get()
        .unwrap()
        .batch_execute("DELETE FROM group_membership WHERE chat_id=9876900000 AND uid=1;")
        .unwrap();
    send_call(
        &mut resumed,
        "revoked",
        "threadDiscovery.snapshot",
        snapshot(4, false),
    )
    .await;
    let revoked = next_notification(&mut resumed, "events.messageSyncRevoked").await;
    assert_eq!(revoked["chatId"], chat);
    let unavailable = next_notification(&mut resumed, "events.threadDiscoverySnapshot").await;
    assert_eq!(unavailable["items"], json!([]));
    assert!(unavailable["at"].is_null());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_replies_and_retry_publish_one_notice_per_old_root() {
    let Some(services) = test_support::services().await else {
        return;
    };
    services.db.get().unwrap().batch_execute("
        INSERT INTO groups(id,name) VALUES (9876910000,'thread-notices');
        INSERT INTO group_membership(chat_id,uid) VALUES(9876910000,1),(9876910000,2);
        INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at)
        VALUES(9876910001,9876910000,1,'text','first','notice-first',now()-interval '3 days'),
              (9876910002,9876910000,2,'text','second','notice-second',now()-interval '3 days'),
              (9876910003,9876910000,2,'text','recent','notice-recent',now()-interval '23 hours 59 minutes');
    ").unwrap();
    let server = server(&services).await;
    let mut clients = Vec::new();
    for uid in [1, 2, 1] {
        let token = services
            .auth_token_service
            .issue_session(uid, "thread-notices", 0)
            .unwrap();
        let mut client = connect(&server, &token).await;
        rpc(
            &mut client,
            "open",
            "session.open",
            json!({"protocolVersion":1,"token":token}),
        )
        .await;
        clients.push(client);
    }
    let [a, b, observer] = clients.as_mut_slice() else {
        unreachable!()
    };
    let chat = "9876910000";
    let send = "messages.sendInThread";
    let reply = |root, id| json!({"chatId":chat,"threadId":root,"message":"reply","messageType":"text","clientGeneratedId":id});
    let first = reply("9876910001", "notice-send-a");
    let (sent, other) = tokio::join!(
        rpc(a, "a", send, first.clone()),
        rpc(b, "b", send, reply("9876910001", "notice-send-b"))
    );
    assert_ne!(sent["id"], other["id"]);
    assert_eq!(rpc(a, "retry", send, first).await["id"], sent["id"]);
    let mut legacy_notices = Vec::new();
    for _ in 0..3 {
        let row = next_notification(observer, "events.message").await;
        if row["messageType"] == "system" {
            legacy_notices.push(row);
        }
    }
    assert_eq!(legacy_notices.len(), 1);
    assert_eq!(legacy_notices[0]["threadTargetPreview"]["message"], "first");
    rpc(b, "second", send, reply("9876910002", "notice-send-c")).await;
    rpc(b, "recent", send, reply("9876910003", "notice-send-d")).await;
    let history = rpc(a, "history", "messages.list", json!({"chatId":chat})).await;
    let notices: Vec<_> = history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["systemKind"] == "thread_started")
        .collect();
    assert_eq!(notices.len(), 2);
    assert_eq!(notices[0]["id"], legacy_notices[0]["id"]);
    assert_eq!(notices[1]["threadTargetPreview"]["message"], "second");
}
