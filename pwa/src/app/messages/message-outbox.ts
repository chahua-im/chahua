import {
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  Service,
  signal,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter, firstValueFrom, from, fromEvent, merge, Subject, takeUntil, timeout, type Observable } from 'rxjs';
import { ToastController } from '@ionic/angular';
import { TranslocoService } from '@jsverse/transloco';
import { rpcSchemas } from '../../generated/rpc-codecs';
import { RpcApi } from '../../generated/rpc-api';
import {
  LinkPreviewStatus,
  LinkPreviewInputStatus,
  MessageType,
  type SpeakingMode,
  ServerWsMessageType,
  type CreateMessageBody,
  type MessageResponse,
} from '../../generated/models';
import { encodeJsonIds } from '../api/json-ids';
import { Connection } from '../api/connection';
import { isGroupChatWriteRestrictedError, RpcError, RpcErrorCode, RpcTransportError } from '../api/rpc-error';
import { ChatStore } from '../chats/chat-store';
import { speakingErrorMode } from '../chats/speaking';
import type { SnowflakeID } from '../api/snowflake-id';
import { SessionStore } from '../session/session-store';
import type { Composition } from './message-composer/message-composer';
import { recallConfirmation, recalledMessageIds, redactDeletedMessage, redactRecalledReply } from './message-change';
import {
  OUTBOX_LIFETIME,
  OutboxRecord,
  OutboxStorage,
  type SavedOutgoing,
  type SavedSubmission,
} from '../storage/outbox-storage';
import { MediaReveals } from './media-reveals';
import { MessageDelivery } from './message-delivery';
import type { MessageContent } from './message/message';
import { uploadFailureReason } from './upload-error';
import { UploadStatus, type AttachmentUpload } from './upload';

const REQUEST_TIMEOUT = 30_000;

export interface OutgoingMessage {
  readonly clientGeneratedId: string;
  readonly chatId: SnowflakeID;
  readonly editId?: SnowflakeID;
  readonly threadId?: SnowflakeID;
  readonly message: Signal<MessageContent>;
  readonly uploads: readonly AttachmentUpload[];
  readonly delivery: Signal<MessageDelivery>;
  readonly confirmed: WritableSignal<MessageResponse | undefined>;
  readonly published: WritableSignal<boolean>;
  readonly cancelled: Signal<boolean>;
  readonly saveFailed?: Signal<boolean>;
  readonly recallSaveFailed?: Signal<boolean>;
  readonly body: CreateMessageBody;
  readonly speakingRestriction?: WritableSignal<SpeakingMode | undefined>;
  readonly groupChatWriteRejected?: WritableSignal<boolean>;
  saved?: Promise<boolean>;
  operation?: Promise<void>;
  disposed: boolean;
}

interface Submission extends SavedSubmission {
  uploads: readonly AttachmentUpload[];
}
interface Intent extends Submission {
  spoilered?: Composition['spoilered'];
  local: MessageContent;
}
enum RecallState {
  None,
  Saving,
  SaveFailed,
  Pending,
  Refused,
  Deleted,
}

interface Task {
  intent: WritableSignal<Intent>;
  acknowledged: WritableSignal<number>;
  recall: WritableSignal<RecallState>;
  owned: Set<AttachmentUpload>;
  changed: Subject<void>;
  stopped: Subject<void>;
  ready?: Submission;
  create?: Submission;
  createOutcomeUnknown?: boolean;
  patch?: Submission;
  inflight?: Submission;
  deletion?: Promise<void>;
  recallRetryable: boolean;
  unfinished: Signal<boolean>;
  saveFailed: WritableSignal<boolean>;
  failedRevision: WritableSignal<number | undefined>;
  cancelledBeforePublication?: boolean;
  checking?: boolean;
  retryable: boolean;
  reconnect?: boolean;
  retryDelay: number;
  timer?: ReturnType<typeof setTimeout>;
  record?: OutboxRecord;
  cancelWrite?: Promise<void>;
  restoredAttachments?: boolean;
  durable: WritableSignal<boolean>;
  writing?: Promise<void>;
  expiresAt?: number;
  expiry?: ReturnType<typeof setTimeout>;
  serverId?: SnowflakeID;
}

/** Owns submitted content and uploads independently of the mounted conversation. */
@Service()
export class MessageOutbox {
  private readonly api = inject(RpcApi);
  private readonly connection = inject(Connection);
  private readonly injector = inject(Injector);
  private readonly reveals = inject(MediaReveals);
  private readonly storage = inject(OutboxStorage);
  private readonly session = inject(SessionStore);
  private readonly uid = computed(() => this.session.user()?.uid);
  private readonly destroyRef = inject(DestroyRef);
  private readonly removingRecords = signal(0);
  private readonly pending = signal<OutgoingMessage[]>([]);
  private readonly tasks = new WeakMap<OutgoingMessage, Task>();
  readonly items = this.pending.asReadonly();
  readonly hasUnfinishedChanges = computed(() => this.pending().some((item) => this.tasks.get(item)!.unfinished()));
  readonly hasVolatileChanges = computed(
    () =>
      this.removingRecords() > 0 ||
      this.pending().some((item) => {
        const task = this.tasks.get(item)!;
        return task.unfinished() && (!task.durable() || !!item.uploads.length || !!item.body.attachmentIds?.length);
      }),
  );
  private readonly warnOnUnload = (event: BeforeUnloadEvent) => event.preventDefault();
  reloadAfterConfirmation() {
    window.removeEventListener('beforeunload', this.warnOnUnload);
    window.location.reload();
    // Another active editor can still veto the navigation.
    setTimeout(() => {
      if (!this.destroyRef.destroyed && this.hasVolatileChanges())
        window.addEventListener('beforeunload', this.warnOnUnload);
    });
  }
  private readonly conversations = new Set<{ chatId: SnowflakeID; threadId?: SnowflakeID }>();

  retainConversation(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const scope = { chatId, threadId };
    this.conversations.add(scope);
    return () => {
      this.conversations.delete(scope);
      for (const item of this.pending()) {
        if (item.chatId === chatId) this.releaseIfUnused(item);
      }
    };
  }

  private releaseIfUnused(item: OutgoingMessage) {
    const task = this.tasks.get(item)!;
    if (task.unfinished() || (!item.cancelled() && !item.published())) return;
    for (const scope of this.conversations) {
      if (scope.chatId !== item.chatId) continue;
      if (scope.threadId === item.threadId) return;
      // A topic root can also appear in the main timeline.
      if (
        item.editId &&
        (scope.threadId === item.editId || (item.confirmed()?.replyRootId ?? undefined) === scope.threadId)
      )
        return;
    }
    this.remove(item);
  }

  constructor() {
    let owner = this.uid();
    effect(() => {
      const uid = this.uid();
      if (uid !== owner) {
        owner = uid;
        this.clear();
      }
    });
    effect((onCleanup) => {
      const uid = this.uid();
      if (uid == null || !this.storage.available) return;
      const controller = new AbortController();
      const recover = () => {
        void this.storage
          .restore(uid, controller.signal, (record, saved) => {
            if (this.session.user()?.uid !== uid || this.destroyRef.destroyed) {
              void record.close(false);
              return;
            }
            this.restore(record, saved);
          })
          .catch(() => {});
      };
      recover();
      const visible = () => {
        if (!document.hidden) {
          this.pump();
          recover();
        }
      };
      document.addEventListener('visibilitychange', visible);
      onCleanup(() => {
        controller.abort();
        document.removeEventListener('visibilitychange', visible);
      });
    });
    effect((onCleanup) => {
      if (!this.hasVolatileChanges()) return;
      window.addEventListener('beforeunload', this.warnOnUnload);
      onCleanup(() => window.removeEventListener('beforeunload', this.warnOnUnload));
    });
    this.connection.messages$.pipe(takeUntilDestroyed()).subscribe((message) => {
      const item = this.pending().find((item) => !item.editId && this.matches(item, message));
      if (item) this.created(item, message, true);
    });
    this.connection.changes$.pipe(takeUntilDestroyed()).subscribe((event) => {
      const ids = recalledMessageIds(event);
      const recalled = ids && new Set(ids);
      for (const item of this.pending()) {
        if (item.chatId !== event.payload.chatId) continue;
        const confirmed = item.confirmed();
        const id = item.editId ?? confirmed?.id;
        const task = this.tasks.get(item)!;
        if (recalled) {
          if (id != null && recalled.has(id)) {
            this.markRecalled(item, task);
            this.releaseIfUnused(item);
            this.pump();
            continue;
          }
          const intent = task.intent();
          const local = redactRecalledReply(intent.local, recalled);
          if (local !== intent.local) task.intent.set({ ...intent, local });
          if (confirmed) item.confirmed.set(redactRecalledReply(confirmed, recalled));
          continue;
        }
        if (event.type === ServerWsMessageType.messageUpdated && event.payload.id === id) {
          if (task.patch && matchesBody(event.payload, task.patch.body)) {
            this.acknowledge(item, event.payload, task.patch, true);
            this.pump();
          }
          if (item.cancelled()) void this.delete(item);
        }
      }
    });
    merge(this.connection.resync$, fromEvent(window, 'online'))
      .pipe(takeUntilDestroyed())
      .subscribe(() => {
        if (!this.connection.connected()) return;
        for (const item of this.pending()) {
          const task = this.tasks.get(item)!;
          if (localRecall(task)) continue;
          const message = item.confirmed();
          if (task.serverId && !message) void this.checkPublished(item, task.serverId);
          if (message && !item.published()) void this.checkPublished(item, message.id);
          if (
            item.cancelled()
              ? !task.recallRetryable
              : task.saveFailed() || !task.retryable || this.groupChatWriteRestricted(item)
          )
            continue;
          task.reconnect = !!(item.operation || task.deletion);
          this.armRetry(item, task);
          if (item.cancelled()) void this.delete(item);
        }
        // Re-arm all eligible rows before selecting the first send in each conversation.
        this.pump();
      });
    this.destroyRef.onDestroy(() => this.clear());
  }

  private restore(record: OutboxRecord, saved: SavedOutgoing) {
    const { chatId, threadId, body, mentions } = saved;
    if (
      (saved.cancelled && !saved.frozen && !saved.serverId) ||
      (!saved.cancelled && body.messageType === MessageType.text && !body.message?.trim())
    ) {
      void record.close(true).catch(() => {});
      return;
    }
    this.add(
      chatId,
      threadId,
      {
        body,
        revision: saved.revision,
        uploads: [],
        local: {
          chatId,
          sender: this.sender()!,
          messageType: body.messageType,
          createdAt: new Date(saved.expiresAt - OUTBOX_LIFETIME).toISOString(),
          mentions,
          attachments: [],
        },
      },
      undefined,
      { record, saved },
    );
  }

  private checkpoint(item: OutgoingMessage, frozen?: SavedSubmission, cancelling = false) {
    const task = this.tasks.get(item)!;
    const record = task.record;
    if (!record || (localRecall(task) && !cancelling)) return;
    const intent = task.intent();
    const create = frozen ?? (task.createOutcomeUnknown || task.inflight || item.confirmed() ? task.create : undefined);
    task.durable.set(false);
    const writing = record.save({
      chatId: item.chatId,
      threadId: item.threadId,
      expiresAt: record.expiresAt,
      body: textFallback(intent.body),
      hadAttachments: task.restoredAttachments || !!(intent.body.attachmentIds?.length || intent.uploads.length),
      revision: intent.revision,
      mentions: intent.local.mentions,
      frozen: create && { body: textFallback(create.body), revision: create.revision },
      serverId: item.confirmed()?.id ?? task.serverId,
      cancelled: cancelling || item.cancelled(),
      failed: task.failedRevision() != null,
      retryable: task.retryable,
    });
    task.writing = writing;
    void writing.then(
      () => {
        if (task.record === record && task.writing === writing) task.durable.set(true);
      },
      () => {
        // Keep ownership and the unload guard until a later checkpoint succeeds.
      },
    );
    return writing;
  }

  private saveBeforeSend(item: OutgoingMessage, frozen?: SavedSubmission) {
    const task = this.tasks.get(item)!;
    return this.checkpoint(item, frozen)!.then(
      () => true,
      async () => {
        if (!item.disposed && !item.confirmed() && !item.cancelled() && !localRecall(task) && !task.saveFailed()) {
          task.saveFailed.set(true);
          clearTimeout(task.timer);
          void this.notice('messages.outboxSaveFailed');
          const record = task.record!;
          const writing = task.writing;
          const revision = await record.pauseAfterSaveFailure().catch(() => undefined);
          if (task.record === record && task.writing === writing && revision === task.intent().revision)
            task.durable.set(true);
        }
        return false;
      },
    );
  }

  private closeRecord(task: Task, remove: boolean) {
    const record = task.record;
    task.record = undefined;
    task.durable.set(false);
    if (!record) return;
    if (remove) this.removingRecords.update((count) => count + 1);
    const closing = record
      .close(remove)
      .catch(() => {})
      .finally(() => {
        if (remove) this.removingRecords.update((count) => count - 1);
      });
    task.writing = closing;
    return closing;
  }

  private expire(item: OutgoingMessage) {
    const expiresAt = this.tasks.get(item)!.expiresAt;
    if (expiresAt == null || Date.now() < expiresAt) return false;
    this.remove(item);
    return true;
  }

  private readonly sender = computed(() => {
    const user = this.session.user();
    return (
      user && {
        uid: user.uid,
        name: user.username,
        gender: user.gender,
        avatarUrl: user.avatarUrl,
        userGroup: user.userGroup,
      }
    );
  });

  enqueue(
    chatId: SnowflakeID,
    threadId: SnowflakeID | undefined,
    text: string,
    composition: Composition & { markRead?: false },
    replyTo?: MessageResponse,
    replyToId = replyTo?.id,
    recalledReply = false,
  ) {
    return this.add(chatId, threadId, {
      body: {
        clientGeneratedId: crypto.randomUUID(),
        messageType: composition.messageType,
        ...(composition.markRead === false ? { markRead: false } : {}),
        message: composition.messageType === MessageType.text ? text : undefined,
        attachmentIds: [...composition.attachmentIds],
        metadata: composition.metadata,
        stickerId: composition.sticker?.id,
        replyToId,
      },
      spoilered: composition.spoilered,
      uploads: [...(composition.uploads ?? [])],
      revision: 0,
      local: {
        chatId,
        sender: this.sender()!,
        createdAt: new Date().toISOString(),
        messageType: composition.messageType,
        mentions: composition.mentions,
        metadata: composition.previewMetadata,
        recalledReply: recalledReply && !replyTo ? true : undefined,
        replyToMessage: replyTo && {
          ...replyTo,
          forwardedFromName: replyTo.forwardedFrom?.sender.name,
          mentions: replyTo.mentions ?? [],
        },
        sticker: composition.sticker,
        attachments: [],
      },
    });
  }

  enqueueEdit(
    original: MessageResponse,
    threadId: SnowflakeID | undefined,
    text: string,
    composition: Composition,
  ): OutgoingMessage {
    const existing = this.pending().find((item) => this.matches(item, original));
    if (existing) {
      this.edit(existing, text, composition);
      return existing;
    }
    composition = existingUploads(composition, original);
    return this.add(
      original.chatId,
      threadId,
      {
        body: {
          clientGeneratedId: original.clientGeneratedId,
          messageType: MessageType.text,
          message: text,
          attachmentIds: [...composition.attachmentIds],
          metadata: composition.metadata,
        },
        spoilered: composition.spoilered,
        uploads: [...(composition.uploads ?? [])],
        revision: 0,
        local: {
          ...original,
          isEdited: true,
          mentions: composition.mentions,
          metadata: composition.previewMetadata ?? original.metadata,
          attachments: original.attachments.filter((attachment) => composition.attachmentIds.includes(attachment.id)),
        },
      },
      original,
    );
  }

  edit(item: OutgoingMessage, text: string, composition: Composition): OutgoingMessage {
    if (
      this.expire(item) ||
      item.cancelled() ||
      localRecall(this.tasks.get(item)!) ||
      (item.disposed && !item.confirmed())
    ) {
      const owned = this.tasks.get(item)!.owned;
      for (const upload of composition.uploads ?? []) if (!owned.has(upload)) upload.dispose();
      return item;
    }
    if (item.disposed) {
      const original = item.confirmed();
      if (original)
        return this.enqueueEdit(original, item.threadId, text, existingUploads(composition, original, true));
      return item;
    }
    const task = this.tasks.get(item)!;
    if (!item.confirmed()) {
      for (const upload of composition.uploads ?? []) if (!task.owned.has(upload)) upload.dispose();
      composition = { ...composition, attachmentIds: [...(item.body.attachmentIds ?? [])], uploads: [...item.uploads] };
    }
    const previous = task.intent();
    // Caption-only edits can supersede a pending mask edit, including an explicit clear.
    if (composition.spoilered == null && previous.spoilered) {
      const spoilered = previous.spoilered.filter((item) =>
        typeof item === 'number' ? composition.attachmentIds.includes(item) : composition.uploads?.includes(item),
      );
      composition = { ...composition, spoilered };
    }
    composition = existingUploads(composition, item.confirmed());
    const current = item.message();
    task.recall.set(RecallState.None);
    const uploads = [...(composition.uploads ?? [])];
    for (const upload of uploads) task.owned.add(upload);
    task.intent.set({
      body: {
        ...previous.body,
        message: text,
        attachmentIds: [...composition.attachmentIds],
        metadata: composition.metadata ?? previous.body.metadata,
      },
      uploads,
      spoilered: composition.spoilered,
      revision: previous.revision + 1,
      local: {
        ...current,
        isEdited: true,
        mentions: composition.mentions,
        metadata: composition.previewMetadata ?? current.metadata,
        attachments: (item.confirmed()?.attachments ?? current.attachments).filter(
          (attachment) => attachment.id != null && composition.attachmentIds.includes(attachment.id),
        ),
      },
    });
    // An attachment-only create may acquire its first recoverable caption in this edit.
    if (!item.confirmed() && !task.record && task.expiresAt && text.trim() && this.storage.available)
      task.record = this.storage.create(current.sender.uid, item.clientGeneratedId, task.expiresAt);
    task.changed.next();
    this.cleanUploads(item);
    void this.retry(item);
    return item;
  }

  async retryUpload(item: OutgoingMessage, upload: AttachmentUpload): Promise<void> {
    if (item.disposed || item.cancelled() || !item.uploads.includes(upload) || this.groupChatWriteRestricted(item))
      return;
    await upload.retry();
    if (item.disposed || item.cancelled() || !item.uploads.includes(upload)) return;
    if (item.uploads.every((attachment) => attachment.state().status !== UploadStatus.Failed)) await this.retry(item);
  }

  removeUpload(item: OutgoingMessage, upload: AttachmentUpload) {
    const original = item.confirmed();
    if (
      item.disposed ||
      item.cancelled() ||
      !original ||
      !item.uploads.includes(upload) ||
      upload.state().status !== UploadStatus.Failed
    )
      return;
    const task = this.tasks.get(item)!;
    const intent = task.intent();
    const uploads = intent.uploads.filter((attachment) => attachment !== upload);
    let attachmentIds = intent.body.attachmentIds ?? [];
    let spoilered = intent.spoilered?.filter((item) => item !== upload);
    let text = intent.body.message ?? '';
    let mentions = intent.local.mentions;
    if (!uploads.length && !attachmentIds.length && !text.trim()) {
      text = original.message ?? '';
      attachmentIds = original.attachments.map((attachment) => attachment.id);
      mentions = original.mentions;
      spoilered = original.attachments.filter((item) => item.spoilered).map((item) => item.id);
    }
    if (
      !task.inflight &&
      (!task.patch || task.patch.revision <= task.acknowledged()) &&
      !uploads.length &&
      !intent.body.metadata &&
      (original.message ?? '') === text &&
      original.attachments.length === attachmentIds.length &&
      original.attachments.every(
        (attachment) =>
          attachmentIds.includes(attachment.id) &&
          (spoilered == null || !!attachment.spoilered === spoilered.includes(attachment.id)),
      )
    ) {
      // Only discard a no-op when no older request can still change the server copy.
      this.remove(item);
      return;
    }
    this.edit(item, text, {
      messageType: intent.body.messageType,
      attachmentIds,
      spoilered,
      uploads,
      mentions,
      metadata: intent.body.metadata,
      previewMetadata: intent.local.metadata,
    });
  }

  /** Batch recall keeps the row and uploads until publication and a successful DELETE. */
  waitForPublication(item: OutgoingMessage): Promise<MessageResponse> {
    if (item.published()) return Promise.resolve(item.confirmed()!);
    return this.request(
      item,
      this.connection.messages$.pipe(
        filter((message) => this.matches(item, message)),
        takeUntil(this.tasks.get(item)!.changed),
      ),
    );
  }

  cancel(item: OutgoingMessage): Promise<void> {
    const task = this.tasks.get(item)!;
    if (this.expire(item) || (!localRecall(task) && this.groupChatWriteRestricted(item))) return Promise.resolve();
    if (task.recall() === RecallState.Deleted) return Promise.resolve();
    if (item.disposed) {
      const original = item.confirmed();
      if (!original) return Promise.resolve();
      const existing = this.pending().find((candidate) => this.matches(candidate, original));
      if (existing) return this.cancel(existing);
      // A menu may outlive range handoff. Restore only its tombstone, never its create operation.
      item.disposed = false;
      this.pending.update((items) => [...items, item]);
    }
    if (task.cancelWrite) return task.cancelWrite;
    if (task.record && task.recall() !== RecallState.Pending) {
      // Commit the cancellation before dropping the row or releasing its Web Lock.
      task.recall.set(RecallState.Saving);
      clearTimeout(task.timer);
      task.changed.next();
      const saving = this.checkpoint(item, undefined, true)!;
      task.cancelWrite = saving
        .then(
          async () => {
            if (!item.disposed && task.recall() === RecallState.Saving) await this.finishCancel(item, task);
          },
          async () => {
            if (item.disposed || task.recall() !== RecallState.Saving) return;
            task.recall.set(RecallState.SaveFailed);
            await this.notice('messages.outboxRecallSaveFailed');
          },
        )
        .finally(() => {
          task.cancelWrite = undefined;
        });
      return task.cancelWrite;
    }
    return this.finishCancel(item, task);
  }

  private finishCancel(item: OutgoingMessage, task: Task): Promise<void> {
    if (task.recall() !== RecallState.Pending) {
      task.cancelledBeforePublication = !item.published();
      task.recall.set(RecallState.Pending);
      this.discardUnsentIntent(item, task);
    }
    task.recallRetryable = true;
    task.changed.next();
    clearTimeout(task.timer);
    this.cleanUploads(item);
    // Only keep a cancellation when a server copy exists or a create could still be acknowledged.
    if (!item.confirmed() && !task.inflight && !task.createOutcomeUnknown) this.remove(item);
    if (!item.disposed) this.checkpoint(item);
    this.pump();
    const deletion = this.delete(item);
    return task.writing ? Promise.all([task.writing.catch(() => {}), deletion]).then(() => {}) : deletion;
  }

  private add(
    chatId: SnowflakeID,
    threadId: SnowflakeID | undefined,
    initial: Intent,
    original?: MessageResponse,
    restored?: { record: OutboxRecord; saved: SavedOutgoing },
  ) {
    const intent = signal(initial);
    const acknowledged = signal(-1);
    const confirmed = signal(original);
    const published = signal(!!original);
    const recall = signal(RecallState.None);
    const cancelled = computed(
      () => recall() === RecallState.Saving || recall() === RecallState.Pending || recall() === RecallState.Deleted,
    );
    const failedRevision = signal<number | undefined>(undefined);
    const saveFailed = signal(false);
    const unfinished = computed(
      () =>
        recall() !== RecallState.Deleted &&
        (cancelled() || recall() === RecallState.SaveFailed || acknowledged() < intent().revision),
    );
    const item: OutgoingMessage = {
      clientGeneratedId: initial.body.clientGeneratedId,
      chatId,
      threadId,
      editId: original?.id,
      speakingRestriction: signal<SpeakingMode | undefined>(undefined),
      groupChatWriteRejected: signal(false),
      get body() {
        return intent().body;
      },
      get uploads() {
        return intent().uploads;
      },
      message: computed(() => {
        const latest = intent();
        const response = confirmed();
        if (response && cancelled()) return tombstone(response);
        if (response && recall() === RecallState.Refused) return response;
        // Audio's HTTP response only acknowledges transcoding; keep its blob until publication.
        if (response && published() && acknowledged() === latest.revision) return response;
        const ids = new Set(latest.local.attachments.map((attachment) => attachment.id));
        return {
          ...latest.local,
          clientGeneratedId: latest.body.clientGeneratedId,
          sender: this.sender() ?? latest.local.sender,
          id: published() ? (response?.id ?? latest.local.id) : latest.local.id,
          message: latest.body.message,
          attachments: [
            ...latest.local.attachments.map((item) =>
              latest.spoilered && item.id != null ? { ...item, spoilered: latest.spoilered.includes(item.id) } : item,
            ),
            ...localAttachments(
              latest.uploads.filter((upload) => upload.state().id == null || !ids.has(upload.state().id)),
              latest.spoilered,
            ),
          ],
        };
      }),
      confirmed,
      published,
      cancelled,
      saveFailed: saveFailed.asReadonly(),
      recallSaveFailed: computed(() => recall() === RecallState.SaveFailed),
      delivery: computed(() => {
        if (!unfinished()) return MessageDelivery.Sent;
        return saveFailed() ||
          recall() === RecallState.SaveFailed ||
          failedRevision() != null ||
          this.connection.failure() != null
          ? MessageDelivery.Failed
          : MessageDelivery.Sending;
      }),
      disposed: false,
    };
    const task: Task = {
      durable: signal(false),
      intent,
      acknowledged,
      unfinished,
      saveFailed,
      failedRevision,
      recall,
      recallRetryable: true,
      owned: new Set(initial.uploads),
      changed: new Subject(),
      stopped: new Subject(),
      retryable: true,
      retryDelay: 1_000,
    };
    this.tasks.set(item, task);
    if (restored) {
      const { record, saved } = restored;
      task.record = record;
      task.expiresAt = record.expiresAt;
      task.durable.set(true);
      task.restoredAttachments = saved.hadAttachments;
      task.create = saved.frozen && { ...saved.frozen, uploads: [] };
      if (task.create && saved.hadAttachments && !task.create.body.message?.trim() && !saved.cancelled)
        task.create.body = { ...task.create.body, message: saved.body.message };
      task.createOutcomeUnknown = !!saved.frozen;
      task.serverId = saved.serverId;
      task.retryable = saved.retryable;
      if (saved.failed && !saved.retryable) failedRevision.set(saved.revision);
      if (saved.cancelled) {
        recall.set(RecallState.Pending);
        task.cancelledBeforePublication = true;
      }
    } else if (
      !original &&
      (initial.body.messageType === MessageType.text || initial.body.messageType === MessageType.sticker)
    ) {
      task.expiresAt = Date.now() + OUTBOX_LIFETIME;
      if (this.storage.available && (initial.body.message?.trim() || initial.body.messageType === MessageType.sticker))
        task.record = this.storage.create(initial.local.sender.uid, item.clientGeneratedId, task.expiresAt);
    }
    if (task.record && !restored) item.saved = this.saveBeforeSend(item);
    if (task.expiresAt != null)
      task.expiry = setTimeout(() => this.expire(item), Math.max(0, task.expiresAt - Date.now()));

    this.pending.update((items) => [...items, item]);
    if (task.serverId && this.connection.connected()) void this.checkPublished(item, task.serverId);
    this.pump();
    return item;
  }

  retryFromBubble(item: OutgoingMessage) {
    const task = this.tasks.get(item)!;
    if (!item.confirmed() && !task.saveFailed() && !localRecall(task)) {
      for (const upload of item.uploads) {
        const error = upload.state().error;
        if (error && !error.canRetry)
          return this.notice(uploadFailureReason(upload.purpose, error.code, error.storage));
      }
    }
    return this.retry(item);
  }

  retry(item: OutgoingMessage): Promise<void> {
    if (this.expire(item) || item.disposed) return Promise.resolve();
    const task = this.tasks.get(item)!;
    if (localRecall(task)) return this.cancel(item);
    if (this.groupChatWriteRestricted(item)) return Promise.resolve();
    this.armRetry(item, task);
    task.saveFailed.set(false);
    let saving: Promise<boolean> | undefined;
    if (task.record && !item.cancelled() && !item.confirmed()) saving = this.saveBeforeSend(item);
    else this.checkpoint(item);
    if (item.cancelled()) return this.delete(item);
    if (!item.operation) this.pump();
    return item.operation ?? saving?.then(() => {}) ?? Promise.resolve();
  }

  private armRetry(item: OutgoingMessage, task: Task) {
    clearTimeout(task.timer);
    if (item.cancelled()) {
      task.recallRetryable = true;
      return;
    }
    task.retryable = true;
    item.groupChatWriteRejected?.set(false);
    if (item.operation) return;
    task.failedRevision.set(undefined);
    item.speakingRestriction?.set(undefined);
  }

  private needsSend(item: OutgoingMessage) {
    const task = this.tasks.get(item)!;
    return !item.disposed && !item.cancelled() && !localRecall(task) && task.unfinished();
  }

  private groupChatWriteRestricted(item: OutgoingMessage): boolean {
    return (
      this.session.user()?.groupChatWriteRestricted === true &&
      this.injector.get(ChatStore).groupChatWriteRestricted(item.chatId)
    );
  }

  private markGroupChatWriteRejected(item: OutgoingMessage, task: Task) {
    if (!item.cancelled()) clearTimeout(task.timer);
    task.retryable = false;
    item.groupChatWriteRejected?.set(true);
    task.failedRevision.set(task.intent().revision);
    this.checkpoint(item);
  }

  private pump() {
    const heads = new Map<string, OutgoingMessage>();
    // An attachment may become ready before a younger text POST returns. That POST keeps its slot.
    for (const item of this.pending()) {
      const task = this.tasks.get(item)!;
      if (
        !item.disposed &&
        !item.cancelled() &&
        !item.editId &&
        !item.confirmed() &&
        item.delivery() !== MessageDelivery.Failed &&
        (task.inflight || (item.operation && task.record && task.ready))
      ) {
        heads.set(`${item.chatId}/${item.threadId ?? ''}`, item);
      }
    }
    for (const item of this.pending()) {
      if (this.expire(item) || item.disposed || item.cancelled() || item.delivery() === MessageDelivery.Failed)
        continue;
      const task = this.tasks.get(item)!;
      if (task.serverId && !item.confirmed()) continue;
      if (!item.operation && this.needsSend(item) && this.groupChatWriteRestricted(item)) {
        this.markGroupChatWriteRejected(item, task);
        continue;
      }
      const intent = task.intent();
      if (this.needsSend(item) && (item.confirmed() || !task.create) && task.ready?.revision !== intent.revision) {
        if (intent.uploads.every((upload) => upload.state().status === UploadStatus.Ready)) {
          task.ready = submission(
            intent,
            intent.uploads.map((upload) => upload.state().id!),
          );
        } else if (!item.operation && item.delivery() !== MessageDelivery.Failed) {
          this.run(item, this.prepare(item));
        }
      }
      if (!this.connection.connected()) continue;
      if (!item.editId && !item.confirmed()) {
        // Uploading/failed uploads do not reserve a slot. Once ready, re-enter this same queue.
        if (!task.create && task.ready?.revision !== intent.revision) continue;
        const key = `${item.chatId}/${item.threadId ?? ''}`;
        const head = heads.get(key);
        if (head && head !== item) continue;
        heads.set(key, item);
      }
      if (!this.needsSend(item) || item.operation || item.delivery() === MessageDelivery.Failed) continue;
      this.run(item, this.send(item));
    }
  }

  private run(item: OutgoingMessage, operation: Promise<void>) {
    item.operation = operation.finally(() => {
      item.operation = undefined;
      this.cleanUploads(item);
      this.pump();
    });
  }

  private async prepare(item: OutgoingMessage) {
    const task = this.tasks.get(item)!;
    while (this.needsSend(item)) {
      const intent = task.intent();
      const ids = await firstValueFrom(
        from(
          Promise.all(
            intent.uploads.map(async (upload) => {
              const id = await upload.retry();
              if (id == null) throw new Error('Attachment upload failed');
              return id;
            }),
          ).catch(() => undefined),
        ).pipe(takeUntil(merge(task.changed, task.stopped))),
        { defaultValue: undefined },
      );
      if (!this.needsSend(item)) return;
      if (intent !== task.intent()) continue;
      if (!ids) {
        task.retryable = intent.uploads.every((upload) => upload.retryable !== false);
        task.failedRevision.set(task.intent().revision);
        this.schedule(item);
      } else {
        task.ready = submission(intent, ids);
      }
      return;
    }
  }

  private async send(item: OutgoingMessage) {
    const task = this.tasks.get(item)!;
    const submitted = (!item.confirmed() && task.create) || task.ready!;
    try {
      const id = item.editId ?? item.confirmed()?.id;
      if (task.record && id == null) {
        // Commit the exact request before it can reach the socket. An edit/cancel
        // during this write still owns an unsent create unless an earlier send was ambiguous.
        if (!(await this.saveBeforeSend(item, submitted))) return;
        if (
          item.disposed ||
          item.cancelled() ||
          localRecall(task) ||
          task.saveFailed() ||
          task.failedRevision() != null ||
          this.expire(item) ||
          !this.connection.connected() ||
          item.confirmed() ||
          this.session.user()?.uid !== task.intent().local.sender.uid ||
          (!task.createOutcomeUnknown && submitted.revision !== task.intent().revision)
        )
          return;
      }
      task.inflight = submitted;
      if (id == null) task.create = submitted;
      else task.patch = submitted;
      if (id != null) this.closeRecord(task, true);
      const response = await this.request(
        item,
        id != null
          ? this.api.messages.edit({
              chatId: item.chatId,
              messageId: id,
              message: submitted.body.message!,
              attachmentIds: submitted.body.attachmentIds,
              spoileredAttachmentIds: submitted.body.spoileredAttachmentIds,
              metadata: submitted.body.metadata,
            })
          : item.threadId != null
            ? this.api.messages.sendInThread({ chatId: item.chatId, threadId: item.threadId, ...submitted.body })
            : this.api.messages.send({ chatId: item.chatId, ...submitted.body }),
      );
      if (item.disposed) return;
      if (id == null) {
        this.created(item, response, submitted.body.messageType !== MessageType.audio);
        if (!item.cancelled() && item.published() && task.acknowledged() === submitted.revision) {
          this.connection.accept(item.confirmed()!);
        }
      } else {
        const accepted = this.acknowledge(item, response, submitted, true);
        if (accepted && task.recall() !== RecallState.Deleted) {
          this.connection.acceptChange({ type: ServerWsMessageType.messageUpdated, payload: item.confirmed()! });
        }
      }
      if (!item.cancelled()) {
        task.retryDelay = 1_000;
        task.retryable = true;
      }
    } catch (error) {
      // Replaying only the caption can find that the original attachment create already succeeded.
      if (!item.disposed && !item.confirmed() && task.restoredAttachments) {
        const existing = conflictingMessage(error);
        if (
          existing?.sender &&
          existing.clientGeneratedId === item.clientGeneratedId &&
          (existing.replyRootId ?? undefined) === item.threadId &&
          this.matches(item, existing)
        ) {
          this.created(item, existing, true);
          if (!item.cancelled()) this.connection.accept(item.confirmed()!);
          return;
        }
      }
      if (!item.disposed && !item.confirmed()) {
        // Once a reply was lost, a later refusal cannot rule out that earlier create.
        if (mayHaveCreatedMessage(error)) task.createOutcomeUnknown = true;
        else if (!task.createOutcomeUnknown) task.create = undefined;
        if (task.recall() === RecallState.Pending && !task.createOutcomeUnknown) this.remove(item);
      }
      // A recall suppresses further edits, but a dispatched edit still owns its result.
      if (item.disposed || task.recall() === RecallState.Deleted || (item.cancelled() && task.patch !== submitted))
        return;
      // A realtime acknowledgement wins over a failed RPC response; pump submits any newer edit.
      if (task.inflight && task.acknowledged() >= task.inflight.revision) return;
      if (isGroupChatWriteRestrictedError(error)) {
        this.markGroupChatWriteRejected(item, task);
        return;
      }
      // A newer edit can be submitted independently once the message has a server ID.
      if (item.confirmed() && submitted.revision < task.intent().revision) return;
      task.failedRevision.set(submitted.revision);
      item.speakingRestriction?.set(error instanceof RpcError ? speakingErrorMode(error) : undefined);
      task.retryable = task.retryable && retryable(error);
      if (!item.cancelled() && this.connection.connected()) this.schedule(item);
    } finally {
      task.inflight = undefined;
      if (!item.disposed && !item.confirmed() && !task.saveFailed()) this.checkpoint(item);
      this.cleanUploads(item);
    }
  }

  private created(item: OutgoingMessage, message: MessageResponse, published: boolean) {
    const task = this.tasks.get(item)!;
    if (item.disposed || !task.create) return;
    this.acknowledge(item, message, task.create, published);
    if (item.cancelled()) void this.delete(item);
    this.pump();
  }

  private acknowledge(item: OutgoingMessage, message: MessageResponse, submission: Submission, published: boolean) {
    const task = this.tasks.get(item)!;
    if (submission.revision < task.acknowledged() || (submission.revision === task.acknowledged() && item.published()))
      return false;
    const response = this.connection.redactKnownRecalls(message);
    if (response.isDeleted) this.markRecalled(item, task);
    else if (task.restoredAttachments && !item.confirmed() && submission.revision < task.intent().revision) {
      // A later caption edit must retain the attachments already present on the server.
      task.intent.update((intent) => ({
        ...intent,
        body: { ...intent.body, attachmentIds: response.attachments.map((a) => a.id) },
      }));
      task.ready = undefined;
    }
    // Preserve explicit reveals across the handoff from a blob URL to the server attachment.
    for (const upload of submission.uploads) {
      const attachment = response.attachments.find((item) => item.id === upload.state().id);
      if (attachment) this.reveals.confirmUpload(upload.url, response.id, attachment);
    }
    item.confirmed.set(task.recall() === RecallState.Deleted ? tombstone(response) : response);
    task.acknowledged.set(submission.revision);
    if (published) item.published.set(true);
    task.saveFailed.set(false);
    const failed = task.failedRevision();
    if (failed != null && failed <= submission.revision) task.failedRevision.set(undefined);
    if (!item.cancelled()) clearTimeout(task.timer);
    if (!task.unfinished()) {
      clearTimeout(task.expiry);
      task.expiresAt = undefined;
    }
    if (task.record) {
      if (!task.unfinished()) this.closeRecord(task, true);
      else this.checkpoint(item);
    }
    this.releaseIfUnused(item);
    return true;
  }

  private markRecalled(item: OutgoingMessage, task: Task) {
    if (task.recall() === RecallState.Deleted) return;
    clearTimeout(task.timer);
    this.closeRecord(task, true);
    task.recall.set(RecallState.Deleted);
    task.patch = undefined;
    this.discardUnsentIntent(item, task);
    const confirmed = item.confirmed();
    if (confirmed) item.confirmed.set(tombstone(confirmed));
    task.changed.next();
    this.cleanUploads(item);
  }

  private delete(item: OutgoingMessage): Promise<void> {
    if (this.expire(item)) return Promise.resolve();
    const task = this.tasks.get(item)!;
    const message = item.confirmed();
    if (task.deletion) return task.deletion;
    if (!this.connection.connected()) return Promise.resolve();
    if (
      item.disposed ||
      task.recall() !== RecallState.Pending ||
      !task.recallRetryable ||
      !message ||
      !item.published()
    )
      return Promise.resolve();
    if (this.groupChatWriteRestricted(item)) return this.rejectRecall(item);
    this.closeRecord(task, true);
    const deletion = (async () => {
      try {
        await this.request(item, this.api.messages.delete({ chatId: item.chatId, messageId: message.id }));
      } catch (error) {
        if (item.disposed || task.recall() === RecallState.Deleted) return;
        // Missing or already deleted is success. A definite refusal ends the local recall.
        if (
          !(error instanceof RpcError) ||
          (error.code !== RpcErrorCode.NotFound && error.code !== RpcErrorCode.Gone)
        ) {
          if (error instanceof RpcError && !retryable(error) && error.code !== RpcErrorCode.Unauthorized) {
            task.deletion = undefined;
            await this.rejectRecall(item);
            return;
          }
          task.recallRetryable = retryable(error);
          this.schedule(item);
          return;
        }
      }
      if (item.disposed) return;
      this.markRecalled(item, task);
      this.connection.acceptChange(recallConfirmation(message));
    })().finally(() => {
      if (task.deletion === deletion) task.deletion = undefined;
      if (!item.disposed) this.releaseIfUnused(item);
    });
    task.deletion = deletion;
    return deletion;
  }

  private async rejectRecall(item: OutgoingMessage) {
    const confirmed = item.confirmed()!;
    const task = this.tasks.get(item)!;
    this.closeRecord(task, true);
    task.recall.set(RecallState.Refused);
    if (!task.unfinished()) this.remove(item);
    else task.retryable = false; // Only an explicit retry can submit the abandoned edit again.
    // A create acknowledged after cancellation may only exist in the queue.
    if (task.cancelledBeforePublication) this.connection.accept(confirmed);
    await this.notice('messages.menu.notice.recallFailed');
  }

  private async notice(key: string) {
    const toast = await this.injector.get(ToastController).create({
      message: this.injector.get(TranslocoService).translate(key),
      duration: 3000,
    });
    await toast.present();
  }

  private schedule(item: OutgoingMessage) {
    const task = this.tasks.get(item)!;
    clearTimeout(task.timer);
    if (
      item.disposed ||
      localRecall(task) ||
      !(item.cancelled() ? task.recallRetryable : task.retryable && !task.saveFailed())
    )
      return;
    task.timer = setTimeout(() => void this.retry(item), task.reconnect ? 0 : task.retryDelay);
    task.reconnect = false;
    task.retryDelay = Math.min(task.retryDelay * 2, 30_000);
  }

  private request<T>(item: OutgoingMessage, request: Observable<T>) {
    return firstValueFrom(
      request.pipe(
        timeout(REQUEST_TIMEOUT),
        takeUntil(this.tasks.get(item)!.stopped),
        takeUntilDestroyed(this.destroyRef),
      ),
    );
  }

  private async checkPublished(item: OutgoingMessage, id: SnowflakeID) {
    const task = this.tasks.get(item)!;
    if (task.checking) return;
    task.checking = true;
    try {
      const message = await this.request(item, this.api.messages.get({ chatId: item.chatId, messageId: id }));
      if (item.disposed || item.published()) return;
      this.created(item, message, true);
      if (!item.cancelled()) this.connection.accept(message);
    } catch (error) {
      if (
        task.serverId &&
        error instanceof RpcError &&
        (error.code === RpcErrorCode.NotFound || error.code === RpcErrorCode.Gone)
      )
        this.remove(item);
      // Audio returns 404 during transcoding; retain its ACK and local playback for the next resync.
    } finally {
      task.checking = false;
    }
  }

  /** A confirmed create can leave the queue once history owns its range. */
  handoff(item: OutgoingMessage, olderCursor?: SnowflakeID): MessageResponse | undefined {
    const message = item.confirmed();
    if (item.editId || item.cancelled() || localRecall(this.tasks.get(item)!) || !item.published() || !message) return;
    if (olderCursor != null && message.id < olderCursor) {
      if (!this.needsSend(item)) this.remove(item);
      return;
    }
    return message;
  }

  /** Normal range responses also discover IDs for cancelled creates whose ACK was lost. */
  release(messages: readonly MessageResponse[]) {
    for (const item of this.pending()) {
      const message = messages.find((message) => this.matches(item, message));
      if (!message) continue;
      const task = this.tasks.get(item)!;
      const recall = task.recall();
      if (recall === RecallState.Deleted) continue;
      if (recall !== RecallState.None) {
        if (message.isDeleted) {
          this.markRecalled(item, task);
          this.releaseIfUnused(item);
          continue;
        }
        // History may confirm an edit whose RPC reply was lost during recall.
        const patch = task.patch;
        if (patch && task.failedRevision() === patch.revision && matchesBody(message, patch.body)) {
          this.acknowledge(item, message, patch, true);
          if (item.disposed) continue;
        }
      }
      if (item.cancelled() && !task.create) void this.delete(item);
      else if (item.cancelled() || (!item.confirmed() && task.record)) this.created(item, message, true);
      if (
        !localRecall(task) &&
        !item.cancelled() &&
        item.published() &&
        !this.needsSend(item) &&
        matchesBody(message, item.confirmed()!)
      ) {
        this.remove(item);
      }
    }
  }

  private matches(item: OutgoingMessage, message: MessageResponse) {
    return (
      item.chatId === message.chatId &&
      item.message().sender.uid === message.sender.uid &&
      (item.clientGeneratedId === message.clientGeneratedId || (item.editId ?? item.confirmed()?.id) === message.id)
    );
  }

  private cleanUploads(item: OutgoingMessage) {
    const task = this.tasks.get(item)!;
    const keep = new Set(
      item.cancelled() || item.disposed
        ? []
        : [
            ...item.uploads,
            ...(task.inflight?.uploads ?? []),
            ...(!item.confirmed() ? (task.create?.uploads ?? []) : []),
          ],
    );
    for (const upload of task.owned) {
      if (keep.has(upload)) continue;
      upload.dispose();
      task.owned.delete(upload);
    }
  }

  private discardUnsentIntent(item: OutgoingMessage, task: Task) {
    const intent = task.intent();
    const identity = { clientGeneratedId: item.clientGeneratedId, messageType: intent.body.messageType };
    if (task.patch !== task.inflight && (!task.retryable || task.failedRevision() !== task.patch?.revision))
      task.patch = undefined;
    const patch = task.patch;
    if (task.failedRevision() !== patch?.revision) task.failedRevision.set(undefined);
    // Keep the dispatched edit's body and revision for its reply, echo or retry.
    // A newer, unsent edit and all local attachment files can be released immediately.
    task.intent.set({
      body: patch?.body ?? identity,
      revision: patch?.revision ?? task.acknowledged(),
      uploads: [],
      local: {
        chatId: intent.local.chatId,
        sender: intent.local.sender,
        createdAt: intent.local.createdAt,
        messageType: identity.messageType,
        attachments: [],
      },
    });
    task.ready = undefined;
    if (task.create) task.create = { body: identity, revision: task.create.revision, uploads: [] };
    if (task.inflight) task.inflight.uploads = [];
    if (patch) patch.uploads = [];
  }

  private remove(item: OutgoingMessage, forget = true) {
    item.disposed = true;
    const task = this.tasks.get(item)!;
    this.closeRecord(task, forget);
    clearTimeout(task.expiry);
    task.expiresAt = undefined;
    clearTimeout(task.timer);
    task.stopped.next();
    this.cleanUploads(item);
    this.pending.update((items) => items.filter((candidate) => candidate !== item));
  }

  private clear() {
    for (const item of this.pending()) this.remove(item, false);
  }
}

function conflictingMessage(error: unknown): MessageResponse | undefined {
  if (!(error instanceof RpcError) || error.code !== RpcErrorCode.Conflict) return;
  const data = error.data;
  if (
    typeof data === 'object' &&
    data != null &&
    'code' in data &&
    data.code === 'clientGeneratedIdConflict' &&
    'existingMessage' in data
  )
    return encodeJsonIds(data.existingMessage, 'MessageResponse', rpcSchemas) as MessageResponse;
  return;
}

function localRecall(task: Task) {
  return task.recall() === RecallState.Saving || task.recall() === RecallState.SaveFailed;
}

function textFallback(body: SavedSubmission['body']) {
  return body.attachmentIds?.length ? { ...body, attachmentIds: [], spoileredAttachmentIds: undefined } : body;
}

function matchesBody(
  message: MessageResponse,
  body: Pick<CreateMessageBody, 'message' | 'attachmentIds' | 'spoileredAttachmentIds' | 'metadata'> | MessageResponse,
) {
  const spoilered =
    'attachments' in body
      ? body.attachments.filter((item) => item.spoilered).map((item) => item.id)
      : body.spoileredAttachmentIds;
  const ids = 'attachments' in body ? body.attachments.map((attachment) => attachment.id) : (body.attachmentIds ?? []);
  return (
    (body.metadata?.linkPreviews?.every((preview) => {
      const actual = message.metadata?.linkPreviews.find((entry) => entry.url === preview.url);
      if (preview.status === LinkPreviewInputStatus.disabled) return actual?.status === LinkPreviewStatus.disabled;
      if (preview.status === LinkPreviewInputStatus.enabled) return actual?.status !== LinkPreviewStatus.disabled;
      return true;
    }) ??
      true) &&
    message.message === body.message &&
    message.attachments.length === ids.length &&
    message.attachments.every(
      (attachment, index) =>
        ids[index] === attachment.id &&
        (spoilered == null || !!attachment.spoilered === spoilered.includes(attachment.id)),
    )
  );
}
/** A server admission limit is retryable, but the rejected request never ran. */
function mayHaveCreatedMessage(error: unknown) {
  if (error instanceof RpcTransportError) return error.sent;
  if (!(error instanceof RpcError)) return true;
  return (
    error.code === RpcErrorCode.Internal ||
    error.code === RpcErrorCode.DispatcherInternal ||
    error.code === RpcErrorCode.Unavailable ||
    error.code === RpcErrorCode.Unauthorized ||
    error.code === RpcErrorCode.PayloadTooLarge
  );
}

function retryable(error: unknown) {
  return (
    (error instanceof RpcTransportError &&
      (error.kind === 'disconnected' || error.kind === 'timeout' || error.kind === 'overloaded')) ||
    (error instanceof Error && error.name === 'TimeoutError') ||
    (error instanceof RpcError &&
      (error.code === RpcErrorCode.Unavailable ||
        error.code === RpcErrorCode.Internal ||
        error.code === RpcErrorCode.DispatcherInternal ||
        error.code === RpcErrorCode.Overloaded))
  );
}
function localAttachments(uploads: readonly AttachmentUpload[], spoilered: Composition['spoilered']) {
  return uploads.map((upload) => {
    const state = upload.state();
    return {
      url: upload.url,
      ...(spoilered?.includes(upload) && { spoilered: true }),
      fileName: upload.file.name,
      kind: upload.file.type,
      size: upload.file.size,
      width: state.width,
      height: state.height,
    };
  });
}

/** Borrowed uploads already owned by a server attachment no longer need a blob URL. */
function existingUploads(composition: Composition, original?: MessageResponse, disposed = false): Composition {
  const ids = new Set(composition.attachmentIds);
  const uploads = (composition.uploads ?? []).filter((upload) => {
    const id = upload.state().id;
    if (id == null || (!disposed && !original?.attachments.some((attachment) => attachment.id === id))) return true;
    ids.add(id);
    return false;
  });
  const spoilered = composition.spoilered?.map((item) =>
    typeof item === 'number' || uploads.includes(item) ? item : item.state().id!,
  );
  return { ...composition, attachmentIds: [...ids], uploads, spoilered };
}

function submission(intent: Intent, ids: SnowflakeID[]): Submission {
  // Resolve tasks only after this attempt has finished uploading, including retries.
  const spoileredAttachmentIds = intent.spoilered?.map((item) =>
    typeof item === 'number' ? item : ids[intent.uploads.indexOf(item)],
  );
  return {
    revision: intent.revision,
    uploads: intent.uploads,
    body: {
      ...intent.body,
      attachmentIds: [...new Set([...(intent.body.attachmentIds ?? []), ...ids])],
      ...(spoileredAttachmentIds && { spoileredAttachmentIds }),
    },
  };
}

function tombstone(message: MessageResponse): MessageResponse {
  return { ...redactDeletedMessage(message), hasAttachments: false, reactions: [], replyToMessage: undefined };
}
