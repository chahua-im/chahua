use diesel::{connection::SimpleConnection, prelude::*};
use serde_json::{json, Value};

use crate::transport::rpc::session::tests::*;

async fn call(
    input: &RpcSessionInput,
    output: &mut RpcSessionOutput,
    id: &str,
    method: &str,
    params: Value,
) -> Value {
    input
        .send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}).to_string())
        .await
        .expect("session input accepts request");
    receive_json(output).await
}

#[tokio::test]
async fn ordinary_calls_and_refresh_do_not_observe_activity() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let client_id = "rpc-activity-parity";
    let token = services
        .auth_token_service
        .issue_session(1, client_id, 0)
        .expect("issue session");
    let (input, mut output, task) = open_authenticated(services.clone(), token).await;

    let before_call = services.client_tracking.last_seen.latest(1, None);
    let response = call(&input, &mut output, "me", "users.getMe", json!({})).await;
    assert_eq!(response["result"]["uid"], 1);
    assert_eq!(
        services.client_tracking.last_seen.latest(1, None),
        before_call
    );

    let before_refresh = before_call;
    let response = call(&input, &mut output, "refresh", "auth.refresh", json!({})).await;
    assert!(response["result"]["token"].is_string());
    assert_eq!(
        services.client_tracking.last_seen.latest(1, None),
        before_refresh
    );

    services
        .client_tracking
        .flush_pending_activity()
        .expect("flush buffered client activity");

    use crate::db::schema::clients::dsl;
    let recorded = dsl::clients
        .find(client_id)
        .select((dsl::last_active_uid, dsl::last_app_version))
        .first::<(i32, Option<String>)>(&mut services.db.get().expect("test DB connection"))
        .expect("client activity row");
    assert_eq!(recorded, (1, Some("rpc-session-test".into())));
    assert_eq!(
        services.ws_registry.online_connections(1)[0].app_state,
        crate::infra::realtime::registry::AppPresenceState::Inactive,
        "ordinary activity must not force active presence"
    );

    close_session(input, output, task).await;
}

#[tokio::test]
async fn ordinary_operation_does_not_rebind_client() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, "rpc-activity-failure", 0)
        .expect("issue session");
    let (input, mut output, task) = open_authenticated(services.clone(), token).await;
    let before = crate::db::schema::groups::table
        .count()
        .get_result::<i64>(&mut services.db.get().expect("test DB connection"))
        .expect("count groups");
    services
        .client_tracking
        .record_client_activity(2, "rpc-activity-failure", None)
        .expect("another identity rebinds client bookkeeping");
    services
        .db
        .get()
        .expect("test DB connection")
        .batch_execute(
            "ALTER TABLE pg_temp.clients ADD CONSTRAINT rpc_activity_failure \
         CHECK (client_id <> 'rpc-activity-failure' OR last_active_uid <> 1)",
        )
        .expect("reject only this fixture client's next rebind");

    let response = call(
        &input,
        &mut output,
        "create",
        "groups.create",
        json!({"name":"must not commit"}),
    )
    .await;
    assert!(response.get("result").is_some(), "{response}");
    let after = crate::db::schema::groups::table
        .count()
        .get_result::<i64>(&mut services.db.get().expect("test DB connection"))
        .expect("count groups");
    assert_eq!(
        after,
        before + 1,
        "ordinary operations do not attempt a client rebind"
    );

    close_session(input, output, task).await;
}

#[tokio::test]
async fn buffered_analytics_failure_does_not_reject_business_operation() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let client_id = "rpc-buffered-analytics-failure";
    let token = services
        .auth_token_service
        .issue_session(1, client_id, 0)
        .expect("issue session");
    let (input, mut output, task) = open_authenticated(services.clone(), token).await;
    services
        .client_tracking
        .flush_pending_activity()
        .expect("flush initial activity");
    services
        .db
        .get()
        .expect("test DB connection")
        .batch_execute(
            "ALTER TABLE pg_temp.clients ADD CONSTRAINT rpc_analytics_failure \
             CHECK (client_id <> 'rpc-buffered-analytics-failure' OR last_app_version <> 'rejected')",
        )
        .expect("reject only the buffered version update");
    services
        .client_tracking
        .record_client_activity(1, client_id, Some("rejected"))
        .expect("warmed activity is buffered without writing");

    let before = crate::db::schema::groups::table
        .count()
        .get_result::<i64>(&mut services.db.get().expect("test DB connection"))
        .expect("count groups");
    let response = call(
        &input,
        &mut output,
        "create",
        "groups.create",
        json!({"name":"commits despite analytics failure"}),
    )
    .await;
    assert!(response.get("result").is_some(), "{response}");
    let after = crate::db::schema::groups::table
        .count()
        .get_result::<i64>(&mut services.db.get().expect("test DB connection"))
        .expect("count groups");
    assert_eq!(after, before + 1);
    assert!(
        services.client_tracking.flush_pending_activity().is_err(),
        "the deferred analytics write must encounter the constraint"
    );

    close_session(input, output, task).await;
}

#[tokio::test]
async fn active_controls_buffer_observation_while_inactive_controls_do_not() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let token = services
        .auth_token_service
        .issue_session(1, "rpc-control-activity", 0)
        .expect("issue session");
    let (input, mut output, task) = open_authenticated(services.clone(), token).await;
    assert_eq!(services.client_tracking.last_seen.latest(1, None), None);

    let active = call(
        &input,
        &mut output,
        "active",
        "session.ping",
        json!({"state":"active"}),
    )
    .await;
    assert_eq!(active["result"], Value::Null);
    assert_eq!(services.client_tracking.last_seen.latest(1, None), None);

    let inactive = call(
        &input,
        &mut output,
        "inactive",
        "session.setAppState",
        json!({"state":"inactive"}),
    )
    .await;
    assert_eq!(inactive["result"], Value::Null);
    assert!(
        services.client_tracking.last_seen.latest(1, None).is_some(),
        "ending an active period records last seen"
    );
    assert_eq!(
        services.ws_registry.online_connections(1)[0].app_state,
        crate::infra::realtime::registry::AppPresenceState::Inactive
    );

    close_session(input, output, task).await;
}
