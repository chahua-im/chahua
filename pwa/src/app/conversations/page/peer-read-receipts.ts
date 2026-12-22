import { computed, DestroyRef, effect, inject, linkedSignal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom, forkJoin, of } from 'rxjs';
import { GroupKind, type ReadReceiptChangedPayload } from '../../../generated/models';
import { Connection } from '../../api/connection';
import { type SnowflakeID } from '../../api/snowflake-id';
import { ChatStore } from '../../chats/chat-store';
import { type MessageContent } from '../../messages/message/message';
import { SessionStore } from '../../session/session-store';
import { type ConversationScope } from './scope';

/** Peer receipts for the conversation and, in a DM thread, its parent. */
export class PeerReadReceipts {
  private readonly session = inject(SessionStore);
  private readonly chatInfo = inject(ChatStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly realtime = inject(Connection);

  private readonly receiptScope = computed(() => {
    const chat = this.chatInfo.get(this.scope.id());
    const uid = this.session.user()?.uid;
    if (chat?.kind !== GroupKind.dm || uid == null || !this.scope.accessible()) return undefined;
    return { chatId: this.scope.id(), threadId: this.scope.threadId(), uid };
  });
  private readonly receiptScopeKey = computed(() => {
    const scope = this.receiptScope();
    return scope && `${scope.chatId}:${scope.threadId ?? ''}:${scope.uid}`;
  });
  private readonly readReceiptId = linkedSignal({
    source: this.receiptScopeKey,
    computation: (): SnowflakeID | undefined => undefined,
  });
  private readonly rootReadReceiptId = linkedSignal({
    source: this.receiptScopeKey,
    computation: (): SnowflakeID | undefined => undefined,
  });
  private readonly receiptFresh = linkedSignal({ source: this.receiptScopeKey, computation: () => 0 });
  private readonly receiptRevisions = linkedSignal({
    source: this.receiptScopeKey,
    computation: (): { scope?: bigint; root?: bigint } => ({}),
  });
  private receiptRequestVersion = 0;
  private receiptRequest?: { key: string; again: number };
  readonly isReadByPeer = (message: MessageContent) => {
    const threadId = this.scope.threadId();
    const receipt =
      threadId && message.id === threadId && message.replyRootId == null
        ? this.rootReadReceiptId()
        : (message.replyRootId ?? undefined) === threadId
          ? this.readReceiptId()
          : undefined;
    return !!receipt && !!message.id && message.id <= receipt;
  };

  constructor(private readonly scope: ConversationScope) {
    this.chatInfo.receiptPrivacyChanges$.pipe(takeUntilDestroyed()).subscribe((peerUid) => {
      if (peerUid == null || peerUid === this.scope.peerUid()) this.invalidateReadReceipt(true);
    });
    effect(() => {
      if (!this.realtime.connected()) untracked(() => this.clearPeerReads());
    });
    effect(() => {
      if (!this.receiptScopeKey() || !this.scope.active()) {
        this.receiptRequestVersion++;
        this.receiptRequest = undefined;
        return;
      }
      untracked(() => this.invalidateReadReceipt());
    });
  }

  changed(payload: ReadReceiptChangedPayload) {
    const { readerUid, threadRootId, privacyChanged, peerLastReadMessageId, personalRevision } = payload;
    if (privacyChanged || readerUid == null) void this.refreshReadReceipt(privacyChanged === true, true);
    else if (readerUid !== this.session.user()?.uid) {
      const mask =
        (threadRootId ?? undefined) === this.scope.threadId()
          ? 1
          : threadRootId == null && this.scope.threadId()
            ? 2
            : 0;
      if (mask && peerLastReadMessageId != null && personalRevision != null)
        this.receivePeerRead(mask, peerLastReadMessageId, personalRevision);
      else if (mask) void this.refreshReadReceipt(false, true, mask);
    }
  }

  retryMissing() {
    const missing = 3 & ~this.receiptFresh();
    if (missing) void this.refreshReadReceipt(false, false, missing);
  }

  private async refreshReadReceipt(clear = false, changed = false, mask = 3) {
    const scope = this.receiptScope();
    const key = this.receiptScopeKey();
    if (!clear && key && this.receiptRequest?.key === key) {
      if (changed) this.receiptRequest.again |= mask;
      return;
    }
    if (clear) this.clearPeerReads();
    const version = ++this.receiptRequestVersion;
    if (!scope || !this.scope.active() || !key) return;
    const request = { key, again: mask };
    this.receiptRequest = request;
    try {
      do {
        const requested = request.again;
        request.again = 0;
        this.receiptFresh.update((fresh) => fresh & ~requested);
        const listVersion = this.chatInfo.snapshot();
        const revisions = this.receiptRevisions();
        const receipts = await firstValueFrom(
          forkJoin({
            scope: requested & 1 ? this.chatInfo.getPeerRead(scope.chatId, scope.threadId) : of(undefined),
            root: requested & 2 && scope.threadId ? this.chatInfo.getPeerRead(scope.chatId) : of(undefined),
          }).pipe(takeUntilDestroyed(this.destroyRef)),
        );
        const current = this.receiptScope();
        if (
          version === this.receiptRequestVersion &&
          current &&
          current.chatId === scope.chatId &&
          current.threadId === scope.threadId &&
          current.uid === scope.uid &&
          this.scope.active() &&
          !this.destroyRef.destroyed
        ) {
          const latest = this.receiptRevisions();
          if (receipts.scope && revisions.scope === latest.scope) {
            this.readReceiptId.set(receipts.scope.lastReadMessageId);
            this.chatInfo.acceptPeerRead(scope.chatId, scope.threadId, receipts.scope.lastReadMessageId, listVersion);
          }
          if (receipts.root && revisions.root === latest.root) {
            this.rootReadReceiptId.set(receipts.root.lastReadMessageId);
            this.chatInfo.acceptPeerRead(scope.chatId, undefined, receipts.root.lastReadMessageId, listVersion);
          }
          this.receiptFresh.update((fresh) => fresh | requested);
        }
      } while (
        request.again &&
        this.receiptRequest === request &&
        this.scope.active() &&
        key === this.receiptScopeKey()
      );
    } catch {
      // A failed refresh preserves a known authorized receipt; a privacy invalidation already cleared it.
    } finally {
      if (this.receiptRequest === request) this.receiptRequest = undefined;
    }
  }

  invalidateReadReceipt(privacyChanged = false) {
    void this.refreshReadReceipt(privacyChanged);
  }

  clearPeerReads() {
    this.receiptRequestVersion++;
    this.receiptRequest = undefined;
    this.receiptFresh.set(0);
    this.readReceiptId.set(undefined);
    this.rootReadReceiptId.set(undefined);
  }

  private receivePeerRead(mask: number, messageId: SnowflakeID, revision: string) {
    if (!this.receiptScope()) return;
    const key = mask === 1 ? 'scope' : 'root';
    const revisions = this.receiptRevisions();
    const previous = revisions[key];
    const next = BigInt(revision);
    if (previous != null && next <= previous) return;
    this.receiptRevisions.set({ ...revisions, [key]: next });
    (mask === 1 ? this.readReceiptId : this.rootReadReceiptId).set(messageId);
    this.receiptFresh.update((fresh) => fresh | mask);
  }
}
