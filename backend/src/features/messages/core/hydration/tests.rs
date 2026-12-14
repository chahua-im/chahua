#[test]
fn reaction_details_bound_samples_preserve_counts_and_own_flags() {
    use diesel::{connection::SimpleConnection, Connection};

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = diesel::PgConnection::establish(&url).expect("connect to test database");
    conn.batch_execute(
        "CREATE TEMP TABLE message_reactions (
             message_id bigint NOT NULL, user_uid integer NOT NULL,
             emoji varchar(32) NOT NULL, created_at timestamptz NOT NULL,
             chat_id bigint NOT NULL, thread_id bigint,
             PRIMARY KEY (message_id, user_uid, emoji)
         );
         INSERT INTO message_reactions (message_id, user_uid, emoji, chat_id, created_at)
         SELECT 1, n, 'alpha', 10,
                '2026-01-01 00:00:00+00'::timestamptz + ((n - 1) / 2) * interval '1 second'
         FROM generate_series(100, 1, -1) n;
         INSERT INTO message_reactions (message_id, user_uid, emoji, chat_id, thread_id, created_at) VALUES
             (1, 99, 'beta', 10, NULL, '2026-01-01 00:00:03+00'),
             (1, 7, 'beta', 10, NULL, '2026-01-01 00:00:01+00'),
             (1, 3, 'beta', 10, NULL, '2026-01-01 00:00:01+00'),
             (2, 50, 'alpha', 10, 1, '2026-01-01 00:00:00+00'),
             (3, 99, 'ignored', 20, NULL, '2026-01-01 00:00:00+00');",
    )
    .unwrap();

    let details = super::load_reaction_details(&mut conn, &[1, 2], 99);
    assert_eq!(details.len(), 3);
    assert_eq!(
        (
            details[0].message_id,
            details[0].emoji.as_str(),
            details[0].count
        ),
        (1, "alpha", 100)
    );
    assert!(details[0].reacted_by_me);
    assert_eq!(details[0].reactor_uids, [1, 2, 3, 4, 5]);
    assert_eq!(
        (
            details[1].message_id,
            details[1].emoji.as_str(),
            details[1].count
        ),
        (1, "beta", 3)
    );
    assert!(details[1].reacted_by_me);
    assert_eq!(details[1].reactor_uids, [3, 7, 99]);
    assert_eq!(
        (
            details[2].message_id,
            details[2].emoji.as_str(),
            details[2].count
        ),
        (2, "alpha", 1)
    );
    assert!(!details[2].reacted_by_me);
    assert_eq!(details[2].reactor_uids, [50]);
    assert!(super::load_reaction_details(&mut conn, &[], 99).is_empty());
}
