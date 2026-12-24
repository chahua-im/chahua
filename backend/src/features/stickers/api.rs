use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use diesel::prelude::*;
use diesel::PgConnection;

use super::{
    catalog,
    catalog::{
        creation::{create_sticker, create_sticker_from_message, StickerInput},
        require_pack_owner, PackChange,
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
    Media, NewStickerPack, Sticker, StickerPack, UpdateStickerPack, UserFavoriteSticker,
};
use crate::schema::{media, sticker_packs, stickers, user_favorite_stickers};
use crate::services::ws_registry::ConnectionRegistry;
use crate::state::DbPool;
use crate::utils::ids;
use crate::utils::ids::IdGen;
use crate::{
    features::stickers::dto::StickerPackOrderUpdatePayload, services::events::ServerWsMessage,
};

pub struct StickersApi {
    pool: DbPool,
    shortcuts: super::shortcuts::Shortcuts,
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
            shortcuts: Default::default(),
            media,
            id_gen,
            ws_registry,
        }
    }

    pub fn start_shortcut_refresh(&self) {
        self.shortcuts.start(self.pool.clone());
    }

    pub async fn search_shortcuts(&self) -> super::dto::StickerSearchShortcutsResponse {
        self.shortcuts.read().await
    }

    pub fn search(
        &self,
        actor: &Actor,
        params: super::dto::StickersSearchParams,
        conn: &mut PgConnection,
    ) -> Result<super::dto::StickerSearchResponse, AppError> {
        conn.build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| super::search::search(conn, &self.media, actor.uid(), params))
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
        let (pack, order) = catalog::create_pack(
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
        self.broadcast_subscription(uid, pack_id, true, order);

        Ok(build_pack_summaries(conn, &self.media, uid, vec![pack])?
            .into_iter()
            .next()
            .unwrap())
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
        let (pack, change) = catalog::update_pack(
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
        if let Some(change) = change {
            notify(conn, &self.ws_registry, &self.media, pack_id, change);
        }
        Ok(build_pack_summaries(conn, &self.media, uid, vec![pack])?
            .into_iter()
            .next()
            .unwrap())
    }

    fn broadcast_subscription(
        &self,
        uid: i32,
        pack_id: i64,
        is_subscribed: bool,
        order: Vec<crate::features::identity::dto::users::StickerPackOrderItem>,
    ) {
        self.ws_registry.broadcast_to_uids(
            &[uid],
            Arc::new(ServerWsMessage::StickerPackOrderUpdated(
                StickerPackOrderUpdatePayload {
                    order,
                    subscription: Some(super::dto::StickerPackSubscriptionChange {
                        pack_id,
                        is_subscribed,
                    }),
                },
            )),
        );
    }
    pub fn delete_pack(
        &self,
        actor: &Actor,
        pack_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let uid = actor.uid();
        let order = catalog::delete_pack(conn, uid, pack_id)?;
        self.broadcast_subscription(uid, pack_id, false, order);
        notify(
            conn,
            &self.ws_registry,
            &self.media,
            pack_id,
            PackChange::Access,
        );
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
                let rows = if !pack.can_read_stickers(uid) {
                    Vec::new()
                } else {
                    load_sticker_rows_for_pack(conn, pack_id)?
                };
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
            .filter(sticker_packs::deleted_at.is_null())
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
        self.broadcast_subscription(uid, pack_id, true, order);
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
        self.broadcast_subscription(uid, pack_id, false, order);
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
                caption: catalog::creation::StickerCaption::new(upload.emoji, upload.name)?,
            },
            None,
        )
        .await?;
        self.notify_upload(pack_id).await;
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
        self.notify_upload(pack_id).await;
        Ok(created_sticker_summary(&self.media, sticker, media_row))
    }

    async fn notify_upload(&self, pack_id: i64) {
        let pool = self.pool.clone();
        let registry = self.ws_registry.clone();
        let media = self.media.clone();
        if let Err(err) = tokio::task::spawn_blocking(move || {
            if let Ok(mut conn) = pool.get() {
                notify(&mut conn, &registry, &media, pack_id, PackChange::Content)
            }
        })
        .await
        {
            tracing::warn!(?err, "sticker update notification failed")
        }
    }

    pub fn update_sticker(
        &self,
        actor: &Actor,
        sticker_id: i64,
        body: super::dto::UpdateStickerBody,
        conn: &mut PgConnection,
    ) -> Result<StickerSummary, AppError> {
        let uid = actor.uid();
        let (changed_pack, row) = catalog::update_sticker(conn, uid, sticker_id, body)?;
        if let Some(pack_id) = changed_pack {
            notify(
                conn,
                &self.ws_registry,
                &self.media,
                pack_id,
                PackChange::Content,
            );
        }
        Ok(build_sticker_summaries(conn, &self.media, uid, vec![row])?.remove(0))
    }

    pub fn delete_pack_sticker(
        &self,
        actor: &Actor,
        pack_id: i64,
        sticker_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        let removed = conn.transaction::<_, AppError, _>(|conn| {
            catalog::check_owner(&catalog::lock_pack(conn, pack_id)?, actor.uid())?;
            Ok(diesel::update(
                stickers::table
                    .find(sticker_id)
                    .filter(stickers::pack_id.eq(pack_id)),
            )
            .set(stickers::pack_id.eq(None::<i64>))
            .execute(conn)?)
        })?;
        if removed > 0 {
            notify(
                conn,
                &self.ws_registry,
                &self.media,
                pack_id,
                PackChange::Content,
            );
        }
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
                Ok(StickerDetailResponse {
                    sticker,
                    pack: packs.into_iter().next(),
                })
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

// Build one snapshot for all devices. Never broadcast favorites or membership.
fn notify(
    conn: &mut PgConnection,
    registry: &ConnectionRegistry,
    media: &MediaStore,
    pack_id: i64,
    change: PackChange,
) {
    let result = conn
        .build_transaction()
        .read_only()
        .repeatable_read()
        .run::<_, AppError, _>(|conn| {
            let (uids, pack, sticker_count) =
                catalog::notification_targets(conn, pack_id, change == PackChange::Access)?;
            let preview_stickers = super::summaries::load_pack_previews(conn, media, pack_id)?;
            let payload = super::dto::StickerPackChangedPayload {
                pack_id,
                name: pack.name,
                description: pack.description,
                updated_at: pack.updated_at,
                visibility: pack.visibility,
                deleted: pack.deleted_at.is_some(),
                deleted_at: pack.deleted_at,
                sticker_count,
                preview_stickers,
                content_changed: matches!(change, PackChange::Content),
            };
            Ok((pack.owner_uid, uids, payload))
        });
    match result {
        Ok((owner, mut uids, payload)) => {
            if payload.visibility == crate::models::StickerPackVisibility::Private {
                uids.retain(|uid| *uid != owner);
                if !uids.is_empty() {
                    registry.broadcast_to_uids(
                        &uids,
                        Arc::new(ServerWsMessage::StickerPackChanged(
                            payload.private_notice(),
                        )),
                    );
                }
                registry.broadcast_to_uids(
                    &[owner],
                    Arc::new(ServerWsMessage::StickerPackChanged(payload)),
                );
            } else {
                registry.broadcast_to_uids(
                    &uids,
                    Arc::new(ServerWsMessage::StickerPackChanged(payload)),
                );
            }
        }
        Err(err) => tracing::warn!(?err, "sticker notification lookup failed"),
    }
}
