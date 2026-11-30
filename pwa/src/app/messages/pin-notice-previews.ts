import { computed, inject, Service, untracked } from '@angular/core';
import {
  catchError,
  defer,
  EMPTY,
  filter,
  finalize,
  map,
  merge,
  of,
  shareReplay,
  startWith,
  switchMap,
  take,
  type Observable,
} from 'rxjs';
import {
  ServerWsMessageType,
  type MessagePreview,
  type MessageResponse,
  type SnowflakeID,
} from '../../generated/models';
import { RpcApi } from '../../generated/rpc-api';
import { Connection, ResyncReason } from '../api/connection';
import { RpcError, RpcErrorCode } from '../api/rpc-error';
import { ChatStore } from '../chats/chat-store';
import { SessionStore } from '../session/session-store';
import { recalledMessageIds, toMessagePreview } from './message-change';
import { MessageSync } from './message-sync';
import { isMembershipMessage } from './system-message';

const unavailableCodes = [RpcErrorCode.Unauthorized, RpcErrorCode.Forbidden, RpcErrorCode.Gone, RpcErrorCode.NotFound];

@Service()
export class PinNoticePreviews {
  private readonly api = inject(RpcApi);
  private readonly connection = inject(Connection);
  private readonly session = inject(SessionStore);
  private readonly chats = inject(ChatStore);
  private readonly sync = inject(MessageSync);
  private readonly uid = computed(() => this.session.user()?.uid);
  private readonly active = new Map<string, Observable<MessagePreview | undefined>>();

  watch(chatId: SnowflakeID, messageId: SnowflakeID, threadId?: SnowflakeID, snapshot = false) {
    const uid = this.uid();
    // Only a change to this scope's access should restart a live preview.
    const accessible = computed(() => this.chats.isAccessible(chatId, threadId));
    // Recent-message records retain their first authorized result for the duration of the preview.
    if (uid == null || !(snapshot ? untracked(accessible) : accessible())) return;
    const key = [uid, chatId, messageId, threadId].join('/');
    const result = defer(() => {
      let target = this.active.get(key);
      if (!target) {
        target = this.observe(chatId, messageId, threadId, uid).pipe(
          finalize(() => this.active.delete(key)),
          shareReplay({ bufferSize: 1, refCount: true }),
        );
        this.active.set(key, target);
      }
      return target;
    });
    return snapshot ? result.pipe(take(1)) : result;
  }

  private observe(chatId: SnowflakeID, messageId: SnowflakeID, threadId: SnowflakeID | undefined, uid: number) {
    const changes = this.connection.changes$.pipe(
      filter((event) => event.payload.chatId === chatId),
      filter(
        (event) =>
          (event.type === ServerWsMessageType.messageUpdated && event.payload.id === messageId) ||
          recalledMessageIds(event)?.includes(messageId) === true,
      ),
      map((event) => (event.type === ServerWsMessageType.messageUpdated ? event.payload : undefined)),
    );
    const reads = merge(
      this.connection.resync$.pipe(filter((reason) => reason === ResyncReason.Connected)),
      this.sync.resets$.pipe(filter((reset) => reset.chatId === chatId)),
    ).pipe(map(() => 'read' as const));
    const read = defer(() => this.api.messages.get({ chatId, messageId })).pipe(
      catchError((error: unknown) => {
        // On a temporary connection error, keep any already-visible preview until resync.
        if (error instanceof RpcError && unavailableCodes.includes(error.code)) return of(undefined);
        return EMPTY;
      }),
    );
    return merge(reads, changes).pipe(
      startWith('read' as const),
      // An edit or recall supersedes any in-flight read for this target.
      switchMap((action) => (action === 'read' ? read : of(action))),
      map((message: MessageResponse | undefined) => {
        if (uid !== this.uid() || !this.chats.isAccessible(chatId, threadId)) return;
        if (!message || message.chatId !== chatId || message.id !== messageId || isMembershipMessage(message)) return;
        if (threadId != null && message.id !== threadId && message.replyRootId !== threadId) return;
        const current = this.connection.redactKnownRecalls(message);
        return current.isDeleted ? undefined : toMessagePreview(current);
      }),
    );
  }
}
