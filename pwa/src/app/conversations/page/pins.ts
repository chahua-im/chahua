import { computed, inject, linkedSignal } from '@angular/core';
import { type PinResponse } from '../../../generated/models';
import { decodeId, type SnowflakeID } from '../../api/snowflake-id';
import { ChatStore } from '../../chats/chat-store';
import { isVisibleMessage } from '../../messages/message-visibility';
import { ConversationTargetKind } from '../conversation-navigation';
import { LoadResult } from '../conversation-store';
import { type ConversationHistory } from './history';
import { type ConversationPosition, NavigationOrigin } from './position';
import { type ConversationScope } from './scope';

/** Visible pins and the pin currently shown above the timeline. */
export class ConversationPins {
  private readonly chatInfo = inject(ChatStore);

  readonly pins = computed(() => this.chatInfo.pins(this.scope.id(), this.scope.threadId()));
  readonly visiblePins = linkedSignal({
    source: () => ({
      entry: this.scope.entryKey(),
      accessible: this.scope.accessible(),
      idle: this.positioning.scrolling.idle(),
      pinPurgeGeneration: this.pins().pinPurgeGeneration(),
      pins: this.pins()
        .items()
        .filter((pin) => isVisibleMessage(pin.message))
        .sort((a, b) => b.message.id - a.message.id),
    }),
    computation: ({ entry, accessible, idle, pins, pinPurgeGeneration }, previous): PinResponse[] =>
      // An access fence takes precedence over scroll-time visibility deferral.
      !accessible
        ? []
        : !previous ||
            entry !== previous.source.entry ||
            pinPurgeGeneration !== previous.source.pinPurgeGeneration ||
            idle ||
            !!pins.length === !!previous.value.length
          ? pins
          : previous.value,
  });
  private readonly selectedPinId = linkedSignal({
    source: this.visiblePins,
    computation: (pins, previous): SnowflakeID | undefined =>
      pins.find((pin) => pin.id === previous?.value)?.id ?? pins[0]?.id,
  });
  readonly selectedPin = computed(() => this.visiblePins().find((pin) => pin.id === this.selectedPinId()));
  readonly selectedPinIndex = computed(() => this.visiblePins().findIndex((pin) => pin.id === this.selectedPinId()));
  readonly loadResult = linkedSignal({
    source: () => this.scope.entryKey(),
    computation: (): LoadResult | undefined => undefined,
  });
  readonly pinsFailed = computed(() => this.loadResult() === LoadResult.Failed);
  // Pin IDs follow creation order even when an old message is pinned.
  readonly latestPinId = computed(() => {
    let latest: SnowflakeID | undefined;
    for (const pin of this.visiblePins()) {
      if (latest == null || pin.id > latest) latest = pin.id;
    }
    return latest;
  });

  selectPin(id: SnowflakeID) {
    this.selectedPinId.set(id);
  }

  constructor(
    private readonly scope: ConversationScope,
    private readonly positioning: ConversationPosition,
    private readonly history: ConversationHistory,
  ) {}

  async loadPins() {
    const entry = this.scope.entryKey();
    try {
      await this.pins().ensure();
      if (this.scope.isCurrent(entry)) this.loadResult.set(LoadResult.Success);
    } catch {
      if (this.scope.isCurrent(entry)) this.loadResult.set(LoadResult.Failed);
    }
  }

  async locatePin() {
    const pin = this.selectedPin();
    if (!pin || this.positioning.explicitNavigation()) return;
    const entry = this.scope.entryKey();
    const reached = await this.history.goTo({
      type: ConversationTargetKind.Message,
      messageId: pin.message.id,
      origin: NavigationOrigin.Pinned,
    });
    if (reached !== LoadResult.Success || !this.scope.isCurrent(entry)) return;
    const pins = this.visiblePins();
    const index = pins.findIndex((item) => item.id === pin.id);
    this.selectedPinId.set(pins[(index + 1) % pins.length]?.id);
  }

  readonly pinsHref = computed(
    () =>
      `/chats/chat/${decodeId(this.scope.id())}${this.scope.threadId() ? `/thread/${decodeId(this.scope.threadId()!)}` : ''}/pins`,
  );
  readonly pinnedJumpId = computed(() => {
    const target = this.positioning.loadingNavigation();
    return target?.type === ConversationTargetKind.Message && target.origin === NavigationOrigin.Pinned
      ? target.messageId
      : undefined;
  });
}
