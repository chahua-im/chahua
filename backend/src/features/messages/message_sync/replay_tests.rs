use std::sync::Arc;

use diesel::{connection::SimpleConnection, prelude::*, r2d2::ConnectionManager};
use uuid::Uuid;

use super::{replay::ResumeCheck, Advance, ReplayService};
use crate::{
    config::{AppConfig, ConfigFile},
    features::{
        identity::avatars::AvatarService,
        media::attachments::dto::AttachmentState,
        messages::{
            dto::{
                message_sync::{
                    MessageSyncChange as Change, MessageSyncResetReason as ResetReason,
                },
                ListMessagesQuery,
            },
            operations::load_history,
        },
    },
    metrics::Metrics,
    state::DbPool,
};

const CHAT: i64 = 9_876_750_000;
const AUTHOR: i32 = 4_000_305;
const VIEWER: i32 = 4_000_306;

async fn service() -> Option<ReplayService> {
    let url = std::env::var("WETTY_TEST_DATABASE_URL").ok()?;
    let config = AppConfig::from_env(ConfigFile::from_env());
    let media = crate::build_media_store(&config).await;
    let avatars = Arc::new(AvatarService::new(None, Metrics::new().avatars.clone()));
    let pool = DbPool::builder()
        .max_size(1)
        .build(ConnectionManager::new(url))
        .unwrap();
    Some(ReplayService::new(
        pool,
        media,
        avatars,
        &config.auth.jwt_signing_key,
    ))
}

fn expect_reset(result: Advance, expected: ResetReason) -> String {
    match result {
        Advance::Reset { cursor, reason, .. } => {
            assert_eq!(reason, expected);
            cursor
        }
        other => panic!("expected {expected:?}, got {other:?}"),
    }
}

fn setup(conn: &mut PgConnection) -> QueryResult<()> {
    conn.batch_execute("INSERT INTO groups (id, name, membership_message_visibility)
        VALUES (9876750000, 'sync replay', 'nobody');
        INSERT INTO group_membership (chat_id, uid) VALUES (9876750000, 4000305), (9876750000, 4000306);")
}

// Replay uses a rollback-only fixture; flush at the boundaries where a
// production writer would commit.
fn flush(conn: &mut PgConnection) -> QueryResult<()> {
    conn.batch_execute(
        "SET CONSTRAINTS message_sync_flush, list_sync_flush IMMEDIATE;
                        SET CONSTRAINTS message_sync_flush, list_sync_flush DEFERRED;",
    )
}

#[tokio::test]
async fn replay_coalesces_changes_and_projects_each_viewer_like_history() {
    let Some(service) = service().await else {
        return;
    };
    assert!(matches!(
        service
            .advance(AUTHOR, -9876750000, Some("bad".into()))
            .await
            .unwrap(),
        Advance::Revoked
    ));
    let mut conn = service.pool.get().unwrap();
    conn.test_transaction::<_, crate::errors::AppError, _>(|conn| {
        setup(conn)?;
        conn.batch_execute("INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, message, has_reactions)
            VALUES (9876750002, 'text', 'sync-replay-edit', 4000305, 9876750000, now(), 'before', true);
            INSERT INTO message_reactions (message_id, user_uid, emoji, message_author_uid, chat_id)
            VALUES (9876750002, 4000305, '👍', 4000305, 9876750000);")?;
        flush(conn)?;
        let author_at = expect_reset(service.advance_in_snapshot(conn, AUTHOR, CHAT, None)?, ResetReason::NoBaseline);
        let viewer_at = expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, None)?, ResetReason::NoBaseline);
        conn.batch_execute("INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, message)
            VALUES (9876750001, 'text', 'sync-replay-deleted', 4000305, 9876750000, now(), 'gone');
            UPDATE messages SET deleted_at = now() WHERE id = 9876750001;
            UPDATE messages SET message = 'middle' WHERE id = 9876750002;
            UPDATE messages SET message = 'final' WHERE id = 9876750002;")?;
        flush(conn)?;
        for (uid, from, reacted) in [(AUTHOR, author_at, true), (VIEWER, viewer_at, false)] {
            let Advance::Batch { changes, .. } = service.advance_in_snapshot(conn, uid, CHAT, Some(&from))? else {
                panic!("expected replay batch");
            };
            assert_eq!(changes.len(), 2);
            assert!(changes.iter().any(|change| matches!(change, Change::Delete { message_id, thread_root_id: None } if *message_id == CHAT + 1)));
            let Some(Change::Upsert { appeared, message }) = changes.iter().find(|change| matches!(change, Change::Upsert { .. })) else {
                panic!("expected final edit");
            };
            assert!(!appeared);
            assert_eq!(message.message.as_deref(), Some("final"));
            let page = futures::executor::block_on(load_history(uid, CHAT, ListMessagesQuery {
                before: None, around: None, after: None, max: None, thread_id: None,
            }, conn, &service.media, &service.avatars))?;
            assert_eq!(page.messages.len(), 1);
            assert_eq!(message.reactions[0].reacted_by_me.unwrap_or(false), reacted);
            assert_eq!(serde_json::to_value(message).unwrap(), serde_json::to_value(&page.messages[0]).unwrap());
        }
        let at = expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, None)?, ResetReason::NoBaseline);
        conn.batch_execute("INSERT INTO messages (id, message_type, system_kind, client_generated_id, sender_uid, chat_id, created_at)
            VALUES (9876750003, 'system', 'member_joined', 'sync-replay-hidden', 4000305, 9876750000, now());")?;
        flush(conn)?;
        let Advance::Batch { to, changes } = service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&at))? else { panic!("expected checkpoint advance for hidden message"); };
        assert!(changes.is_empty());
        assert!(matches!(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&to))?, Advance::Unchanged));

        conn.batch_execute("INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, message)
            VALUES (9876750004, 'text', 'sync-replay-shell', 4000305, 9876750000, now(), 'redact this');
            INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at, reply_root_id)
            VALUES (9876750005, 'text', 'sync-replay-shell-reply', 4000305, 9876750000, now(), 9876750004);
            UPDATE messages SET deleted_at = now(), has_thread = true WHERE id = 9876750004;")?;
        flush(conn)?;
        let Advance::Batch { changes, .. } = service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&to))? else {
            panic!("expected the new thread shell and reply");
        };
        assert!(changes.iter().any(|change| matches!(change,
            Change::Upsert { appeared: true, message } if message.id == CHAT + 4
                && message.is_deleted && message.message.is_none() && message.attachments.is_empty())));
        Ok(())
    });
}

#[tokio::test]
async fn replay_distinguishes_cursor_fences_and_retention_boundaries() {
    let Some(service) = service().await else {
        return;
    };
    let mut conn = service.pool.get().unwrap();
    conn.test_transaction::<_, crate::errors::AppError, _>(|conn| {
        setup(conn)?;
        let cursor = expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, None)?, ResetReason::NoBaseline);
        let positions = ReplayService::resume_positions(conn, VIEWER, &[CHAT, CHAT + 1])?;
        assert!(matches!(service.resume_check(positions.get(&CHAT), Some(&cursor)), ResumeCheck::Complete(Advance::Unchanged)));
        assert!(matches!(service.resume_check(positions.get(&(CHAT + 1)), Some(&cursor)), ResumeCheck::Complete(Advance::Revoked)));
        let mut tampered = cursor.clone().into_bytes();
        let last = tampered.last_mut().unwrap();
        *last = if *last == b'A' { b'B' } else { b'A' };
        let tampered = String::from_utf8(tampered).unwrap();
        assert_eq!(expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&tampered))?, ResetReason::InvalidCursor), cursor);
        let mut position: super::cursor::Position = service.key.decode(&cursor).unwrap();
        position.h = 1;
        expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&service.key.encode(&position)))?, ResetReason::InvalidCursor);
        position.e = Uuid::new_v4();
        position.c = CHAT + 1;
        expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&service.key.encode(&position)))?, ResetReason::EpochChanged);
        let other_key = crate::services::sync_cursor::CursorKey::new(b"rotated jwt signing key", b"chahua.message-sync.cursor.v1");
        assert!(other_key.decode::<super::cursor::Position>(&cursor).is_none());

        conn.batch_execute("DELETE FROM group_membership WHERE chat_id = 9876750000 AND uid = 4000306;")?;
        assert!(matches!(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&tampered))?, Advance::Revoked));
        conn.batch_execute("INSERT INTO group_membership (chat_id, uid, joined_at) VALUES (9876750000, 4000306, now() + interval '1 second');")?;
        let rejoined = expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&cursor))?, ResetReason::VisibilityChanged);
        let positions = ReplayService::resume_positions(conn, VIEWER, &[CHAT, CHAT + 1])?;
        assert!(matches!(service.resume_check(positions.get(&CHAT), Some(&cursor)),
            ResumeCheck::Complete(Advance::Reset { reason: ResetReason::VisibilityChanged, cursor: new, .. }) if new == rejoined));
        conn.batch_execute("INSERT INTO messages (id, message_type, client_generated_id, sender_uid, chat_id, created_at)
            SELECT 9876750000 + id, 'text', 'sync-replay-limit-' || id, 4000305, 9876750000, now() FROM generate_series(1, 1025) id;")?;
        flush(conn)?;
        let at_first = expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&rejoined))?, ResetReason::TooLarge);
        conn.batch_execute("UPDATE message_sync_change SET recorded_at = now() - interval '4 days' WHERE chat_id = 9876750000;")?;
        super::prune::prune_chat(conn, CHAT, chrono::Utc::now() - chrono::TimeDelta::days(3))?;
        assert!(matches!(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&at_first))?, Advance::Unchanged));
        expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&rejoined))?, ResetReason::Expired);
        let positions = ReplayService::resume_positions(conn, VIEWER, &[CHAT, CHAT + 1])?;
        assert!(matches!(service.resume_check(positions.get(&CHAT), Some(&rejoined)),
            ResumeCheck::Complete(Advance::Reset { reason: ResetReason::Expired, .. })));
        conn.batch_execute("UPDATE message_sync_head SET head = head + 1025 WHERE chat_id = 9876750000;")?;
        expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&at_first))?, ResetReason::TooLarge);
        Ok(())
    });
}

#[tokio::test]
async fn edits_retain_linked_tombstones_but_never_reattach_deleted_uploads() {
    use crate::{
        features::{
            media::link_previews::LinkPreviewService,
            messages::{dto::UpdateMessageBody, operations::MessageEditor},
        },
        services::ws_registry::ConnectionRegistry,
    };
    let Some(service) = service().await else {
        return;
    };
    let config = AppConfig::from_env(ConfigFile::from_env());
    let registry = Arc::new(ConnectionRegistry::new(Metrics::new().ws.clone()));
    let publisher = crate::features::messages::previews::PreviewPublisher::new(
        service.pool.clone(),
        service.media.clone(),
        service.avatars.clone(),
        registry.clone(),
    );
    let previews =
        LinkPreviewService::start(service.media.clone(), publisher, config.link_previews);
    let mut conn = service.pool.get().unwrap();
    conn.test_transaction::<_, crate::errors::AppError, _>(|conn| {
        setup(conn)?;
        conn.batch_execute(
            "INSERT INTO messages(id, message_type, client_generated_id, sender_uid,
                chat_id, created_at, has_attachments, message)
             VALUES (9876750001, 'text', 'edit-unavailable', 4000305, 9876750000, now(), true, 'before');
             INSERT INTO attachments(id, uploader_uid, kind, external_reference,
                deleted_at, size, file_name, created_at) VALUES
             (9876750011, 4000305, 'image/png', 'gone', now(), 12, 'gone.png', now()),
             (9876750012, 4000305, 'image/png', 'new', NULL, 12, 'new.png', now()),
             (9876750013, 4000305, 'image/png', 'deleted-upload', now(), 12, 'deleted.png', now());
             INSERT INTO message_attachments(message_id, attachment_id, position)
             VALUES (9876750001, 9876750011, 0);",
        )?;
        let actor = crate::features::authorization::Actor::for_test(AUTHOR);
        let member = crate::features::authorization::ChatMember::authorize(conn, &actor, CHAT)?;
        let edit = |conn: &mut diesel::PgConnection, ids: Vec<String>, spoilered_attachment_ids| {
            futures::executor::block_on(MessageEditor {
                    restricted_user_group_ids: &[], media: &service.media, avatars: &service.avatars,
                    ws_registry: &registry, message_search: &None, link_previews: &previews,
                }.edit(
                &member, CHAT + 1,
                UpdateMessageBody { message: "edited caption".into(), spoilered_attachment_ids, attachment_ids: ids, metadata: None },
                conn,
            ))
        };
        let ids = vec![(CHAT + 11).to_string(), (CHAT + 12).to_string()];
        let response = edit(conn, ids.clone(), Some(vec![ids[1].clone()]))?;
        assert!(!response.attachments[0].spoilered);
        assert!(response.attachments[1].spoilered);
        assert!(edit(conn, ids.clone(), None)?.attachments[1].spoilered);
        let response = edit(conn, ids, Some(vec![]))?;
        assert!(!response.attachments[1].spoilered);
        assert_eq!(response.attachments.len(), 2);
        assert_eq!(response.attachments[0].state, AttachmentState::Unavailable);
        assert_eq!(response.attachments[1].state, AttachmentState::Available);
        assert!(response.is_edited);
        assert!(edit(conn, vec![(CHAT + 13).to_string()], None).is_err());
        let response = edit(conn, vec![(CHAT + 12).to_string()], None)?;
        assert_eq!(response.attachments.len(), 1);
        assert!(edit(conn, vec![(CHAT + 11).to_string(), (CHAT + 12).to_string()], None).is_err());
        use crate::schema::{attachments, message_attachments};
        let removed = attachments::table.find(CHAT + 11)
            .select(attachments::deleted_at)
            .first::<Option<chrono::DateTime<chrono::Utc>>>(conn)?;
        assert!(removed.is_some());
        assert_eq!(
            message_attachments::table
                .filter(message_attachments::message_id.eq(CHAT + 1))
                .filter(message_attachments::attachment_id.eq(CHAT + 11))
                .count()
                .get_result::<i64>(conn)?,
            0
        );
        Ok(())
    });
}

#[tokio::test]
async fn renewed_friendship_keeps_dm_replay_and_resume_continuous() {
    let Some(service) = service().await else {
        return;
    };
    let mut conn = service.pool.get().unwrap();
    conn.test_transaction::<_, crate::errors::AppError, _>(|conn| {
        conn.batch_execute("INSERT INTO groups (id, name, kind, dm_uid1, dm_uid2)
            VALUES (9876750090,'renewed','dm',4000305,4000306);
            INSERT INTO group_membership (chat_id, uid) VALUES (9876750090,4000305),(9876750090,4000306);")?;
        let dm = 9876750090;
        flush(conn)?;
        let cursor = expect_reset(service.advance_in_snapshot(conn, VIEWER, dm, None)?, ResetReason::NoBaseline);
        conn.batch_execute("UPDATE group_membership SET joined_at = now() + interval '1 day' WHERE chat_id = 9876750090;")?;
        flush(conn)?;
        conn.batch_execute("INSERT INTO user_extra(uid,first_seen_at,last_seen_at,show_membership_messages)
            VALUES (4000306,now(),now(),false) ON CONFLICT(uid) DO UPDATE SET show_membership_messages=false;")?;
        let positions = ReplayService::resume_positions(conn, VIEWER, &[dm])?;
        assert!(matches!(service.resume_check(positions.get(&dm), Some(&cursor)),
            ResumeCheck::Complete(Advance::Unchanged)));
        assert!(matches!(service.advance_in_snapshot(conn, VIEWER, dm, Some(&cursor))?, Advance::Unchanged));
        Ok(())
    });
}

#[tokio::test]
async fn only_effective_timeline_visibility_resets_replay() {
    let Some(service) = service().await else {
        return;
    };
    let mut conn = service.pool.get().unwrap();
    conn.test_transaction::<_, crate::errors::AppError, _>(|conn| {
        setup(conn)?;
        flush(conn)?;
        let cursor = expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, None)?, ResetReason::NoBaseline);
        conn.batch_execute("INSERT INTO user_extra(uid,first_seen_at,last_seen_at,show_membership_messages)
            VALUES (4000306,now(),now(),false) ON CONFLICT(uid) DO UPDATE SET show_membership_messages=false;
            UPDATE groups SET membership_message_visibility='admins' WHERE id=9876750000;
            UPDATE group_membership SET role='admin' WHERE chat_id=9876750000 AND uid=4000306;")?;
        flush(conn)?;
        assert!(matches!(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&cursor))?, Advance::Unchanged));
        conn.batch_execute("UPDATE user_extra SET show_membership_messages=true WHERE uid=4000306;")?;
        flush(conn)?;
        let positions = ReplayService::resume_positions(conn, VIEWER, &[CHAT])?;
        assert!(matches!(service.resume_check(positions.get(&CHAT), Some(&cursor)),
            ResumeCheck::Complete(Advance::Reset { reason: ResetReason::VisibilityChanged, messages_unchanged: true, .. })));
        let shown = expect_reset(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&cursor))?, ResetReason::VisibilityChanged);
        conn.batch_execute("UPDATE groups SET membership_message_visibility='members' WHERE id=9876750000;")?;
        assert!(matches!(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&shown))?, Advance::Unchanged));
        conn.batch_execute("UPDATE user_extra SET show_membership_messages=false WHERE uid=4000306;
            INSERT INTO messages(id, chat_id, sender_uid, client_generated_id, message_type, created_at)
            VALUES (9876750009,9876750000,4000305,'concurrent','text',now());")?;
        flush(conn)?;
        assert!(matches!(service.advance_in_snapshot(conn, VIEWER, CHAT, Some(&shown))?,
            Advance::Reset {reason: ResetReason::VisibilityChanged, messages_unchanged: false, ..}));
        Ok(())
    });
}
