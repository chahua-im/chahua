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
import { Connection } from '../api/connection';
import { isGroupChatWriteRestrictedError, RpcError, RpcErrorCode, RpcTransportError } from '../api/rpc-error';
import { ChatStore } from '../chats/chat-store';
import { speakingErrorMode } from '../chats/speaking';
import type { SnowflakeID } from '../api/snowflake-id';
import { SessionStore } from '../session/session-store';
import type { Composition } from './message-composer/message-composer';
import { recallConfirmation, recalledMessageIds, redactDeletedMessage, redactRecalledReply } from './message-change';
import { MessageDelivery } from './message-delivery';
import type { MessageContent } from './message/message';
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
  readonly body: CreateMessageBody;
  readonly speakingRestriction?: WritableSignal<SpeakingMode | undefined>;
  readonly groupChatWriteRejected?: WritableSignal<boolean>;
  operation?: Promise<void>;
  disposed: boolean;
}

interface Submission {
  body: CreateMessageBody;
  uploads: readonly AttachmentUpload[];
  revision: number;
}
interface Intent extends Submission {
  local: MessageContent;
}
enum RecallState {
  None,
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
  failedRevision: WritableSignal<number | undefined>;
  cancelledBeforePublication?: boolean;
  checking?: boolean;
  retryable: boolean;
  reconnect?: boolean;
  retryDelay: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Owns submitted content and uploads independently of the mounted conversation. */
@Service()
export class MessageOutbox {
  private readonly api = inject(RpcApi);
  private readonly connection = inject(Connection);
  private readonly injector = inject(Injector);
  private readonly session = inject(SessionStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly pending = signal<OutgoingMessage[]>([]);
  private readonly tasks = new WeakMap<OutgoingMessage, Task>();
  readonly items = this.pending.asReadonly();
  readonly hasUnfinishedChanges = computed(() => this.pending().some((item) => this.tasks.get(item)!.unfinished()));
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
    let owner = this.session.user()?.uid;
    effect(() => {
      const uid = this.session.user()?.uid;
      if (uid !== owner) {
        owner = uid;
        this.clear();
      }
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
          const message = item.confirmed();
          if (message && !item.published()) void this.checkPublished(item, message.id);
          if (item.cancelled() ? !task.recallRetryable : !task.retryable || this.groupChatWriteRestricted(item))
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
    if (item.cancelled() || (item.disposed && !item.confirmed())) {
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
    composition = existingUploads(composition, item.confirmed());
    const task = this.tasks.get(item)!;
    const current = item.message();
    task.recall.set(RecallState.None);
    const previous = task.intent();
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
    if (
      item.disposed ||
      item.cancelled() ||
      !item.uploads.includes(upload) ||
      upload.state().status !== UploadStatus.Failed
    )
      return;
    const task = this.tasks.get(item)!;
    const intent = task.intent();
    const uploads = intent.uploads.filter((attachment) => attachment !== upload);
    let attachmentIds = intent.body.attachmentIds ?? [];
    let text = intent.body.message ?? '';
    let mentions = intent.local.mentions;
    const original = item.confirmed();
    if (!uploads.length && !attachmentIds.length && !text.trim()) {
      // Removing the only new attachment leaves nothing to send; an edit keeps the confirmed message.
      if (!original) {
        void this.cancel(item);
        return;
      }
      text = original.message ?? '';
      attachmentIds = original.attachments.map((attachment) => attachment.id);
      mentions = original.mentions;
    }
    if (
      original &&
      !task.inflight &&
      (!task.patch || task.patch.revision <= task.acknowledged()) &&
      !uploads.length &&
      !intent.body.metadata &&
      (original.message ?? '') === text &&
      original.attachments.length === attachmentIds.length &&
      original.attachments.every((attachment) => attachmentIds.includes(attachment.id))
    ) {
      // Only discard a no-op when no older request can still change the server copy.
      this.remove(item);
      return;
    }
    this.edit(item, text, {
      messageType: intent.body.messageType,
      attachmentIds,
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
    if (this.groupChatWriteRestricted(item)) return Promise.resolve();
    const task = this.tasks.get(item)!;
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
    if (!item.cancelled()) {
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
    this.pump();
    return this.delete(item);
  }

  private add(chatId: SnowflakeID, threadId: SnowflakeID | undefined, initial: Intent, original?: MessageResponse) {
    const intent = signal(initial);
    const acknowledged = signal(-1);
    const confirmed = signal(original);
    const published = signal(!!original);
    const recall = signal(RecallState.None);
    const cancelled = computed(() => recall() === RecallState.Pending || recall() === RecallState.Deleted);
    const failedRevision = signal<number | undefined>(undefined);
    const unfinished = computed(() =>
      cancelled() ? recall() === RecallState.Pending : acknowledged() < intent().revision,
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
          sender: this.sender() ?? latest.local.sender,
          id: published() ? (response?.id ?? latest.local.id) : latest.local.id,
          message: latest.body.message,
          attachments: [
            ...latest.local.attachments,
            ...localAttachments(
              latest.uploads.filter((upload) => upload.state().id == null || !ids.has(upload.state().id)),
            ),
          ],
        };
      }),
      confirmed,
      published,
      cancelled,
      delivery: computed(() => {
        if (!unfinished()) return MessageDelivery.Sent;
        return failedRevision() != null || this.connection.failure() != null
          ? MessageDelivery.Failed
          : MessageDelivery.Sending;
      }),
      disposed: false,
    };
    this.tasks.set(item, {
      intent,
      acknowledged,
      unfinished,
      failedRevision,
      recall,
      recallRetryable: true,
      owned: new Set(initial.uploads),
      changed: new Subject(),
      stopped: new Subject(),
      retryable: true,
      retryDelay: 1_000,
    });
    this.pending.update((items) => [...items, item]);
    this.pump();
    return item;
  }

  retry(item: OutgoingMessage): Promise<void> {
    if (item.disposed || this.groupChatWriteRestricted(item)) return Promise.resolve();
    const task = this.tasks.get(item)!;
    this.armRetry(item, task);
    if (item.cancelled()) return this.delete(item);
    if (!item.operation) this.pump();
    return item.operation ?? Promise.resolve();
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
    return !item.disposed && !item.cancelled() && task.unfinished();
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
  }

  private pump() {
    const heads = new Map<string, OutgoingMessage>();
    // An attachment may become ready before a younger text POST returns. That POST keeps its slot.
    for (const item of this.pending()) {
      if (
        !item.disposed &&
        !item.cancelled() &&
        !item.editId &&
        !item.confirmed() &&
        item.delivery() !== MessageDelivery.Failed &&
        this.tasks.get(item)!.inflight
      ) {
        heads.set(`${item.chatId}/${item.threadId ?? ''}`, item);
      }
    }
    for (const item of this.pending()) {
      if (item.disposed || item.cancelled() || item.delivery() === MessageDelivery.Failed) continue;
      const task = this.tasks.get(item)!;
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
      task.inflight = submitted;
      if (id == null) task.create = submitted;
      else task.patch = submitted;
      const response = await this.request(
        item,
        id != null
          ? this.api.messages.edit({
              chatId: item.chatId,
              messageId: id,
              message: submitted.body.message!,
              attachmentIds: submitted.body.attachmentIds,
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
      if (!item.disposed && !item.confirmed()) {
        // Once a reply was lost, a later refusal cannot rule out that earlier create.
        if (mayHaveCreatedMessage(error)) task.createOutcomeUnknown = true;
        if (item.cancelled() && !task.createOutcomeUnknown) this.remove(item);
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
    item.confirmed.set(task.recall() === RecallState.Deleted ? tombstone(response) : response);
    task.acknowledged.set(submission.revision);
    if (published) item.published.set(true);
    const failed = task.failedRevision();
    if (failed != null && failed <= submission.revision) task.failedRevision.set(undefined);
    if (!item.cancelled()) clearTimeout(task.timer);
    this.releaseIfUnused(item);
    return true;
  }

  private markRecalled(item: OutgoingMessage, task: Task) {
    if (task.recall() === RecallState.Deleted) return;
    clearTimeout(task.timer);
    task.recall.set(RecallState.Deleted);
    task.patch = undefined;
    this.discardUnsentIntent(item, task);
    const confirmed = item.confirmed();
    if (confirmed) item.confirmed.set(tombstone(confirmed));
    task.changed.next();
    this.cleanUploads(item);
  }

  private delete(item: OutgoingMessage): Promise<void> {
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
    task.recall.set(RecallState.Refused);
    if (!task.unfinished()) this.remove(item);
    else task.retryable = false; // Only an explicit retry can submit the abandoned edit again.
    // A create acknowledged after cancellation may only exist in the queue.
    if (task.cancelledBeforePublication) this.connection.accept(confirmed);
    const toast = await this.injector.get(ToastController).create({
      message: this.injector.get(TranslocoService).translate('messages.menu.notice.recallFailed'),
      duration: 3000,
    });
    await toast.present();
  }

  private schedule(item: OutgoingMessage) {
    const task = this.tasks.get(item)!;
    clearTimeout(task.timer);
    if (item.disposed || !(item.cancelled() ? task.recallRetryable : task.retryable)) return;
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
    } catch {
      // Audio returns 404 during transcoding; retain its ACK and local playback for the next resync.
    } finally {
      task.checking = false;
    }
  }

  /** A confirmed create can leave the queue once history owns its range. */
  handoff(item: OutgoingMessage, olderCursor?: SnowflakeID): MessageResponse | undefined {
    const message = item.confirmed();
    if (item.editId || item.cancelled() || !item.published() || !message) return;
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
      if (item.cancelled()) {
        this.created(item, message, true);
        void this.delete(item);
      } else if (item.published() && !this.needsSend(item) && matchesBody(message, item.confirmed()!)) {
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

  private remove(item: OutgoingMessage) {
    item.disposed = true;
    const task = this.tasks.get(item)!;
    clearTimeout(task.timer);
    task.stopped.next();
    this.cleanUploads(item);
    this.pending.update((items) => items.filter((candidate) => candidate !== item));
  }

  private clear() {
    for (const item of this.pending()) this.remove(item);
  }
}

function matchesBody(
  message: MessageResponse,
  body: Pick<CreateMessageBody, 'message' | 'attachmentIds' | 'metadata'> | MessageResponse,
) {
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
    message.attachments.every((attachment) => ids.includes(attachment.id))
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
function localAttachments(uploads: readonly AttachmentUpload[]) {
  return uploads.map((upload) => {
    const state = upload.state();
    return {
      url: upload.url,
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
  return { ...composition, attachmentIds: [...ids], uploads };
}

function submission(intent: Intent, ids: SnowflakeID[]): Submission {
  return {
    revision: intent.revision,
    uploads: intent.uploads,
    body: { ...intent.body, attachmentIds: [...new Set([...(intent.body.attachmentIds ?? []), ...ids])] },
  };
}

function tombstone(message: MessageResponse): MessageResponse {
  return { ...redactDeletedMessage(message), hasAttachments: false, reactions: [], replyToMessage: undefined };
}
