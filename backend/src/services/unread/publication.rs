use std::sync::Arc;

use diesel::{
    prelude::*,
    sql_query,
    sql_types::{BigInt, Integer},
};

use crate::{
    dto::conversations::{AdvanceReadResponse, ConversationRef, ReadChange},
    errors::AppError,
    schema::list_sync_account as account,
    services::{read_receipts, ws_registry::ConnectionRegistry},
};

#[derive(Clone, Debug, QueryableByName)]
struct Revision {
    #[diesel(sql_type = Integer)]
    account_uid: i32,
    #[diesel(sql_type = BigInt)]
    personal_revision: i64,
}

#[derive(Clone, Debug)]
pub(crate) struct ReadRevisions {
    pub personal_revision: i64,
    pub changed: bool,
    allocated: Vec<Revision>,
}

impl ReadRevisions {
    pub(crate) fn for_peer(&self, uid: i32) -> Option<i64> {
        self.allocated
            .iter()
            .find(|row| row.account_uid == uid)
            .map(|row| row.personal_revision)
    }
}

/// Drain the same transaction-local work as the deferred trigger. No more
/// source writes after this call: the returned positions identify this commit.
pub(crate) fn finalize(conn: &mut PgConnection, uid: i32) -> QueryResult<ReadRevisions> {
    let allocated = sql_query("SELECT account_uid, personal_revision FROM finalize_sync_pending()")
        .load::<Revision>(conn)?;
    let own = allocated.iter().find(|row| row.account_uid == uid);
    let personal_revision = match own {
        Some(row) => row.personal_revision,
        None => account::table
            .find(uid)
            .select(account::head)
            .first::<i64>(conn)
            .optional()?
            .unwrap_or_default(),
    };
    Ok(ReadRevisions {
        personal_revision,
        changed: own.is_some(),
        allocated,
    })
}

/// Publish only after commit. The receipt target can be different from the
/// resulting read cursor, e.g. when advancing past hidden membership messages.
pub(crate) fn publish_advance(
    conn: &mut PgConnection,
    registry: &Arc<ConnectionRegistry>,
    uid: i32,
    conversation: ConversationRef,
    progress: AdvanceReadResponse,
    receipt_message_id: Option<i64>,
    revisions: ReadRevisions,
) -> Result<(), AppError> {
    if revisions.changed {
        registry.publish_read_change(
            uid,
            ReadChange::Advanced {
                conversation,
                progress,
            },
        );
        registry.invalidate_unread(&[uid]);
    }
    if let Some(target) = receipt_message_id {
        read_receipts::publish_advanced_receipt(
            conn,
            registry,
            uid,
            conversation,
            target,
            &revisions,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        dto::{conversations::AdvanceReadRequest, ws::ServerWsMessage},
        services::{
            sync_test_support::SyncFixture,
            unread::advance::advance_read,
            ws_registry::{ConnectionCapabilities, WsMetrics},
        },
    };
    use diesel::connection::SimpleConnection;
    use tokio::sync::mpsc::Receiver;

    fn receipt(rx: &mut Receiver<Arc<ServerWsMessage>>) -> (Option<i64>, Option<i64>) {
        loop {
            match &*rx.try_recv().expect("missing peer receipt") {
                ServerWsMessage::ReadReceiptChanged(event) => {
                    return (event.peer_last_read_message_id, event.personal_revision);
                }
                ServerWsMessage::PresenceUpdate(_) => continue,
                other => panic!("unexpected peer event: {other:?}"),
            }
        }
    }

    #[test]
    fn delayed_receipt_does_not_restore_a_cursor_after_privacy_revocation() {
        use crate::services::sync_test_support::{backend_pid, wait_for_blocked_writer};

        let Some(fixture) = SyncFixture::new() else {
            return;
        };
        let mut conn = fixture.connect();
        conn.batch_execute(
            "INSERT INTO groups(id,name,kind,dm_uid1,dm_uid2) VALUES (10,'dm','dm',1,2);
             INSERT INTO group_membership(chat_id,uid) VALUES (10,1),(10,2);
             INSERT INTO friendships(uid1,uid2,initiated_by) VALUES (1,2,1);",
        )
        .unwrap();
        let revisions = conn
            .transaction::<_, diesel::result::Error, _>(|conn| {
                conn.batch_execute(
                    "UPDATE group_membership SET last_read_receipt_message_id=101 WHERE uid=1",
                )?;
                finalize(conn, 1)
            })
            .unwrap();
        assert!(revisions.for_peer(2).is_some());
        let registry =
            ConnectionRegistry::new(Arc::new(WsMetrics::new(&prometheus::Registry::new())));
        let (_, mut peer) = registry.register_with_capabilities(
            2,
            "peer".into(),
            ConnectionCapabilities {
                unread_sync: true,
                message_sync: false,
            },
        );

        // Pause a revocation after the privacy policy lock, before commit.
        conn.batch_execute(
            "BEGIN; UPDATE friendships SET uid1_shares_read_receipts=false;
             SELECT * FROM finalize_sync_pending();",
        )
        .unwrap();
        let mut publishing = fixture.connect();
        let pid = backend_pid(&mut publishing);
        let delivery = std::thread::spawn(move || {
            read_receipts::publish_advanced_receipt(
                &mut publishing,
                &registry,
                1,
                ConversationRef {
                    chat_id: 10,
                    thread_id: None,
                },
                101,
                &revisions,
            )
            .unwrap();
        });
        wait_for_blocked_writer(&mut conn, pid);
        conn.batch_execute("COMMIT").unwrap();
        delivery.join().unwrap();
        assert_eq!(receipt(&mut peer), (None, None));
    }

    #[test]
    fn only_negotiated_visible_peer_receives_its_own_receipt_revision() {
        let Some(fixture) = SyncFixture::new() else {
            return;
        };
        let mut conn = fixture.connect();
        conn.batch_execute(
            "INSERT INTO groups(id,name,kind,dm_uid1,dm_uid2) VALUES (10,'dm','dm',1,2);
             INSERT INTO group_membership(chat_id,uid) VALUES (10,1),(10,2);
             INSERT INTO friendships(uid1,uid2,initiated_by) VALUES (1,2,1);
             UPDATE group_membership SET archived=true WHERE uid=2;
             INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at)
             VALUES (101,'text','receipt-a',2,10,now()), (102,'text','receipt-b',2,10,now());",
        ).unwrap();
        conn.batch_execute(
            "UPDATE group_membership SET archived=false WHERE uid=2;
                            UPDATE list_sync_account SET head=9007199254740992 WHERE uid=1;",
        )
        .unwrap();
        let registry = Arc::new(ConnectionRegistry::new(Arc::new(WsMetrics::new(
            &prometheus::Registry::new(),
        ))));
        let (_, mut old) = registry.register(2, "legacy".into());
        let (_, mut new) = registry.register_with_capabilities(
            2,
            "modern".into(),
            ConnectionCapabilities {
                unread_sync: true,
                message_sync: false,
            },
        );
        let (_, mut reader) = registry.register_with_capabilities(
            1,
            "reader".into(),
            ConnectionCapabilities {
                unread_sync: true,
                message_sync: true,
            },
        );
        while reader.try_recv().is_ok() {}
        let request = |message_id| AdvanceReadRequest {
            chat_id: 10,
            thread_id: None,
            message_id,
        };
        let result = advance_read(1, request(101), &mut conn, &registry).unwrap();
        assert_eq!(result.personal_revision, 9_007_199_254_740_993);
        assert!(!result.caught_up);
        let event = reader.try_recv().unwrap();
        let rpc = crate::rpc::events::encode_event(&event).unwrap();
        let frame: serde_json::Value = serde_json::from_str(&rpc).unwrap();
        assert_eq!(
            frame["params"]["change"],
            serde_json::json!({
                "kind":"advanced", "chatId":"10", "threadId":null, "lastReadMessageId":"101",
                "caughtUp":false, "personalRevision":"9007199254740993"
            })
        );
        assert_eq!(receipt(&mut old), (None, None));
        assert_eq!(receipt(&mut new), (Some(101), Some(3)));

        conn.batch_execute("UPDATE friendships SET uid1_shares_read_receipts=false")
            .unwrap();
        let hidden = advance_read(1, request(102), &mut conn, &registry).unwrap();
        assert!(hidden.caught_up);
        assert_eq!(receipt(&mut old), (None, None));
        assert_eq!(receipt(&mut new), (None, None));
        assert_eq!(
            advance_read(1, request(101), &mut conn, &registry).unwrap(),
            hidden
        );
        assert!(new.try_recv().is_err());
        assert!(old.try_recv().is_err());
    }
}
