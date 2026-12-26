use super::db::load_attachment_messages;
use super::dto::{ChatAttachmentKindFilter, ListChatAttachmentsQuery};
use super::policy::{attachment_cursors, page_limit, select_page};
use super::AttachmentMessageRow;
use crate::errors::AppError;
use chrono::Utc;
use diesel::{connection::SimpleConnection, Connection, PgConnection};

fn row(message_id: i64) -> AttachmentMessageRow {
    AttachmentMessageRow {
        message_id,
        sender_uid: 1,
        message_created_at: chrono::DateTime::<Utc>::UNIX_EPOCH,
    }
}

#[test]
fn a_page_ends_on_a_whole_message_in_both_directions() {
    for (ids, ascending, expected, has_more) in [
        (vec![30, 20, 20, 10], false, vec![30, 20], true),
        (vec![30, 20, 20], false, vec![30, 20], false),
        (vec![10, 20, 20, 30], true, vec![20, 10], true),
        (vec![10, 10, 10], true, vec![10], false),
        (vec![], false, vec![], false),
    ] {
        let (page, more) = select_page(ids.into_iter().map(row).collect(), 2, ascending);
        assert_eq!(
            page.iter().map(|row| row.message_id).collect::<Vec<_>>(),
            expected
        );
        assert_eq!(more, has_more);
    }
}

#[test]
fn conflicting_page_directions_are_rejected() {
    let query = ListChatAttachmentsQuery {
        kind: ChatAttachmentKindFilter::All,
        include_sender: None,
        thread_id: None,
        limit: None,
        before: Some(30),
        after: Some(10),
    };
    assert!(matches!(page_limit(&query), Err(AppError::BadRequest(_))));
}

#[test]
fn attachment_pages_preserve_message_groups_and_exclude_cursor_boundaries() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.begin_test_transaction().unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE messages (
                id bigint PRIMARY KEY, chat_id bigint NOT NULL, sender_uid int NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
                reply_root_id bigint,
                is_published boolean NOT NULL DEFAULT true,
                has_attachments boolean NOT NULL DEFAULT true
             ) ON COMMIT DROP;
             CREATE TEMP TABLE attachments (
                id bigint PRIMARY KEY, kind text NOT NULL, deleted_at timestamptz
             ) ON COMMIT DROP;
             CREATE TEMP TABLE message_attachments (
                message_id bigint NOT NULL, attachment_id bigint NOT NULL, position smallint NOT NULL
             ) ON COMMIT DROP;
             INSERT INTO messages (id, chat_id, sender_uid, reply_root_id)
                VALUES (10, 1, 1, NULL), (20, 1, 1, 10), (30, 1, 1, 10), (40, 1, 1, 10),
                       (45, 1, 1, 10), (50, 1, 1, NULL), (55, 1, 1, 50), (60, 2, 1, NULL);
             INSERT INTO attachments (id, kind, deleted_at) VALUES
                (1, 'image/jpeg', NULL), (2, 'image/jpeg', NULL),
                (3, 'image/png', NULL), (4, 'image/jpeg', now()),
                (5, 'video/mp4', NULL), (6, 'image/jpeg', NULL),
                (7, 'image/jpeg', NULL), (8, 'application/pdf', NULL);
             INSERT INTO message_attachments (message_id, attachment_id, position) VALUES
                (10, 1, 0), (20, 2, 0), (20, 3, 1), (30, 4, 0),
                (40, 5, 0), (45, 8, 0), (50, 6, 0), (55, 5, 0), (55, 8, 1), (60, 7, 0);",
    )
    .unwrap();

    use ChatAttachmentKindFilter::{All, Image, Other, Video};
    for (thread_id, kind, before, after, expected_ids, expected_more) in [
        (None, Image, None, None, vec![50], true),
        (None, Image, Some(50), None, vec![20], true),
        (None, Image, Some(20), None, vec![10], false),
        (None, Image, None, Some(10), vec![20], true),
        (None, Image, None, Some(20), vec![50], false),
        (None, Image, None, Some(50), vec![], false),
        (Some(10), Image, None, None, vec![20], true),
        (Some(10), Image, Some(20), None, vec![10], false),
        (Some(10), Image, None, Some(10), vec![20], false),
        (Some(10), Image, None, Some(20), vec![], false),
        (Some(10), Video, None, None, vec![40], false),
        (Some(10), Other, None, None, vec![45], false),
        (Some(10), All, None, None, vec![45], true),
        (Some(50), Video, None, None, vec![55], false),
    ] {
        let params = ListChatAttachmentsQuery {
            kind,
            include_sender: None,
            thread_id,
            limit: Some(1),
            before,
            after,
        };
        let rows = load_attachment_messages(&mut conn, 1, &params, 1).unwrap();
        let (rows, has_more) = select_page(rows, 1, after.is_some());
        let ids: Vec<_> = rows.iter().map(|row| row.message_id).collect();
        assert_eq!(
            (ids, has_more),
            (expected_ids, expected_more),
            "thread={thread_id:?}, kind={kind:?}, before={before:?}, after={after:?}"
        );
    }
}

#[test]
fn cursors_for_initial_page_only_include_older_when_more_exists() {
    let rows = vec![row(30), row(20), row(10)];
    assert_eq!(
        attachment_cursors(&rows, true, None, None),
        (Some(10), None)
    );
    assert_eq!(attachment_cursors(&rows, false, None, None), (None, None));
}

#[test]
fn cursors_for_before_page_include_newer_cursor() {
    let rows = vec![row(20), row(10)];
    assert_eq!(
        attachment_cursors(&rows, false, Some(30), None),
        (None, Some(20))
    );
}

#[test]
fn cursors_for_after_page_include_older_cursor() {
    let rows = vec![row(30), row(20)];
    assert_eq!(
        attachment_cursors(&rows, false, None, Some(10)),
        (Some(20), None)
    );
    assert_eq!(
        attachment_cursors(&rows, true, None, Some(10)),
        (Some(20), Some(30))
    );
}
