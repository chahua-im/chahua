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
    schema::{
        media, sticker_pack_stickers, stickers, user_favorite_stickers,
        user_sticker_pack_subscriptions,
    },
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
        description: sticker.description,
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
    Ok(sticker_pack_stickers::table
        .filter(sticker_pack_stickers::pack_id.eq_any(pack_ids))
        .group_by(sticker_pack_stickers::pack_id)
        .select((sticker_pack_stickers::pack_id, diesel::dsl::count_star()))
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

fn load_first_stickers_for_packs(
    conn: &mut PgConnection,
    media_store: &MediaStore,
    pack_ids: &[i64],
) -> QueryResult<HashMap<i64, StickerPackPreviewSticker>> {
    if pack_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(i64, Sticker, Media)> = sticker_pack_stickers::table
        .inner_join(stickers::table.inner_join(media::table))
        .filter(sticker_pack_stickers::pack_id.eq_any(pack_ids))
        .order((
            sticker_pack_stickers::pack_id.asc(),
            sticker_pack_stickers::added_at.asc(),
            sticker_pack_stickers::sticker_id.asc(),
        ))
        .distinct_on(sticker_pack_stickers::pack_id)
        .select((
            sticker_pack_stickers::pack_id,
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
    let pack_ids = packs.iter().map(|pack| pack.id).collect::<Vec<_>>();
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
    let counts = load_pack_counts(conn, &pack_ids)?;
    let subscribed = load_subscribed_pack_ids(conn, uid, &pack_ids)?;
    let owner_profiles = lookup_user_profiles(conn, &owner_uids).unwrap_or_default();
    Ok(packs
        .into_iter()
        .map(|pack| StickerPackSummary {
            id: pack.id,
            owner_uid: pack.owner_uid,
            owner_name: owner_profiles
                .get(&pack.owner_uid)
                .and_then(|profile| profile.username.clone()),
            name: pack.name,
            description: pack.description,
            created_at: pack.created_at,
            updated_at: pack.updated_at,
            visibility: pack.visibility,
            sticker_count: *counts.get(&pack.id).unwrap_or(&0),
            is_subscribed: subscribed.contains(&pack.id),
            preview_sticker: previews.remove(&pack.id),
        })
        .collect())
}

pub(super) fn load_sticker_rows_for_pack(
    conn: &mut PgConnection,
    pack_id: i64,
) -> Result<Vec<(Sticker, Media)>, AppError> {
    sticker_pack_stickers::table
        .inner_join(stickers::table.inner_join(media::table))
        .filter(sticker_pack_stickers::pack_id.eq(pack_id))
        .order((
            sticker_pack_stickers::added_at.asc(),
            sticker_pack_stickers::sticker_id.asc(),
        ))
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
            description: sticker.description,
            created_at: sticker.created_at,
            is_favorited: favorites.contains(&sticker.id),
        })
        .collect())
}

#[cfg(test)]
mod tests;
