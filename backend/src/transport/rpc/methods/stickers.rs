use crate::errors::AppError;
use crate::features::stickers::dto::{
    FavoriteStickerListResponse, StickerDetailResponse, StickerPackDetailResponse,
    StickerPackDiscoveryResponse, StickerPackListResponse, StickerPackSummary,
};
use crate::transport::rpc::dto::stickers::*;
use crate::transport::rpc::{RpcCallContext, RpcServices};

pub async fn list_packs(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersListPacksParams,
) -> Result<StickerPackDiscoveryResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.stickers.get_packs(uid, params.query, &mut conn)
}

pub async fn create_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersCreatePackParams,
) -> Result<StickerPackSummary, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .post_pack(uid, params.body, &mut conn)
        .await
}

pub async fn get_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersGetPackParams,
) -> Result<StickerPackDetailResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.stickers.get_pack(uid, params.pack_id, &mut conn)
}

pub async fn update_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersUpdatePackParams,
) -> Result<StickerPackSummary, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .patch_pack(uid, params.pack_id, params.body, &mut conn)
}

pub async fn delete_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersDeletePackParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .delete_pack(uid, params.pack_id, &mut conn)
}

pub async fn list_subscribed_packs(
    context: &RpcCallContext,
    services: &RpcServices,
    _: StickersListSubscribedPacksParams,
) -> Result<StickerPackListResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.stickers.get_my_subscribed_packs(uid, &mut conn)
}

pub async fn list_owned_packs(
    context: &RpcCallContext,
    services: &RpcServices,
    _: StickersListOwnedPacksParams,
) -> Result<StickerPackListResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.stickers.get_my_owned_packs(uid, &mut conn)
}

pub async fn subscribe_to_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersSubscribeToPackParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .put_subscription(uid, params.pack_id, &mut conn)
}

pub async fn unsubscribe_from_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersUnsubscribeFromPackParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .delete_subscription(uid, params.pack_id, &mut conn)
}

pub async fn add_to_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersAddToPackParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .put_pack_sticker(uid, params.pack_id, params.sticker_id, &mut conn)
}

pub async fn remove_from_pack(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersRemoveFromPackParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .delete_pack_sticker(uid, params.pack_id, params.sticker_id, &mut conn)
}

pub async fn get(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersGetParams,
) -> Result<StickerDetailResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .get_sticker(uid, params.sticker_id, &mut conn)
}

pub async fn favorite(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersFavoriteParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .put_favorite(uid, params.sticker_id, &mut conn)
}

pub async fn unfavorite(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersUnfavoriteParams,
) -> Result<(), AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services
        .stickers
        .delete_favorite(uid, params.sticker_id, &mut conn)
}

pub async fn list_favorites(
    context: &RpcCallContext,
    services: &RpcServices,
    _: StickersListFavoritesParams,
) -> Result<FavoriteStickerListResponse, AppError> {
    let uid = context.uid()?;
    let mut conn = services.db.get()?;
    services.stickers.get_my_favorites(uid, &mut conn)
}

pub async fn create_from_message(
    context: &RpcCallContext,
    services: &RpcServices,
    params: StickersCreateFromMessageParams,
) -> Result<crate::features::stickers::dto::StickerSummary, AppError> {
    services
        .stickers
        .post_pack_sticker_from_message(context.uid()?, params.pack_id, params.body)
        .await
}
