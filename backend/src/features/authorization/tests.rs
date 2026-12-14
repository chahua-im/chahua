use super::{new_discuz_group_cache, AuthorizationService, Resource};

fn empty_service() -> AuthorizationService {
    AuthorizationService {
        cache: Default::default(),
        discuz_group_cache: new_discuz_group_cache(),
    }
}

#[test]
fn resource_helpers_map_global_scope() {
    assert_eq!(Resource::Global.resource_id(), None);
}

#[test]
fn prune_stale_entries_keeps_recent_entries() {
    let service = empty_service();
    service.insert_cached_permissions_for_test((42, Some(7), Resource::Global), &["chat.create"]);

    service.prune_stale_entries();

    assert_eq!(service.cache.len(), 1);
}

#[test]
fn discuz_group_cache_stores_some_and_none_values() {
    let service = empty_service();
    assert_eq!(service.discuz_group_cache.get(&1), None);

    service.discuz_group_cache.insert(1, Some(10));
    service.discuz_group_cache.insert(2, None);

    assert_eq!(service.discuz_group_cache.get(&1), Some(Some(10)));
    assert_eq!(service.discuz_group_cache.get(&2), Some(None));
}

#[test]
fn list_permissions_with_group_id_seeds_group_cache_and_reads_cached_permissions() {
    use diesel::Connection;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = diesel::PgConnection::establish(&url).unwrap();
    let service = empty_service();
    service.insert_cached_permissions_for_test(
        (42, Some(7), Resource::Global),
        &["invite.create", "chat.create"],
    );

    let permissions = service
        .list_permissions_with_group_id(&mut conn, 42, Some(7), Resource::Global)
        .unwrap();
    assert_eq!(permissions, vec!["chat.create", "invite.create"]);
    assert_eq!(service.discuz_group_cache.get(&42), Some(Some(7)));
}
