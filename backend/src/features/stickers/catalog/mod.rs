use chrono::Utc;
use diesel::prelude::*;

pub mod creation;

use crate::{
    errors::AppError,
    features::{identity::dto::users::StickerPackOrderItem, stickers::order as sticker_order},
    models::{
        Media, NewStickerPack, Sticker, StickerPack, StickerPackVisibility, UpdateStickerPack,
        UserStickerPackSubscription,
    },
    schema::{media, sticker_packs, stickers, user_sticker_pack_subscriptions},
};

pub fn require_pack_owner(
    conn: &mut PgConnection,
    pack_id: i64,
    uid: i32,
) -> Result<StickerPack, AppError> {
    let pack: StickerPack = sticker_packs::table
        .filter(sticker_packs::id.eq(pack_id))
        .select(StickerPack::as_select())
        .first(conn)
        .optional()?
        .ok_or(AppError::NotFound("Sticker pack not found"))?;

    check_owner(&pack, uid)?;

    Ok(pack)
}

impl StickerPack {
    // A subscription retains the tab even when its contents are private.
    pub(super) fn can_read_stickers(&self, uid: i32) -> bool {
        self.owner_uid == uid || self.visibility == StickerPackVisibility::Public
    }
}

pub fn visible_pack(
    conn: &mut PgConnection,
    uid: i32,
    pack_id: i64,
) -> Result<StickerPack, AppError> {
    let pack = sticker_packs::table
        .find(pack_id)
        .select(StickerPack::as_select())
        .first(conn)
        .optional()?
        .ok_or(AppError::NotFound("Sticker pack not found"))?;
    if pack.deleted_at.is_none()
        && (pack.visibility == StickerPackVisibility::Public || pack.owner_uid == uid)
        || diesel::select(diesel::dsl::exists(
            user_sticker_pack_subscriptions::table.find((uid, pack_id)),
        ))
        .get_result::<bool>(conn)?
    {
        return Ok(pack);
    }
    Err(AppError::NotFound("Sticker pack not found"))
}

pub fn subscribed_packs(conn: &mut PgConnection, uid: i32) -> Result<Vec<StickerPack>, AppError> {
    Ok(user_sticker_pack_subscriptions::table
        .inner_join(sticker_packs::table)
        .filter(user_sticker_pack_subscriptions::uid.eq(uid))
        .order((
            user_sticker_pack_subscriptions::subscribed_at.desc(),
            sticker_packs::id.desc(),
        ))
        .select(StickerPack::as_select())
        .load(conn)?)
}

pub fn packs_for_sticker(
    conn: &mut PgConnection,
    uid: i32,
    sticker_id: i64,
) -> Result<Vec<StickerPack>, AppError> {
    let subscribed = user_sticker_pack_subscriptions::table
        .filter(user_sticker_pack_subscriptions::uid.eq(uid))
        .select(user_sticker_pack_subscriptions::pack_id);
    Ok(stickers::table
        .inner_join(sticker_packs::table)
        .filter(stickers::id.eq(sticker_id))
        .filter(
            sticker_packs::visibility
                .eq(StickerPackVisibility::Public)
                .and(
                    sticker_packs::deleted_at
                        .is_null()
                        .or(sticker_packs::id.eq_any(subscribed)),
                )
                .or(sticker_packs::owner_uid
                    .eq(uid)
                    .and(sticker_packs::deleted_at.is_null())),
        )
        .select(StickerPack::as_select())
        .load(conn)?)
}

pub(super) fn lock_pack(conn: &mut PgConnection, pack_id: i64) -> Result<StickerPack, AppError> {
    sticker_packs::table
        .find(pack_id)
        .select(StickerPack::as_select())
        .for_update()
        .first(conn)
        .optional()?
        .ok_or(AppError::NotFound("Sticker pack not found"))
}

pub(super) fn check_owner(pack: &StickerPack, uid: i32) -> Result<(), AppError> {
    if pack.deleted_at.is_some() {
        return Err(AppError::NotFound("Sticker pack not found"));
    }
    if pack.owner_uid != uid {
        return Err(AppError::Forbidden("Sticker pack owner required"));
    }
    Ok(())
}

fn add_order(
    conn: &mut PgConnection,
    uid: i32,
    pack_id: i64,
) -> Result<Vec<StickerPackOrderItem>, AppError> {
    let mut order = sticker_order::lock_user(conn, uid)?;
    let id = pack_id.to_string();
    let last_used_on = Utc::now().timestamp_millis();
    if let Some(item) = order.iter_mut().find(|item| item.sticker_pack_id == id) {
        item.last_used_on = last_used_on;
    } else {
        order.push(StickerPackOrderItem {
            sticker_pack_id: id,
            last_used_on,
        });
    }
    sticker_order::save(conn, uid, &order)?;
    Ok(order)
}

fn remove_order(
    conn: &mut PgConnection,
    uid: i32,
    pack_id: i64,
) -> Result<Vec<StickerPackOrderItem>, AppError> {
    let mut order = sticker_order::lock_user(conn, uid)?;
    let id = pack_id.to_string();
    order.retain(|item| item.sticker_pack_id != id);
    sticker_order::save(conn, uid, &order)?;
    Ok(order)
}

// Recheck membership after locking the pack because removal may win the lock.
pub(super) fn update_sticker(
    conn: &mut PgConnection,
    uid: i32,
    sticker_id: i64,
    body: super::dto::UpdateStickerBody,
) -> Result<(Option<i64>, (Sticker, Media)), AppError> {
    let emoji = body.emoji.map(creation::normalize_emoji).transpose()?;
    let name = body.name.map(creation::normalize_name).transpose()?;
    if emoji.is_none() && name.is_none() {
        return Err(AppError::BadRequest("Missing changes"));
    }
    conn.transaction::<_, AppError, _>(|conn| {
        let pack_id = stickers::table
            .find(sticker_id)
            .select(stickers::pack_id)
            .first::<Option<i64>>(conn)
            .optional()?
            .flatten()
            .ok_or(AppError::NotFound("Sticker not found"))?;
        check_owner(&lock_pack(conn, pack_id)?, uid)?;
        let target = stickers::table
            .find(sticker_id)
            .filter(stickers::pack_id.eq(pack_id));
        let (sticker, media) = target
            .inner_join(media::table)
            .select((Sticker::as_select(), Media::as_select()))
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Sticker not found"))?;
        if emoji.as_ref().is_none_or(|v| *v == sticker.emoji)
            && name.as_ref().is_none_or(|v| *v == sticker.name)
        {
            return Ok((None, (sticker, media)));
        }
        let updated = diesel::update(target)
            .set((
                emoji.map(|v| stickers::emoji.eq(v)),
                name.map(|v| stickers::name.eq(v)),
            ))
            .returning(Sticker::as_returning())
            .get_result(conn)?;
        Ok((Some(pack_id), (updated, media)))
    })
}

pub fn create_pack(
    conn: &mut PgConnection,
    new_pack: NewStickerPack,
) -> Result<(StickerPack, Vec<StickerPackOrderItem>), AppError> {
    conn.transaction(|conn| {
        let pack: StickerPack = diesel::insert_into(sticker_packs::table)
            .values(&new_pack)
            .returning(StickerPack::as_returning())
            .get_result(conn)?;
        diesel::insert_into(user_sticker_pack_subscriptions::table)
            .values(UserStickerPackSubscription {
                uid: pack.owner_uid,
                pack_id: pack.id,
                subscribed_at: pack.created_at,
            })
            .execute(conn)?;
        let order = add_order(conn, pack.owner_uid, pack.id)?;
        Ok((pack, order))
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PackChange {
    Metadata,
    Access,
    Content,
}

pub(super) fn update_pack(
    conn: &mut PgConnection,
    uid: i32,
    pack_id: i64,
    changes: UpdateStickerPack,
) -> Result<(StickerPack, Option<PackChange>), AppError> {
    conn.transaction(|conn| {
        let pack = lock_pack(conn, pack_id)?;
        check_owner(&pack, uid)?;
        let change = if changes.visibility.is_some_and(|v| v != pack.visibility) {
            PackChange::Access
        } else if changes.name.as_ref().is_some_and(|v| *v != pack.name)
            || changes
                .description
                .as_ref()
                .is_some_and(|v| Some(v) != pack.description.as_ref())
        {
            PackChange::Metadata
        } else {
            return Ok((pack, None));
        };
        let pack = diesel::update(sticker_packs::table.find(pack_id))
            .set(&changes)
            .returning(StickerPack::as_returning())
            .get_result(conn)?;
        Ok((pack, Some(change)))
    })
}

pub fn delete_pack(
    conn: &mut PgConnection,
    uid: i32,
    pack_id: i64,
) -> Result<Vec<StickerPackOrderItem>, AppError> {
    conn.transaction(|conn| {
        let pack = lock_pack(conn, pack_id)?;
        check_owner(&pack, uid)?;
        diesel::update(sticker_packs::table.find(pack_id))
            .set(sticker_packs::deleted_at.eq(Utc::now()))
            .execute(conn)?;
        diesel::delete(user_sticker_pack_subscriptions::table.find((uid, pack_id)))
            .execute(conn)?;
        remove_order(conn, uid, pack_id)
    })
}

pub fn subscribe(
    conn: &mut PgConnection,
    uid: i32,
    pack_id: i64,
) -> Result<Vec<StickerPackOrderItem>, AppError> {
    conn.transaction(|conn| {
        let pack = lock_pack(conn, pack_id)?;
        if pack.deleted_at.is_some()
            || pack.visibility == StickerPackVisibility::Private && pack.owner_uid != uid
        {
            return Err(AppError::NotFound("Sticker pack not found"));
        }
        diesel::insert_into(user_sticker_pack_subscriptions::table)
            .values(UserStickerPackSubscription {
                uid,
                pack_id,
                subscribed_at: Utc::now(),
            })
            .on_conflict_do_nothing()
            .execute(conn)?;
        add_order(conn, uid, pack_id)
    })
}

pub fn unsubscribe(
    conn: &mut PgConnection,
    uid: i32,
    pack_id: i64,
) -> Result<Vec<StickerPackOrderItem>, AppError> {
    conn.transaction(|conn| {
        let pack = lock_pack(conn, pack_id)?;
        if pack.owner_uid == uid {
            return Err(AppError::BadRequest("Pack owner cannot unsubscribe"));
        }
        diesel::delete(
            user_sticker_pack_subscriptions::table
                .filter(user_sticker_pack_subscriptions::uid.eq(uid))
                .filter(user_sticker_pack_subscriptions::pack_id.eq(pack_id)),
        )
        .execute(conn)?;
        remove_order(conn, uid, pack_id)
    })
}

// A private pack keeps its subscribers, but only access changes concern them.
pub(super) fn notification_targets(
    conn: &mut PgConnection,
    pack_id: i64,
    access_changed: bool,
) -> QueryResult<(Vec<i32>, StickerPack, i64)> {
    use crate::schema::user_sticker_pack_subscriptions as subs;
    let (pack, count) = sticker_packs::table
        .left_join(stickers::table)
        .filter(sticker_packs::id.eq(pack_id))
        .group_by(sticker_packs::id)
        .select((
            StickerPack::as_select(),
            diesel::dsl::count(stickers::id.nullable()),
        ))
        .first(conn)?;
    let mut uids = vec![pack.owner_uid];
    if access_changed || pack.visibility == StickerPackVisibility::Public {
        uids.extend(
            subs::table
                .filter(subs::pack_id.eq(pack_id))
                .filter(subs::uid.ne(pack.owner_uid))
                .select(subs::uid)
                .load::<i32>(conn)?,
        );
    }
    Ok((uids, pack, count))
}

#[cfg(test)]
mod tests;
