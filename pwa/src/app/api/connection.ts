import { DestroyRef, inject, Service } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter, map, Subject, type Subscription } from 'rxjs';
import { rpcEvents, rpcMethods, rpcSchemas } from '../../generated/rpc-codecs';
import type { MessagePreview, MessageResponse, ServerWsMessage } from '../../generated/models';
import { ServerWsMessageType } from '../../generated/models';
import {
  isMessageChange,
  redactDeletedMessage,
  redactRecalledCitations,
  redactRecalledPreview,
  type MessageChange,
  type PinChange,
} from '../messages/message-change';
import { MessageSync } from '../messages/message-sync';
import { decodeJsonIds, encodeJsonIds } from './json-ids';
import { RpcConnectionState, RpcTransport, type RpcNotification } from './rpc-transport';
import type { SnowflakeID } from './snowflake-id';
import { RpcError, RpcErrorCode, RpcTransportError } from './rpc-error';

interface WatchRequest {
  wire: object;
  onError?: (error: unknown) => void;
  delay: number;
  timer?: ReturnType<typeof setTimeout>;
  subscription?: Subscription;
}

export enum ResyncReason {
  Connected,
  Foreground,
}

@Service()
export class Connection {
  private readonly destroy = inject(DestroyRef);
  private readonly transport = inject(RpcTransport);
  readonly state = this.transport.state;
  readonly unreadSync = this.transport.unreadSyncActive;
  // Watches must observe a replacement socket even when both renders see an authenticated session.
  connected() {
    return this.state() === RpcConnectionState.Authenticated;
  }
  readonly failure = this.transport.failure;

  readonly browserOnline = this.transport.browserOnline;
  readonly checkingConnection = this.transport.checkingConnection;
  private readonly sync = inject(MessageSync);
  private readonly resync = new Subject<ResyncReason>();
  private readonly events = new Subject<ServerWsMessage>();
  readonly events$ = this.events.asObservable();
  readonly messages$ = this.events$.pipe(
    filter((event) => event.type === ServerWsMessageType.message),
    map((event) => event.payload),
  );
  readonly changes$ = this.events$.pipe(filter(isMessageChange));
  readonly resync$ = this.resync.asObservable();
  private readonly acceptedIds = new Set<SnowflakeID>();
  /** True once a completed deletion event has been delivered for list reconciliation. */
  private readonly recalledIds = new Map<SnowflakeID, boolean>();
  private presenceWatch?: WatchRequest;

  /** RPC confirmations and their notification echoes share one delivery path. */
  accept(message: MessageResponse) {
    if (message.isDeleted || this.recalledIds.has(message.id) || this.acceptedIds.has(message.id)) return;
    this.acceptedIds.add(message.id);
    if (this.acceptedIds.size > 256) this.acceptedIds.delete(this.acceptedIds.values().next().value!);
    this.events.next({ type: ServerWsMessageType.message, payload: this.redactKnownRecalls(message) });
  }

  acceptPin(event: PinChange) {
    this.events.next(event);
  }

  acceptChange(event: MessageChange) {
    switch (event.type) {
      case ServerWsMessageType.messageUpdated: {
        // An edit RPC or a hydrated preview may arrive after the recall notification.
        if (event.payload.isDeleted) this.recordRecalls([event.payload.id], false);
        else if (this.recalledIds.has(event.payload.id)) return;
        const payload = this.redactKnownRecalls(event.payload);
        this.events.next(payload === event.payload ? event : { ...event, payload });
        return;
      }
      case ServerWsMessageType.messageDeleted:
        // The delete RPC acknowledges the operation and the local snapshot can predate a sync update.
        if (event.fromRecallRpc && this.recalledIds.has(event.payload.id)) return;
        if (this.recordRecalls([event.payload.id], true)) event = { ...event, recallEcho: true };
        break;
      case ServerWsMessageType.messagesBulkDeleted:
        if (this.recordRecalls(event.payload.messageIds, event.payload.complete !== false))
          event = { ...event, recallEcho: true };
        break;
    }
    this.events.next(event);
  }

  private recordRecalls(ids: readonly SnowflakeID[], complete: boolean) {
    let repeated = complete && ids.length > 0;
    for (const id of ids) {
      if (this.recalledIds.get(id)) continue;
      this.recalledIds.set(id, complete);
      repeated = false;
    }
    return repeated;
  }

  redactKnownRecallPreview(preview: MessagePreview | undefined) {
    return redactRecalledPreview(preview, this.recalledIds);
  }

  /** Redact recalls already delivered to this connection from an incoming snapshot. */
  redactKnownRecalls(message: MessageResponse): MessageResponse {
    if (!message.isDeleted && this.recalledIds.has(message.id)) return redactDeletedMessage(message);
    return redactRecalledCitations(message, this.recalledIds);
  }

  /** Replaces this connection's server-side presence watch scope when authenticated. */
  watchPresence(
    requestId: number,
    userIds: readonly number[],
    chatIds: readonly SnowflakeID[],
    onError?: (error: unknown) => void,
  ) {
    this.clearPresenceWatch();
    if (!this.connected()) return;
    const wire = decodeJsonIds(
      { requestId, userIds, chatIds },
      rpcMethods['presence.watch'].params,
      rpcSchemas,
    ) as object;
    const request: WatchRequest = { wire, onError, delay: 1_000 };
    this.presenceWatch = request;
    this.sendPresenceWatch(request);
  }

  /** Clears delivery state when SessionStore changes the authenticated account. */
  reset() {
    this.acceptedIds.clear();
    this.recalledIds.clear();
    this.clearPresenceWatch();
    this.sync.reset();
  }

  constructor() {
    this.transport.notifications$
      .pipe(takeUntilDestroyed(this.destroy))
      .subscribe((notification) => this.receive(notification));
    let authenticated = false;
    this.transport.state$.pipe(takeUntilDestroyed(this.destroy)).subscribe((state) => {
      const connected = state === RpcConnectionState.Authenticated;
      if (!connected) {
        this.clearPresenceWatch();
        this.sync.disconnect();
      } else if (!authenticated) {
        this.sync.connect(this.transport.authenticatedUid());
        this.resync.next(ResyncReason.Connected);
      }
      authenticated = connected;
    });
    this.transport.foreground$.pipe(takeUntilDestroyed(this.destroy)).subscribe(() => {
      this.sync.discovery.refreshTime();
      if (this.connected()) this.resync.next(ResyncReason.Foreground);
    });
    this.destroy.onDestroy(() => {
      this.clearPresenceWatch();
      this.sync.disconnect();
    });
  }

  private clearPresenceWatch() {
    const request = this.presenceWatch;
    this.presenceWatch = undefined;
    clearTimeout(request?.timer);
    request?.subscription?.unsubscribe();
  }

  private sendPresenceWatch(request: WatchRequest) {
    request.subscription = this.transport.call<void>('presence.watch', request.wire).subscribe({
      error: (error: unknown) => {
        if (this.presenceWatch !== request) return;
        request.onError?.(error);
        const retryable =
          (error instanceof RpcTransportError && error.kind !== 'protocol') ||
          (error instanceof RpcError &&
            [
              RpcErrorCode.Internal,
              RpcErrorCode.DispatcherInternal,
              RpcErrorCode.Unavailable,
              RpcErrorCode.Overloaded,
            ].includes(error.code));
        if (!retryable || !this.connected() || this.presenceWatch !== request) return;
        request.timer = setTimeout(() => this.sendPresenceWatch(request), request.delay);
        request.delay = Math.min(request.delay * 2, 30_000);
      },
    });
  }

  private receive(notification: RpcNotification) {
    if (!notification.method.startsWith('events.')) return;
    const codec = rpcEvents[notification.method as keyof typeof rpcEvents];
    const type = notification.method.slice('events.'.length);
    if (!codec || !Object.values(ServerWsMessageType).includes(type as ServerWsMessageType)) return;
    const event = {
      type: type as ServerWsMessageType,
      payload: encodeJsonIds(notification.params, codec, rpcSchemas),
    } as unknown as ServerWsMessage;
    if (this.sync.receive(event, this)) return;
    if (event.type === ServerWsMessageType.message) this.accept(event.payload);
    else if (isMessageChange(event)) this.acceptChange(event);
    else this.events.next(event);
  }
}
