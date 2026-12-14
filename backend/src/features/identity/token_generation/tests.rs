use super::*;
use crate::features::identity::auth_token::{TokenVersion, VerifiedSession};
use crate::features::identity::authentication::{
    check_session_generation_cause, SessionGenerationFailure,
};

#[test]
fn stale_refresh_cannot_reauthorize_a_revoked_session() {
    let service = TokenGenerationService::default();
    let pool = DbPool::builder()
        .max_size(1)
        .min_idle(Some(0))
        .build_unchecked(diesel::r2d2::ConnectionManager::<PgConnection>::new(
            "unused_generation_cache_test",
        ));
    service.store(17, 2);
    // A read started before revocation finishes after the newer generation.
    service.store(17, 1);
    let mut session = VerifiedSession {
        uid: 17,
        client_id: "generation-race".into(),
        generation: 1,
        version: TokenVersion::V2,
    };
    assert!(matches!(
        check_session_generation_cause(&session, &service, &pool),
        Err(SessionGenerationFailure::Revoked)
    ));
    session.generation = 2;
    assert!(check_session_generation_cause(&session, &service, &pool).is_ok());
}

#[test]
fn stale_database_read_returns_the_newer_cached_generation() {
    use diesel::connection::SimpleConnection;
    use std::sync::atomic::{AtomicI32, Ordering};

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    static NEXT_UID: AtomicI32 = AtomicI32::new(-938_512);
    let uid = NEXT_UID.fetch_sub(1, Ordering::Relaxed);
    let mut writer = PgConnection::establish(&url).unwrap();
    let mut reader = PgConnection::establish(&url).unwrap();
    let service = TokenGenerationService::default();
    let initial = service.bump(&mut writer, uid).unwrap();
    reader
        .batch_execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .unwrap();
    let snapshot = service.stored(&mut reader, uid).unwrap();
    let revoked = service.bump(&mut writer, uid).unwrap();
    let stale_result = service.stored(&mut reader, uid).unwrap();
    reader.batch_execute("ROLLBACK").unwrap();
    diesel::delete(user_extra::table.find(uid))
        .execute(&mut writer)
        .unwrap();

    assert_eq!(snapshot, initial);
    assert_eq!(revoked, initial + 1);
    assert_eq!(stale_result, revoked);
}
