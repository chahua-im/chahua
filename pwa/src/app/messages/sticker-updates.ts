import type { AlertController } from '@ionic/angular';
import type { TranslocoService } from '@jsverse/transloco';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RpcError, RpcErrorCode } from '../api/rpc-error';
import { Connection, ResyncReason } from '../api/connection';
import { ServerWsMessageType, StickerPackVisibility } from '../../generated/models';
import {
  catchError,
  defer,
  EMPTY,
  filter,
  finalize,
  firstValueFrom,
  map,
  merge,
  type Observable,
  repeat,
  share,
  Subject,
  take,
  throwIfEmpty,
} from 'rxjs';
import { inject, Service } from '@angular/core';
import { RpcApi } from '../../generated/rpc-api';
import type {
  SnowflakeID,
  StickerPackDetailResponse,
  StickerPackChangedPayload,
  StickerPackSummary,
  StickerSummary,
} from '../../generated/models';

/** Confirmed local changes update already mounted sticker views. */
@Service()
export class StickerUpdates {
  private readonly api = inject(RpcApi);
  private readonly connection = inject(Connection);
  private readonly pending = new Map<SnowflakeID, StickerPackChangedPayload | undefined>();
  private readonly subscribing = new Set<SnowflakeID>();
  private readonly retryChange = new Subject<StickerPackChangedPayload>();
  readonly remote = merge(
    this.retryChange,
    this.connection.events$.pipe(
      filter((event) => event.type === ServerWsMessageType.stickerPackChanged),
      map(({ payload }) => {
        // A write usually reaches the socket before its RPC or upload response.
        if (!payload.contentChanged || !this.pending.has(payload.packId)) return payload;
        this.pending.set(payload.packId, payload);
        return { ...payload, contentChanged: false };
      }),
    ),
  ).pipe(share());
  readonly membership = this.connection.events$.pipe(
    filter((event) => event.type === ServerWsMessageType.stickerPackOrderUpdated),
    map((event) => event.payload.subscription),
    filter((change) => change != null),
    map((change) => ({ ...change, local: change.isSubscribed && this.subscribing.has(change.packId) })),
  );
  readonly reconnect = this.connection.resync$.pipe(filter((reason) => reason === ResyncReason.Connected));
  readonly favoriteChanged = new Subject<StickerSummary>();
  readonly added = new Subject<{ pack: StickerPackSummary; sticker: StickerSummary }>();
  /** Pack creation and metadata edits do not change individual sticker captions. */
  readonly changed = new Subject<StickerPackDetailResponse>();
  readonly captionEdited = new Subject<StickerPackDetailResponse>();
  readonly snapshots = merge(this.changed, this.captionEdited);
  /** Discovery already has a summary; load members only when the library needs them. */
  readonly subscribed = new Subject<StickerPackSummary>();
  /** Remove membership from the current pack, without replacing newer content or favorites. */
  readonly stickerRemoved = new Subject<{ pack: StickerPackDetailResponse; stickerId: SnowflakeID }>();
  /** A deleted or unsubscribed pack must leave open libraries, including pending reads. */
  readonly removed = new Subject<{ id: SnowflakeID; deleted: boolean }>();

  constructor() {
    this.membership.pipe(takeUntilDestroyed()).subscribe(({ packId, isSubscribed }) => {
      if (!isSubscribed) this.removed.next({ id: packId, deleted: false });
    });
  }

  // A local subscription already has a summary. Its caller publishes that
  // summary after the reply, even when the membership event arrives first.
  subscribeToPack(packId: SnowflakeID) {
    return defer(() => {
      this.subscribing.add(packId);
      return this.api.stickers.subscribeToPack({ packId });
    }).pipe(finalize(() => this.subscribing.delete(packId)));
  }

  async writeContent<T>(id: SnowflakeID, request: Observable<T>) {
    this.pending.set(id, undefined);
    try {
      return await firstValueFrom(request);
    } catch (error) {
      const change = this.pending.get(id);
      if (change) this.retryChange.next(change);
      throw error;
    } finally {
      this.pending.delete(id);
    }
  }

  getPack(id: SnowflakeID): Observable<StickerPackDetailResponse> {
    return defer(() => {
      let summary: StickerPackChangedPayload | undefined;
      let changed: StickerPackDetailResponse | undefined;
      const additions: StickerSummary[] = [];
      const removals = new Set<SnowflakeID>();
      const subscription = this.added.subscribe(({ pack, sticker }) => {
        if (pack.id === id) additions.push(sticker);
      });
      subscription.add(
        this.snapshots.subscribe((pack) => {
          if (pack.id !== id) return;
          changed = pack;
          additions.length = 0;
        }),
      );
      subscription.add(
        this.stickerRemoved.subscribe((event) => {
          if (event.pack.id === id) removals.add(event.stickerId);
        }),
      );
      // Sent RPCs cannot be cancelled. Collapse changes during one read into
      // a single follow-up, without exposing stale tiles to the caller.
      let stale = false;
      subscription.add(
        this.remote.subscribe((event) => {
          if (event.packId !== id) return;
          stale ||= event.contentChanged || event.deleted || (!!summary && summary.visibility !== event.visibility);
          summary = event;
        }),
      );
      return this.api.stickers.getPack({ packId: id }).pipe(
        throwIfEmpty(),
        catchError((error) => {
          if (stale) return EMPTY;
          throw error;
        }),
        filter((response) => !stale && (!summary || summary.visibility === response.visibility)),
        map((response) => {
          const detail = changed ?? response;
          const pack = summary ? applyPackChange(detail, summary) : detail;
          return [...removals].reduce(removePackSticker, additions.reduce(appendSticker, pack));
        }),
        finalize(() => subscription.unsubscribe()),
      );
    }).pipe(repeat(), take(1));
  }
}

export function withFavoriteFlags<T extends StickerSummary>(
  stickers: T[],
  overrides: ReadonlyMap<SnowflakeID, StickerSummary>,
): T[] {
  if (!overrides.size) return stickers;
  return stickers.map((item) => {
    const override = overrides.get(item.id);
    return override ? { ...item, isFavorited: override.isFavorited } : item;
  });
}

export function removePackSticker(pack: StickerPackDetailResponse, stickerId: SnowflakeID): StickerPackDetailResponse {
  const stickers = pack.stickers.filter((sticker) => sticker.id !== stickerId);
  if (stickers.length === pack.stickers.length) return pack;
  return {
    ...pack,
    stickers,
    stickerCount: stickers.length,
    previewSticker: pack.previewSticker?.id === stickerId ? stickers[0] : pack.previewSticker,
  };
}

export function appendSticker(pack: StickerPackDetailResponse, sticker: StickerSummary): StickerPackDetailResponse {
  if (pack.stickers.some((item) => item.id === sticker.id)) return pack;
  return {
    ...pack,
    stickerCount: pack.stickers.length + 1,
    previewSticker: pack.previewSticker ?? sticker,
    stickers: [...pack.stickers, sticker],
  };
}

export enum PackNotice {
  Private = 'private',
  Deleted = 'deleted',
  Unavailable = 'unavailable',
}

export function packNotice(pack: StickerPackSummary, uid?: number): PackNotice | undefined {
  if (pack.visibility === StickerPackVisibility.private && pack.ownerUid !== uid)
    return pack.deletedAt ? PackNotice.Unavailable : PackNotice.Private;
  return pack.deletedAt ? PackNotice.Deleted : undefined;
}

export function isUnavailable(error: unknown) {
  return (
    error instanceof RpcError && [RpcErrorCode.Forbidden, RpcErrorCode.NotFound, RpcErrorCode.Gone].includes(error.code)
  );
}

export function isDeletedPublicPack(pack: StickerPackSummary) {
  return !!pack.deletedAt && pack.visibility === StickerPackVisibility.public;
}

export async function confirmUnsubscribe(
  alerts: AlertController,
  transloco: TranslocoService,
  pack: StickerPackSummary,
) {
  const header = transloco.translate('settings.stickerPack.unsubscribe');
  const alert = await alerts.create({
    header,
    message: transloco.translate(
      isDeletedPublicPack(pack)
        ? 'settings.stickerPack.unsubscribeDeletedMessage'
        : 'settings.stickerPack.unsubscribeMessage',
    ),
    buttons: [
      { text: transloco.translate('common.cancel'), role: 'cancel' },
      { text: header, role: 'destructive' },
    ],
  });
  await alert.present();
  return (await alert.onDidDismiss()).role === 'destructive';
}

export function applyPackChange<T extends StickerPackSummary>(pack: T, change: StickerPackChangedPayload): T {
  const { name, description, updatedAt, visibility, deletedAt, stickerCount, previewStickers } = change;
  return {
    ...pack,
    name,
    description,
    updatedAt,
    visibility,
    deletedAt,
    stickerCount,
    previewSticker: previewStickers[0],
  };
}
