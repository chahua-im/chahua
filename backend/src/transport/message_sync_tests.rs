use crate::features::messages::dto::message_sync::*;
use crate::{services::events::ServerWsMessage, transport::rpc::events::encode_event};
use serde_json::{json, Value};

#[test]
fn message_sync_wire_preserves_snowflakes_and_opaque_cursors() {
    let id = i64::MAX;
    let id_string = id.to_string();
    let event = ServerWsMessage::MessageSyncBatch(MessageSyncBatch {
        chat_id: id,
        from: "cursor_a".into(),
        to: "cursor_b".into(),
        changes: vec![
            MessageSyncChange::Delete {
                message_id: id - 1,
                thread_root_id: Some(id - 2),
            },
            MessageSyncChange::Delete {
                message_id: id - 3,
                thread_root_id: None,
            },
        ],
    });
    let payload = json!({
        "chatId": id_string, "from": "cursor_a", "to": "cursor_b",
        "changes": [
            {"kind": "delete", "messageId": (id-1).to_string(), "threadRootId": (id-2).to_string()},
            {"kind": "delete", "messageId": (id-3).to_string(), "threadRootId": null},
        ],
    });
    assert_eq!(
        serde_json::to_value(&event).unwrap(),
        json!({"type": "messageSyncBatch", "payload": payload})
    );
    assert_eq!(
        serde_json::from_str::<Value>(&encode_event(&event).unwrap()).unwrap(),
        json!({"jsonrpc": "2.0", "method": "events.messageSyncBatch", "params": payload}),
    );
    let event = ServerWsMessage::MessageSyncPageResult(MessageSyncPageResult {
        request_id: 4_294_967_296,
        chat_id: id,
        at: None,
        page: None,
    });
    assert_eq!(
        serde_json::to_value(event).unwrap()["payload"],
        json!({"requestId": 4_294_967_296_u64, "chatId": id_string, "at": null, "page": null}),
    );
    let params = serde_json::from_value::<MessageSyncPageParams>(json!({
        "requestId": 4_294_967_296_u64, "chatId": id_string, "around": (id-1).to_string(),
    }))
    .unwrap();
    assert_eq!(params.request_id, 4_294_967_296);
    assert_eq!(params.chat_id, id);
    assert_eq!(params.around, Some(id - 1));
    assert!(serde_json::from_value::<MessageSyncPageParams>(
        json!({"requestId": 17, "chatId": id})
    )
    .is_err());
}

#[test]
fn message_sync_schema_marks_ids_but_not_checkpoints_or_request_ids() {
    let openapi = crate::transport::http::openapi::document();
    let openrpc = crate::transport::rpc::schema::openrpc_document(&openapi);
    for document in [serde_json::to_value(openapi).unwrap(), openrpc] {
        let schemas = &document["components"]["schemas"];
        for (model, field) in [
            ("ActiveThread", "threadRootId"),
            ("ThreadDiscoverySnapshot", "chatId"),
            ("MessageSyncResumeParams", "threadDiscoveryChatId"),
            ("ThreadDiscoveryParams", "chatId"),
        ] {
            // RPC-only params are absent from the HTTP schema.
            if !schemas[model].is_null() {
                assert_eq!(
                    schemas[model]["properties"][field]["x-snowflake-id"], true,
                    "{model}.{field}"
                );
            }
        }
        let batch = &schemas["MessageSyncBatch"]["properties"];
        assert_eq!(batch["chatId"]["x-snowflake-id"], true);
        assert!(batch["from"]["x-snowflake-id"].is_null());
        assert!(batch["to"]["x-snowflake-id"].is_null());
        let variants = schemas["MessageSyncChange"]["oneOf"].as_array().unwrap();
        assert_eq!(
            variants[0]["properties"]["message"]["$ref"],
            "#/components/schemas/MessageResponse"
        );
        let delete = &variants[1]["properties"];
        assert_eq!(delete["messageId"]["x-snowflake-id"], true);
        assert_eq!(delete["threadRootId"]["x-snowflake-id"], true);
        let page = &schemas["MessageSyncPageResult"]["properties"];
        assert_eq!(page["chatId"]["x-snowflake-id"], true);
        assert_eq!(page["requestId"]["type"], "integer");
        assert!(page["requestId"]["x-snowflake-id"].is_null());
        assert!(page["at"]["x-snowflake-id"].is_null());
    }
}
