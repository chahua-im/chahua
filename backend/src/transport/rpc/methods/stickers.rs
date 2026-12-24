use crate::errors::AppError;
use crate::features::stickers::dto::{
    FavoriteStickerListResponse, StickerDetailResponse, StickerPackDetailResponse,
    StickerPackDiscoveryResponse, StickerPackListResponse, StickerPackSummary,
};
use crate::transport::rpc::dto::stickers::*;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn search_shortcuts(
    context: &RpcCallContext,
    services: &RpcServices,
    _: StickersSearchShortcutsParams,
) -> Result<crate::features::stickers::dto::StickerSearchShortcutsResponse, AppError> {
    context.actor()?;
    Ok(services.stickers.search_shortcuts().await)
}

pub async fn search(
    context: &RpcCallContext,
    services: &RpcServices,
    params: crate::features::stickers::dto::StickersSearchParams,
) -> Result<crate::features::stickers::dto::StickerSearchResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.stickers.search(&actor, params, &mut conn)
}

pub async fn list_packs(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersListPacksParams,
) -> Result<StickerPackDiscoveryResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.stickers.get_packs(&actor, params.query, &mut conn)
}

pub async fn create_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersCreatePackParams,
) -> Result<StickerPackSummary, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .post_pack(&actor, params.body, &mut conn)
        .await
}

pub async fn get_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersGetPackParams,
) -> Result<StickerPackDetailResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .get_pack(&actor, params.pack_id, &mut conn)
}

pub async fn update_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersUpdatePackParams,
) -> Result<StickerPackSummary, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .patch_pack(&actor, params.pack_id, params.body, &mut conn)
}

pub async fn delete_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersDeletePackParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .delete_pack(&actor, params.pack_id, &mut conn)
}

pub async fn list_subscribed_packs(
    context: &RpcCallContext,
    services: &RpcServices,
    _: StickersListSubscribedPacksParams,
) -> Result<StickerPackListResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.stickers.get_my_subscribed_packs(&actor, &mut conn)
}

pub async fn list_owned_packs(
    context: &RpcCallContext,
    services: &RpcServices,
    _: StickersListOwnedPacksParams,
) -> Result<StickerPackListResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.stickers.get_my_owned_packs(&actor, &mut conn)
}

pub async fn subscribe_to_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersSubscribeToPackParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .put_subscription(&actor, params.pack_id, &mut conn)
}

pub async fn unsubscribe_from_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersUnsubscribeFromPackParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .delete_subscription(&actor, params.pack_id, &mut conn)
}

pub async fn update(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersUpdateParams,
) -> Result<crate::features::stickers::dto::StickerSummary, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .update_sticker(&actor, params.sticker_id, params.body, &mut conn)
}

pub async fn remove_from_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersRemoveFromPackParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .delete_pack_sticker(&actor, params.pack_id, params.sticker_id, &mut conn)
}

pub async fn get(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersGetParams,
) -> Result<StickerDetailResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .get_sticker(&actor, params.sticker_id, &mut conn)
}

pub async fn favorite(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersFavoriteParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .put_favorite(&actor, params.sticker_id, &mut conn)
}

pub async fn unfavorite(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersUnfavoriteParams,
) -> Result<(), AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .delete_favorite(&actor, params.sticker_id, &mut conn)
}

pub async fn list_favorites(
    context: &RpcCallContext,
    services: &RpcServices,
    _: StickersListFavoritesParams,
) -> Result<FavoriteStickerListResponse, AppError> {
    let actor = context.actor()?;
    let mut conn = services.db.get()?;
    services.stickers.get_my_favorites(&actor, &mut conn)
}

pub async fn create_from_message(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersCreateFromMessageParams,
) -> Result<crate::features::stickers::dto::StickerSummary, AppError> {
    let actor = context.actor()?;
    services
        .stickers
        .post_pack_sticker_from_message(&actor, params.pack_id, params.body)
        .await
}
