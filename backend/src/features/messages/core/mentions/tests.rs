use chrono::Utc;

use crate::{errors::AppError, models::Message};

/// Edit-sync is kind-aware: dropping an @mention on the message's reply
/// target downgrades their row to kind='reply' instead of deleting it, an
/// unrelated dropped mention is still deleted, and adding an @mention over
/// an existing reply row upgrades it to kind='mention'. Requires a test
/// database (`WETTY_TEST_DATABASE_URL`); skipped otherwise.
#[test]
fn sync_edited_message_mentions_preserves_reply_rows() {
    use crate::models::MentionKind;
    use crate::schema::message_mentions;
    use crate::schema::messages as messages_schema;
    use diesel::prelude::*;
    use std::sync::atomic::{AtomicI64, Ordering};

    let url = match std::env::var("WETTY_TEST_DATABASE_URL") {
        Ok(u) => u,
        Err(_) => {
            eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
            return;
        }
    };
    let mut conn = diesel::PgConnection::establish(&url).expect("connect to test database");

    static SEQ: AtomicI64 = AtomicI64::new(9_876_576_000);
    let chat_id = SEQ.fetch_add(1, Ordering::SeqCst);
    let target_msg = SEQ.fetch_add(1, Ordering::SeqCst);
    let reply_msg = SEQ.fetch_add(1, Ordering::SeqCst);
    let editor: i32 = 4245;
    let target_author: i32 = 4246;
    let other_mentioned: i32 = 4247;

    let result = conn.transaction::<(), AppError, _>(|conn| {
        diesel::sql_query("INSERT INTO groups (id, name) VALUES ($1, 'edit-sync-test')")
            .bind::<diesel::sql_types::BigInt, _>(chat_id)
            .execute(conn)?;
        for uid in [editor, target_author, other_mentioned] {
            diesel::sql_query("INSERT INTO group_membership (chat_id, uid) VALUES ($1, $2)")
                .bind::<diesel::sql_types::BigInt, _>(chat_id)
                .bind::<diesel::sql_types::Integer, _>(uid)
                .execute(conn)?;
        }
        // The reply target's author is `target_author`.
        diesel::sql_query(
            "INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at) \
             VALUES ($1, 'text', $2, $3, $4, NOW())",
        )
        .bind::<diesel::sql_types::BigInt, _>(target_msg)
        .bind::<diesel::sql_types::Text, _>(format!("cg-{chat_id}-{target_msg}"))
        .bind::<diesel::sql_types::Integer, _>(target_author)
        .bind::<diesel::sql_types::BigInt, _>(chat_id)
        .execute(conn)?;
        diesel::sql_query(
            "INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, reply_to_id, message, created_at) \
             VALUES ($1, 'text', $2, $3, $4, $5, $6, NOW())",
        )
        .bind::<diesel::sql_types::BigInt, _>(reply_msg)
        .bind::<diesel::sql_types::Text, _>(format!("cg-{chat_id}-{reply_msg}"))
        .bind::<diesel::sql_types::Integer, _>(editor)
        .bind::<diesel::sql_types::BigInt, _>(chat_id)
        .bind::<diesel::sql_types::BigInt, _>(target_msg)
        .bind::<diesel::sql_types::Text, _>(
            format!("hello @[uid:{target_author}] @[uid:{other_mentioned}]"),
        )
        .execute(conn)?;
        for uid in [target_author, other_mentioned] {
            diesel::sql_query(
                "INSERT INTO message_mentions (message_id, mentioned_uid, chat_id, thread_root_id, created_at, kind) \
                 VALUES ($1, $2, $3, NULL, NOW(), 'mention')",
            )
            .bind::<diesel::sql_types::BigInt, _>(reply_msg)
            .bind::<diesel::sql_types::Integer, _>(uid)
            .bind::<diesel::sql_types::BigInt, _>(chat_id)
            .execute(conn)?;
        }

        let mut message: Message = messages_schema::table
            .filter(messages_schema::id.eq(reply_msg))
            .first(conn)?;

        // Edit 1: drop both @mentions. The reply target keeps a downgraded
        // row; the unrelated mention is deleted.
        super::sync_edited_message_mentions(
            conn,
            &message,
            "hello there",
            editor,
            Utc::now(),
            false,
        )?;
        let kinds: Vec<MentionKind> = message_mentions::table
            .filter(message_mentions::message_id.eq(reply_msg))
            .select(message_mentions::kind)
            .load(conn)?;
        assert_eq!(kinds, vec![MentionKind::Reply]);

        // Edit 2: re-add the reply target as an @mention. The reply row is
        // upgraded to kind='mention' (mention wins).
        message.message = Some("hello there".to_string());
        let added = super::sync_edited_message_mentions(
            conn,
            &message,
            "hello there @[uid:4246]",
            editor,
            Utc::now(),
            false,
        )?;
        assert_eq!(added, vec![target_author]);
        let kinds: Vec<MentionKind> = message_mentions::table
            .filter(message_mentions::message_id.eq(reply_msg))
            .select(message_mentions::kind)
            .load(conn)?;
        assert_eq!(kinds, vec![MentionKind::Mention]);

        Err(AppError::Internal("rollback"))
    });

    assert!(result.is_err(), "transaction should roll back");
}
