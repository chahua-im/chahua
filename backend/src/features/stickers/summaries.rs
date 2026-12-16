use crate::{
    errors::AppError,
    features::{
        identity::user::lookup_user_profiles,
        media::storage::MediaStore,
        stickers::dto::{
            StickerMediaResponse, StickerPackPreviewSticker, StickerPackSummary, StickerSummary,
        },
    },
    models::{Media, Sticker, StickerPack},
    schema::{media, stickers, user_favorite_stickers, user_sticker_pack_subscriptions},
};
use diesel::prelude::*;
use std::collections::{HashMap, HashSet};

pub(super) fn created_sticker_summary(
    media_store: &MediaStore,
    sticker: Sticker,
    media_row: Media,
) -> StickerSummary {
    StickerSummary {
        id: sticker.id,
        media: media_response(media_store, &media_row),
        emoji: sticker.emoji,
        name: sticker.name,

        created_at: sticker.created_at,
        is_favorited: false,
    }
}

fn media_response(media_store: &MediaStore, media_row: &Media) -> StickerMediaResponse {
    StickerMediaResponse {
        id: media_row.id,
        url: media_store.public_url(&media_row.storage_key),
        content_type: media_row.content_type.clone(),
        size: media_row.size,
        width: media_row.width,
        height: media_row.height,
    }
}

fn load_pack_counts(conn: &mut PgConnection, pack_ids: &[i64]) -> QueryResult<HashMap<i64, i64>> {
    if pack_ids.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(stickers::table
        .filter(stickers::pack_id.eq_any(pack_ids))
        .group_by(stickers::pack_id)
        .select((
            stickers::pack_id.assume_not_null(),
            diesel::dsl::count_star(),
        ))
        .load(conn)?
        .into_iter()
        .collect())
}

fn load_subscribed_pack_ids(
    conn: &mut PgConnection,
    uid: i32,
    pack_ids: &[i64],
) -> QueryResult<HashSet<i64>> {
    if pack_ids.is_empty() {
        return Ok(HashSet::new());
    }
    Ok(user_sticker_pack_subscriptions::table
        .filter(user_sticker_pack_subscriptions::uid.eq(uid))
        .filter(user_sticker_pack_subscriptions::pack_id.eq_any(pack_ids))
        .select(user_sticker_pack_subscriptions::pack_id)
        .load(conn)?
        .into_iter()
        .collect())
}

fn load_favorited_sticker_ids(
    conn: &mut PgConnection,
    uid: i32,
    sticker_ids: &[i64],
) -> QueryResult<HashSet<i64>> {
    if sticker_ids.is_empty() {
        return Ok(HashSet::new());
    }
    Ok(user_favorite_stickers::table
        .filter(user_favorite_stickers::uid.eq(uid))
        .filter(user_favorite_stickers::sticker_id.eq_any(sticker_ids))
        .select(user_favorite_stickers::sticker_id)
        .load(conn)?
        .into_iter()
        .collect())
}

// One pack needs only an ordered index scan, without discovery's batch ID lookup.
pub(super) fn load_pack_previews(
    conn: &mut PgConnection,
    media_store: &MediaStore,
    pack_id: i64,
) -> QueryResult<Vec<StickerPackPreviewSticker>> {
    let rows = stickers::table
        .inner_join(media::table)
        .filter(stickers::pack_id.eq(pack_id))
        .order((stickers::created_at.asc(), stickers::id.asc()))
        .limit(4)
        .select((stickers::id, stickers::emoji, Media::as_select()))
        .load::<(i64, Option<String>, Media)>(conn)?;
    Ok(rows
        .into_iter()
        .map(|(id, emoji, media)| StickerPackPreviewSticker {
            id,
            emoji,
            media: media_response(media_store, &media),
        })
        .collect())
}

fn load_first_stickers_for_packs(
    conn: &mut PgConnection,
    media_store: &MediaStore,
    pack_ids: &[i64],
) -> QueryResult<HashMap<i64, StickerPackPreviewSticker>> {
    if pack_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(i64, Sticker, Media)> = stickers::table
        .inner_join(media::table)
        .filter(stickers::pack_id.eq_any(pack_ids))
        .order((
            stickers::pack_id.asc(),
            stickers::created_at.asc(),
            stickers::id.asc(),
        ))
        .distinct_on(stickers::pack_id)
        .select((
            stickers::pack_id.assume_not_null(),
            Sticker::as_select(),
            Media::as_select(),
        ))
        .load(conn)?;
    Ok(rows
        .into_iter()
        .map(|(pack_id, sticker, media_row)| {
            (
                pack_id,
                StickerPackPreviewSticker {
                    id: sticker.id,
                    media: media_response(media_store, &media_row),
                    emoji: sticker.emoji,
                },
            )
        })
        .collect())
}

pub(super) fn build_pack_summaries(
    conn: &mut PgConnection,
    media_store: &MediaStore,
    uid: i32,
    packs: Vec<StickerPack>,
) -> Result<Vec<StickerPackSummary>, AppError> {
    let pack_ids = packs
        .iter()
        .filter(|p| p.can_read_stickers(uid))
        .map(|pack| pack.id)
        .collect::<Vec<_>>();
    let previews = load_first_stickers_for_packs(conn, media_store, &pack_ids)?;
    build_pack_summaries_with_previews(conn, uid, packs, previews)
}

pub(super) fn build_pack_summaries_with_previews(
    conn: &mut PgConnection,
    uid: i32,
    packs: Vec<StickerPack>,
    mut previews: HashMap<i64, StickerPackPreviewSticker>,
) -> Result<Vec<StickerPackSummary>, AppError> {
    let pack_ids = packs.iter().map(|pack| pack.id).collect::<Vec<_>>();
    let owner_uids = packs
        .iter()
        .map(|pack| pack.owner_uid)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let visible_ids = packs
        .iter()
        .filter(|p| p.can_read_stickers(uid))
        .map(|p| p.id)
        .collect::<Vec<_>>();
    let counts = load_pack_counts(conn, &visible_ids)?;
    let subscribed = load_subscribed_pack_ids(conn, uid, &pack_ids)?;
    let owner_profiles = lookup_user_profiles(conn, &owner_uids).unwrap_or_default();
    Ok(packs
        .into_iter()
        .map(|pack| {
            let visible = pack.can_read_stickers(uid);
            StickerPackSummary {
                id: pack.id,
                owner_uid: pack.owner_uid,
                deleted_at: pack.deleted_at,
                owner_name: owner_profiles
                    .get(&pack.owner_uid)
                    .and_then(|profile| profile.username.clone()),
                name: pack.name,
                description: if visible { pack.description } else { None },
                created_at: pack.created_at,
                updated_at: pack.updated_at,
                visibility: pack.visibility,
                sticker_count: *counts.get(&pack.id).unwrap_or(&0),
                is_subscribed: subscribed.contains(&pack.id),
                preview_sticker: if visible {
                    previews.remove(&pack.id)
                } else {
                    None
                },
            }
        })
        .collect())
}

pub(super) fn load_sticker_rows_for_pack(
    conn: &mut PgConnection,
    pack_id: i64,
) -> Result<Vec<(Sticker, Media)>, AppError> {
    stickers::table
        .inner_join(media::table)
        .filter(stickers::pack_id.eq(pack_id))
        .order((stickers::created_at.asc(), stickers::id.asc()))
        .select((Sticker::as_select(), Media::as_select()))
        .load(conn)
        .map_err(AppError::from)
}

pub(super) fn build_sticker_summaries(
    conn: &mut PgConnection,
    media_store: &MediaStore,
    uid: i32,
    rows: Vec<(Sticker, Media)>,
) -> Result<Vec<StickerSummary>, AppError> {
    let sticker_ids = rows
        .iter()
        .map(|(sticker, _)| sticker.id)
        .collect::<Vec<_>>();
    let favorites = load_favorited_sticker_ids(conn, uid, &sticker_ids)?;
    Ok(rows
        .into_iter()
        .map(|(sticker, media_row)| StickerSummary {
            id: sticker.id,
            media: media_response(media_store, &media_row),
            emoji: sticker.emoji,
            name: sticker.name,

            created_at: sticker.created_at,
            is_favorited: favorites.contains(&sticker.id),
        })
        .collect())
}

#[cfg(test)]
mod tests;
