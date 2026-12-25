import { computed, signal, type DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom, type Observable } from 'rxjs';
import type { RpcApi } from '../../generated/rpc-api';
import {
  ServerWsMessageType,
  type MessageResponse,
  type PinOrderPayload,
  type PinResponse,
} from '../../generated/models';
import type { Connection } from '../api/connection';
import { jsonEquals } from '../api/json-equals';
import type { SnowflakeID } from '../api/snowflake-id';
import {
  messageChangePatch,
  recalledMessageIds,
  redactDeletedMessage,
  redactRecalledCitations,
  type MessageChange,
} from '../messages/message-change';
import { isVisibleMessage } from '../messages/message-visibility';
import { patchItems } from '../messages/message-merge';

type PinPatch = (pins: PinResponse[]) => PinResponse[];
type MessagePatch = (message: MessageResponse) => MessageResponse;
interface PinRead {
  patches: PinPatch[];
  changes: MessagePatch[];
}
interface PinCreation {
  message: MessageResponse;
  needsRefresh: boolean;
}

function affectedByEdit(message: MessageResponse, id: SnowflakeID) {
  const quote = message.replyToMessage;
  return message.id === id || message.pinTargetPreview?.id === id || (quote?.id === id && !quote.isDeleted);
}

function patchPinnedMessages(pins: PinResponse[], update: MessagePatch) {
  return patchItems(pins, (pin) => {
    const message = update(pin.message);
    return message === pin.message ? pin : { ...pin, message };
  });
}

export function byPinTime(a: PinResponse, b: PinResponse) {
  return Date.parse(b.pinnedAt) - Date.parse(a.pinnedAt) || b.id - a.id;
}

function byPinOrder(a: PinResponse, b: PinResponse) {
  return (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || byPinTime(a, b);
}

/** One lazily loaded pin collection, owned and shared by ChatStore. */
export class ChatPins {
  private pinsFresh = false;
  private listRevision = 0;
  private listRead?: PinRead;
  private readonly creations = new Set<PinCreation>();
  private readonly removedPins = new Set<SnowflakeID>();
  private readonly pinEpoch = signal(0);
  private readonly pinItems = signal<PinResponse[]>([]);
  private readonly pendingPins = signal<Promise<void> | undefined>(undefined);
  // A reorder can arrive before a delayed pinAdded or list response.
  private readonly order = signal<PinOrderPayload | undefined>(undefined);
  readonly items = computed(() => {
    const order = this.order();
    return this.pinItems()
      .map((pin) => {
        if (!order) return pin;
        const index = order.pinIds.indexOf(pin.id);
        return index < 0 ? pin : { ...pin, sortOrder: index + 1 };
      })
      .sort(byPinOrder);
  });
  readonly visible = computed(() => this.items().filter((pin) => isVisibleMessage(pin.message)));
  readonly lastAddedId = signal<SnowflakeID | undefined>(undefined);
  readonly pinPurgeGeneration = this.pinEpoch.asReadonly();
  readonly loading = computed(() => !!this.pendingPins());
  constructor(
    readonly chatId: SnowflakeID,
    readonly threadId: SnowflakeID | undefined,
    private readonly pinsApi: RpcApi['pins'],
    private readonly realtime: Connection,
    private readonly destroyRef: DestroyRef,
    private readonly accessible: () => boolean,
    private readonly accountUid: () => number | undefined,
  ) {}

  invalidate() {
    this.pinsFresh = false;
    this.listRevision++;
  }
  clear() {
    this.invalidate();
    this.pinEpoch.update((generation) => generation + 1);
    this.listRead = undefined;
    this.removedPins.clear();
    this.pendingPins.set(undefined);
    this.lastAddedId.set(undefined);
    this.pinItems.set([]);
    this.order.set(undefined);
  }
  get(messageId: SnowflakeID) {
    return this.items().find((pin) => pin.message.id === messageId);
  }
  ensure(): Promise<void> {
    if (!this.accessible()) return Promise.resolve();
    if (this.pinsFresh) return Promise.resolve();
    const pendingPins = this.pendingPins();
    if (pendingPins) return pendingPins;
    const request = this.loadPins().finally(() => {
      if (this.pendingPins() === request) this.pendingPins.set(undefined);
    });
    this.pendingPins.set(request);
    return request;
  }
  private async loadPins() {
    while (!this.destroyRef.destroyed) {
      if (!this.accessible()) return;
      const epoch = this.pinEpoch();
      const revision = this.listRevision;
      const orderAtStart = this.order();
      const read: PinRead = { patches: [], changes: [] };
      this.listRead = read;
      try {
        const { pins } = await this.response(
          this.threadId
            ? this.pinsApi.listForThread({ chatId: this.chatId, threadRootId: this.threadId })
            : this.pinsApi.list({ chatId: this.chatId }),
        );
        if (epoch !== this.pinEpoch() || !this.accessible()) return;
        if (revision !== this.listRevision) continue;
        const updated = read.patches
          .reduce((current, patch) => patch(current), pins)
          .filter((pin) => !this.removedPins.has(pin.id))
          .map((pin) => this.reconcile(pin));
        // A disagreeing edit or reaction cannot be ordered against the list. Only accept the list
        // directly when it already reflects those changes or they do not affect any returned pin.
        if (
          read.changes.length &&
          updated.some(
            ({ message }) =>
              !message.isDeleted &&
              !jsonEquals(
                message,
                read.changes.reduce((current, patch) => patch(current), message),
              ),
          )
        )
          continue;
        // A fresh snapshot covers earlier broadcasts, but not a reorder received during this read.
        if (this.order() === orderAtStart) this.order.set(undefined);
        this.pinItems.set(updated);
        this.pinsFresh = true;
        return;
      } finally {
        if (this.listRead === read) this.listRead = undefined;
      }
    }
  }
  apply(id: SnowflakeID, pin?: PinResponse) {
    if (!this.accessible() || this.removedPins.has(id)) return;
    if (!pin) {
      this.removedPins.add(id);
      this.pinItems.update((pins) => pins.filter((existing) => existing.id !== id));
      return;
    }
    const next = this.reconcile(this.pinForViewer(pin));
    const update: PinPatch = (pins) => (pins.some((existing) => existing.id === id) ? pins : [next, ...pins]);
    this.listRead?.patches.push(update);
    const current = this.pinItems();
    const updated = update(current);
    if (updated !== current) {
      this.lastAddedId.set(id);
      this.pinItems.set(updated);
    }
  }
  applyOrder(order: PinOrderPayload) {
    if (this.accessible()) this.order.set(order);
  }
  async reorder(pinIds: SnowflakeID[]) {
    const epoch = this.pinEpoch();
    const orderAtStart = this.order();
    const params = { chatId: this.chatId, pinIds };
    const order = await this.response(
      this.threadId
        ? this.pinsApi.reorderForThread({ ...params, threadRootId: this.threadId })
        : this.pinsApi.reorder(params),
    );
    // The sender receives the same ordered broadcasts as everyone else.
    // Don't replay an older acknowledgement over a later broadcast.
    if (epoch === this.pinEpoch() && this.order() === orderAtStart) this.applyOrder(order);
  }
  receiveChange(event: MessageChange) {
    if (!this.accessible()) return;
    if (event.payload.chatId !== this.chatId) return;
    const update = messageChangePatch(event);
    const ids = recalledMessageIds(event);
    if (
      event.type === ServerWsMessageType.messagesBulkDeleted ||
      (event.type === ServerWsMessageType.messageUpdated && event.restoreToTimeline)
    ) {
      // A recalled root can disappear or become reachable again during the read.
      this.listRead?.patches.push((pins) => patchPinnedMessages(pins, update));
    } else if (ids && this.listRead) {
      const recalls = new Set(ids);
      this.listRead.patches.push((pins) =>
        patchPinnedMessages(pins, (message) =>
          recalls.has(message.id) && !message.isDeleted
            ? redactDeletedMessage(message)
            : redactRecalledCitations(message, recalls),
        ),
      );
    } else if (event.type === ServerWsMessageType.messageUpdated && !event.payload.isDeleted) {
      const id = event.payload.id;
      this.listRead?.changes.push(update);
      for (const creation of this.creations) if (affectedByEdit(creation.message, id)) creation.needsRefresh = true;
    } else if (event.type === ServerWsMessageType.reactionUpdated) {
      const id = event.payload.messageId;
      this.listRead?.changes.push(update);
      for (const creation of this.creations) if (creation.message.id === id) creation.needsRefresh = true;
    }
    this.pinItems.update((pins) => patchPinnedMessages(pins, update));
  }
  private pinForViewer(pin: PinResponse): PinResponse {
    const uid = this.accountUid();
    if (uid === pin.pinnedBy || !pin.message.reactions.length) return pin;
    // The broadcast carries the pin creator's selection. A truncated sample can prove
    // membership but can only prove absence if it contains everyone who reacted.
    const reactions = pin.message.reactions.map((reaction) => {
      const { reactors, count } = reaction;
      const reactedByMe = reactors?.some((reactor) => reactor.uid === uid)
        ? true
        : reactors?.length === count
          ? false
          : undefined;
      return { ...reaction, reactedByMe };
    });
    return { ...pin, message: { ...pin.message, reactions } };
  }
  private reconcile(pin: PinResponse): PinResponse {
    const message = this.realtime.redactKnownRecalls(pin.message);
    return message === pin.message ? pin : { ...pin, message };
  }
  private response<T>(request: Observable<T>) {
    return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroyRef)));
  }
  async remove(pin: PinResponse) {
    const params = { chatId: this.chatId, pinId: pin.id };
    await this.response(
      this.threadId
        ? this.pinsApi.deleteForThread({ ...params, threadRootId: this.threadId })
        : this.pinsApi.delete(params),
    );
    this.realtime.acceptPin({
      type: this.threadId ? ServerWsMessageType.threadPinRemoved : ServerWsMessageType.pinRemoved,
      payload: { ...params, threadRootId: this.threadId, messageId: pin.message.id },
    });
  }
  async set(message: MessageResponse, pinned: boolean) {
    await this.ensure();
    if (!this.accessible()) return;
    const existing = this.get(message.id);
    if (pinned === !!existing) return;
    if (existing) return this.remove(existing);

    const epoch = this.pinEpoch();
    const revision = this.listRevision;
    const creation: PinCreation = { message, needsRefresh: false };
    this.creations.add(creation);
    try {
      const pin = await this.response(
        this.threadId
          ? this.pinsApi.createForThread({ chatId: this.chatId, threadRootId: this.threadId, messageId: message.id })
          : this.pinsApi.create({ chatId: this.chatId, messageId: message.id }),
      );
      if (epoch !== this.pinEpoch() || !this.accessible() || this.removedPins.has(pin.id)) return;
      if (this.items().some((current) => current.id === pin.id)) return;
      if (revision !== this.listRevision || creation.needsRefresh) {
        this.invalidate();
        await this.ensure().catch(() => {});
        return;
      }
      this.realtime.acceptPin({
        type: this.threadId ? ServerWsMessageType.threadPinAdded : ServerWsMessageType.pinAdded,
        payload: { chatId: this.chatId, threadRootId: this.threadId, messageId: message.id, pinId: pin.id, pin },
      });
    } finally {
      this.creations.delete(creation);
    }
  }
}
