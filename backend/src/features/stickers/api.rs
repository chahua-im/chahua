use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use super::{
    catalog,
    catalog::{
        creation::{
            create_sticker, create_sticker_from_message, validate_sticker_emoji, StickerInput,
        },
        require_pack_owner,
    },
    discovery,
    summaries::{
        build_pack_summaries, build_pack_summaries_with_previews, build_sticker_summaries,
        created_sticker_summary, load_sticker_rows_for_pack,
    },
    StickerUpload,
};
use crate::errors::AppError;
use crate::features::authorization::Actor;
use crate::features::media::storage::MediaStore;
use crate::features::stickers::dto::{
    CreateStickerFromMessageBody, CreateStickerPackBody, FavoriteStickerListResponse,
    StickerDetailResponse, StickerPackDetailResponse, StickerPackDiscoveryItem,
    StickerPackDiscoveryQuery, StickerPackDiscoveryResponse, StickerPackListResponse,
    StickerPackSummary, StickerSummary, UpdateStickerPackBody,
};
use crate::models::{
    Media, NewStickerPack, Sticker, StickerPack, StickerPackSticker, UpdateStickerPack,
    UserFavoriteSticker,
};
use crate::schema::{
    media, sticker_pack_stickers, sticker_packs, stickers, user_favorite_stickers,
};
use crate::services::ws_registry::ConnectionRegistry;
use crate::state::DbPool;
use crate::utils::ids;
use crate::utils::ids::IdGen;
use crate::{
    features::stickers::dto::StickerPackOrderUpdatePayload, services::events::ServerWsMessage,
};

pub struct StickersApi {
    pool: DbPool,
    media: MediaStore,
    id_gen: Arc<IdGen>,
    ws_registry: Arc<ConnectionRegistry>,
}

impl StickersApi {
    pub fn new(
        pool: DbPool,
        media: MediaStore,
        id_gen: Arc<IdGen>,
        ws_registry: Arc<ConnectionRegistry>,
    ) -> Self {
        Self {
            pool,
            media,
            id_gen,
            ws_registry,
        }
    }

    /// Read rankings and previews from one snapshot so pagination and counts agree.
    pub fn get_packs(
        &self,
        actor: &Actor,
        query: StickerPackDiscoveryQuery,
        conn: &mut PgConnection,
    ) -> Result<StickerPackDiscoveryResponse, AppError> {
        let uid = actor.uid();
        conn.build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| {
                let ranking = discovery::discover_packs(conn, &query, Utc::now())?;
                let ids: Vec<i64> = ranking.rows.iter().map(|row| row.pack_id).collect();
                let packs = sticker_packs::table
                    .filter(sticker_packs::id.eq_any(&ids))
                    .select(StickerPack::as_select())
                    .load(conn)?;
                let mut previews = discovery::load_preview_stickers(conn, &self.media, &ids)?;
                let first_previews = previews
                    .iter()
                    .filter_map(|(&id, stickers)| {
                        stickers.first().cloned().map(|sticker| (id, sticker))
                    })
                    .collect();
                let mut summaries: HashMap<_, _> =
                    build_pack_summaries_with_previews(conn, uid, packs, first_previews)?
                        .into_iter()
                        .map(|pack| (pack.id, pack))
                        .collect();
                let packs = ranking
                    .rows
                    .into_iter()
                    .map(|row| {
                        let pack = summaries.remove(&row.pack_id).ok_or(AppError::Internal(
                            "Sticker pack missing from discovery snapshot",
                        ))?;
                        Ok(StickerPackDiscoveryItem {
                            pack,
                            subscriber_count: row.subscriber_count,
                            recent_subscriber_count: row.recent_subscriber_count,
                            preview_stickers: previews.remove(&row.pack_id).unwrap_or_default(),
                        })
                    })
                    .collect::<Result<Vec<_>, AppError>>()?;
                Ok(StickerPackDiscoveryResponse {
                    packs,
                    has_more: ranking.has_more,
                    recent_window_days: discovery::RECENT_WINDOW_DAYS,
                    stats_updated_at: ranking.stats_updated_at,
                })
            })
    }

    pub async fn post_pack(
        &self,
        actor: &Actor,
        body: CreateStickerPackBody,
        conn: &mut PgConnection,
    ) -> Result<StickerPackSummary, AppError> {
        let uid = actor.uid();
        let name = normalize_required_name(&body.name)?;
        let now = Utc::now();
        let pack_id = ids::next_id(&self.id_gen).await.map_err(|e| {
            tracing::error!("next_id for sticker pack: {:?}", e);
            AppError::Internal("Failed to generate ID")
        })?;
        let change = catalog::create_pack(
            conn,
            NewStickerPack {
                id: pack_id,
                owner_uid: uid,
                name,
                description: body.description,
                created_at: now,
                updated_at: now,
                visibility: body.visibility,
            },
        )?;
        broadcast_orders(&self.ws_registry, change.orders);
        Ok(
            build_pack_summaries(conn, &self.media, uid, vec![change.pack])?
                .into_iter()
                .next()
                .unwrap(),
        )
    }

    pub fn patch_pack(
        &self,
        actor: &Actor,
        pack_id: i64,
        body: UpdateStickerPackBody,
        conn: &mut PgConnection,
    ) -> Result<StickerPackSummary, AppError> {
        let uid = actor.uid();
        let name = body
            .name
            .as_deref()
            .map(normalize_required_name)
            .transpose()?;
        let change = catalog::update_pack(
            conn,
            uid,
            pack_id,
            UpdateStickerPack {
                name,
                description: body.description,
                updated_at: Utc::now(),
                visibility: body.visibility,
            },
        )?;
        broadcast_orders(&self.ws_registry, change.orders);
        Ok(
            build_pack_summaries(conn, &self.media, uid, vec![change.pack])?
                .into_iter()
                .next()
                .unwrap(),
        )
    }

    pub fn delete_pack(
        &self,
        actor: &Actor,
        pack_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        broadcast_orders(&self.ws_registry, catalog::delete_pack(conn, uid, pack_id)?);
        Ok(())
    }

    pub fn get_pack(
        &self,
        actor: &Actor,
        pack_id: i64,
        conn: &mut PgConnection,
    ) -> Result<StickerPackDetailResponse, AppError> {
        let uid = actor.uid();
        conn.build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| {
                let pack = catalog::visible_pack(conn, uid, pack_id)?;
                let rows = load_sticker_rows_for_pack(conn, pack_id)?;
                let stickers = build_sticker_summaries(conn, &self.media, uid, rows)?;
                let pack = build_pack_summaries(conn, &self.media, uid, vec![pack])?
                    .into_iter()
                    .next()
                    .unwrap();
                Ok(StickerPackDetailResponse { pack, stickers })
            })
    }

    pub fn get_my_subscribed_packs(
        &self,
        actor: &Actor,
        conn: &mut PgConnection,
    ) -> Result<StickerPackListResponse, AppError> {
        let uid = actor.uid();
        conn.build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| {
                let packs = catalog::subscribed_packs(conn, uid)?;
                Ok(StickerPackListResponse {
                    packs: build_pack_summaries(conn, &self.media, uid, packs)?,
                })
            })
    }

    pub fn get_my_owned_packs(
        &self,
        actor: &Actor,
        conn: &mut PgConnection,
    ) -> Result<StickerPackListResponse, AppError> {
        let uid = actor.uid();
        let packs = sticker_packs::table
            .filter(sticker_packs::owner_uid.eq(uid))
            .order(sticker_packs::created_at.desc())
            .select(StickerPack::as_select())
            .load(conn)?;
        Ok(StickerPackListResponse {
            packs: build_pack_summaries(conn, &self.media, uid, packs)?,
        })
    }

    pub fn put_subscription(
        &self,
        actor: &Actor,
        pack_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        let order = catalog::subscribe(conn, uid, pack_id)?;
        broadcast_orders(&self.ws_registry, vec![catalog::OrderUpdate { uid, order }]);
        Ok(())
    }

    pub fn delete_subscription(
        &self,
        actor: &Actor,
        pack_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        let order = catalog::unsubscribe(conn, uid, pack_id)?;
        broadcast_orders(&self.ws_registry, vec![catalog::OrderUpdate { uid, order }]);
        Ok(())
    }

    /// Release the preflight connection before the adapter reads the multipart body.
    pub async fn check_upload_pack_owner(
        &self,
        actor: &Actor,
        pack_id: i64,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        let pool = self.pool.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = pool.get()?;
            require_pack_owner(&mut conn, pack_id, uid).map(|_| ())
        })
        .await
        .map_err(|error| {
            tracing::error!(?error, "sticker pack database task failed");
            AppError::Internal("Failed to read sticker pack")
        })?
    }

    pub async fn post_pack_sticker(
        &self,
        actor: &Actor,
        pack_id: i64,
        upload: StickerUpload,
    ) -> Result<StickerSummary, AppError> {
        let uid = actor.uid();
        let emoji = validate_sticker_emoji(
            upload
                .emoji
                .as_deref()
                .ok_or(AppError::BadRequest("Missing emoji"))?,
        )?;
        let content_type = upload
            .content_type
            .ok_or(AppError::BadRequest("Missing sticker file content type"))?;
        let bytes = upload
            .file_bytes
            .ok_or(AppError::BadRequest("Missing sticker file"))?;
        let (sticker, media_row) = create_sticker(
            &self.pool,
            &self.media,
            &self.id_gen,
            uid,
            pack_id,
            StickerInput {
                content_type,
                bytes,
                file_name: upload
                    .file_name
                    .unwrap_or_else(|| "sticker.bin".to_string()),
                emoji,
                name: upload.name,
                description: upload.description,
            },
            None,
        )
        .await?;
        Ok(created_sticker_summary(&self.media, sticker, media_row))
    }

    pub async fn post_pack_sticker_from_message(
        &self,
        actor: &Actor,
        pack_id: i64,
        body: CreateStickerFromMessageBody,
    ) -> Result<StickerSummary, AppError> {
        let uid = actor.uid();
        let (sticker, media_row) =
            create_sticker_from_message(&self.pool, &self.media, &self.id_gen, uid, pack_id, body)
                .await?;
        Ok(created_sticker_summary(&self.media, sticker, media_row))
    }

    pub fn put_pack_sticker(
        &self,
        actor: &Actor,
        pack_id: i64,
        sticker_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        require_pack_owner(conn, pack_id, uid)?;
        stickers::table
            .filter(stickers::id.eq(sticker_id))
            .select(Sticker::as_select())
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Sticker not found"))?;
        diesel::insert_into(sticker_pack_stickers::table)
            .values(&StickerPackSticker {
                pack_id,
                sticker_id,
                added_at: Utc::now(),
            })
            .on_conflict_do_nothing()
            .execute(conn)?;
        Ok(())
    }

    pub fn delete_pack_sticker(
        &self,
        actor: &Actor,
        pack_id: i64,
        sticker_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        require_pack_owner(conn, pack_id, uid)?;
        diesel::delete(
            sticker_pack_stickers::table
                .filter(sticker_pack_stickers::pack_id.eq(pack_id))
                .filter(sticker_pack_stickers::sticker_id.eq(sticker_id)),
        )
        .execute(conn)?;
        Ok(())
    }

    pub fn get_sticker(
        &self,
        actor: &Actor,
        sticker_id: i64,
        conn: &mut PgConnection,
    ) -> Result<StickerDetailResponse, AppError> {
        let uid = actor.uid();
        conn.build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| {
                let row = stickers::table
                    .inner_join(media::table)
                    .filter(stickers::id.eq(sticker_id))
                    .select((Sticker::as_select(), Media::as_select()))
                    .first(conn)
                    .optional()?
                    .ok_or(AppError::NotFound("Sticker not found"))?;
                let sticker = build_sticker_summaries(conn, &self.media, uid, vec![row])?
                    .into_iter()
                    .next()
                    .unwrap();
                let rows = catalog::packs_for_sticker(conn, uid, sticker_id)?;
                let packs = build_pack_summaries(conn, &self.media, uid, rows)?;
                Ok(StickerDetailResponse { sticker, packs })
            })
    }

    pub fn put_favorite(
        &self,
        actor: &Actor,
        sticker_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        stickers::table
            .filter(stickers::id.eq(sticker_id))
            .select(Sticker::as_select())
            .first(conn)
            .optional()?
            .ok_or(AppError::NotFound("Sticker not found"))?;
        diesel::insert_into(user_favorite_stickers::table)
            .values(&UserFavoriteSticker {
                uid,
                sticker_id,
                created_at: Utc::now(),
            })
            .on_conflict_do_nothing()
            .execute(conn)?;
        Ok(())
    }

    pub fn delete_favorite(
        &self,
        actor: &Actor,
        sticker_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        diesel::delete(
            user_favorite_stickers::table
                .filter(user_favorite_stickers::uid.eq(uid))
                .filter(user_favorite_stickers::sticker_id.eq(sticker_id)),
        )
        .execute(conn)?;
        Ok(())
    }

    pub fn get_my_favorites(
        &self,
        actor: &Actor,
        conn: &mut PgConnection,
    ) -> Result<FavoriteStickerListResponse, AppError> {
        let uid = actor.uid();
        let rows = user_favorite_stickers::table
            .inner_join(stickers::table.inner_join(media::table))
            .filter(user_favorite_stickers::uid.eq(uid))
            .order(user_favorite_stickers::created_at.desc())
            .select((Sticker::as_select(), Media::as_select()))
            .load(conn)?;
        Ok(FavoriteStickerListResponse {
            stickers: build_sticker_summaries(conn, &self.media, uid, rows)?,
        })
    }
}
fn normalize_required_name(input: &str) -> Result<String, AppError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("Name is required"));
    }
    Ok(trimmed.to_string())
}

fn broadcast_orders(ws_registry: &ConnectionRegistry, orders: Vec<catalog::OrderUpdate>) {
    for update in orders {
        ws_registry.broadcast_to_uids(
            &[update.uid],
            Arc::new(ServerWsMessage::StickerPackOrderUpdated(
                StickerPackOrderUpdatePayload {
                    order: update.order,
                },
            )),
        );
    }
}
