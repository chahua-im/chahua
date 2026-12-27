use super::*;
use diesel::connection::SimpleConnection;
use serde_json::json;

#[test]
fn avatar_assignment_and_retirement_are_scoped_to_the_owning_group() {
    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.test_transaction::<_, AppError, _>(|conn| {
        const CHAT: i64 = 987691001;
        conn.batch_execute(
            "INSERT INTO media(id,storage_key,content_type,size,purpose,reference,created_at)
             VALUES (987691011,'a','image/png',1,'avatar','987691001',now()),
                    (987691012,'b','image/png',1,'avatar','987691002',now()),
                    (987691013,'c','image/png',1,'sticker','987691001',now());
             INSERT INTO groups(id,name,avatar_image_id) VALUES
                (987691001,'a',NULL),(987691002,'b',987691012);",
        )?;
        let update = |conn: &mut PgConnection, body| {
            update_group(conn, CHAT, serde_json::from_value(body).unwrap())
        };
        for id in ["987691012", "987691013"] {
            assert!(matches!(
                update(conn, json!({"avatarImageId":id,"name":"changed"})),
                Err(AppError::BadRequest("Invalid avatar image"))
            ));
        }
        let chat = load_chat(conn, CHAT)?;
        assert_eq!(chat.avatar_image_id, None);
        assert_eq!(chat.name, "a");
        // A historical shared reference must never give this chat deletion rights.
        diesel::update(groups::table.find(CHAT))
            .set(groups::avatar_image_id.eq(987691012_i64))
            .execute(conn)?;
        let own = json!({"avatarImageId":"987691011"});
        update(conn, own.clone())?;
        assert!(load_group_avatar(conn, 987691012)?.is_some());
        update(conn, own.clone())?;
        update(conn, json!({"name":"renamed"}))?;
        assert_eq!(load_chat(conn, CHAT)?.avatar_image_id, Some(987691011));
        assert!(load_group_avatar(conn, 987691011)?.is_some());
        update(conn, json!({"avatarImageId":null}))?;
        assert!(load_group_avatar(conn, 987691011)?.is_none());
        assert!(matches!(update(conn, own), Err(AppError::BadRequest(_))));
        Ok(())
    });
}
