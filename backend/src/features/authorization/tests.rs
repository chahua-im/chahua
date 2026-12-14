use super::{new_discuz_group_cache, AuthorizationService, Resource};

#[test]
fn admin_access_is_scoped_to_one_actor_chat_and_operation() {
    use super::{Actor, ChatAdmin, ChatMember};
    use crate::errors::AppError;
    use diesel::{connection::SimpleConnection, Connection, PgConnection};

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.begin_test_transaction().unwrap();
    conn.batch_execute(
        "INSERT INTO groups(id, name) VALUES (78201, 'managed'), (78202, 'ordinary');
         INSERT INTO group_membership(chat_id, uid, role)
         VALUES (78201, 1, 'admin'), (78202, 1, 'member')",
    )
    .unwrap();
    let actor = Actor::for_test(1);
    let admin = ChatAdmin::authorize(&mut conn, &actor, 78201).unwrap();
    assert!(matches!(
        ChatAdmin::authorize(&mut conn, &actor, 78202),
        Err(AppError::Forbidden("Admin role required"))
    ));
    assert!(matches!(
        ChatAdmin::authorize(&mut conn, &Actor::for_test(2), 78201),
        Err(AppError::Forbidden("Not a member of this chat"))
    ));

    conn.batch_execute(
        "UPDATE group_membership SET role = 'member' WHERE chat_id = 78201 AND uid = 1",
    )
    .unwrap();
    assert_eq!(admin.member().chat_id(), 78201);
    assert_eq!(admin.member().uid(), 1);
    assert!(matches!(
        ChatAdmin::authorize(&mut conn, &actor, 78201),
        Err(AppError::Forbidden("Admin role required"))
    ));
    let member = ChatMember::authorize(&mut conn, &actor, 78201).unwrap();
    assert_eq!(member.chat_id(), 78201);
}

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
