use super::*;
use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use tower::ServiceExt;

#[tokio::test]
async fn difference_is_authenticated_static_route_and_old_router_returns_404() {
    let Some(services) = crate::transport::rpc::test_support::services().await else {
        return;
    };
    let state = AppState(services.0.clone());
    let app = Router::new()
        .nest("/chats", router().split_for_parts().0)
        .with_state(state.clone());
    let request = || {
        Request::builder()
            .uri("/chats/difference")
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        app.clone().oneshot(request()).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );

    let token = services
        .auth_token_service
        .issue_session(1, "list-sync-test", 0)
        .unwrap();
    let authenticated = || {
        Request::builder()
            .uri("/chats/difference")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap()
    };
    let response = app.clone().oneshot(authenticated()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["reset"], "noBaseline");

    // A nonempty tail exercises message hydration on the HTTP database worker.
    use diesel::connection::SimpleConnection;
    services.db.get().unwrap().batch_execute(
        "BEGIN;
         INSERT INTO groups(id,name) VALUES (9111111111111111101, 'entries');
         INSERT INTO group_membership(chat_id,uid) VALUES (9111111111111111101,1);
         INSERT INTO messages(id,chat_id,sender_uid,message_type,message,client_generated_id,created_at)
         VALUES (9111111111111111102,9111111111111111101,1,'text','tail','entries-http',now());
         UPDATE groups SET last_message_id=9111111111111111102 WHERE id=9111111111111111101;
         COMMIT;",
    ).unwrap();
    let request = Request::post("/chats/entries")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(
            r#"{"conversations":[{"chatId":"9111111111111111101"}]}"#,
        ))
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        value["chats"][0]["lastMessage"]["id"],
        "9111111111111111102"
    );
    assert_eq!(value["chats"][0]["lastMessage"]["message"], "tail");

    // Model the pre-feature route tree, including the dynamic chat subtree.
    #[expect(deprecated, reason = "Exercise the old single-chat route")]
    let old_chats = OpenApiRouter::new()
        .routes(utoipa_axum::routes!(get_chats))
        .routes(utoipa_axum::routes!(get_unread_count))
        .nest(
            "/{chat_id}",
            OpenApiRouter::new().routes(utoipa_axum::routes!(get_chat_unread_count)),
        );
    let old_app = Router::new()
        .nest("/chats", old_chats.split_for_parts().0)
        .with_state(state);
    assert_eq!(
        old_app.oneshot(authenticated()).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
}
