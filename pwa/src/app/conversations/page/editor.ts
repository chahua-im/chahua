import {
  afterNextRender,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  linkedSignal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { arrowUndoOutline, createOutline, linkOutline, optionsOutline } from 'ionicons/icons';
import { firstValueFrom, Subject, takeUntil } from 'rxjs';
import {
  LinkPreviewInputStatus,
  LinkPreviewStatus,
  MessageType,
  type LinkPreviewInput,
  type MentionInfo,
  type MessageResponse,
} from '../../../generated/models';
import { Connection } from '../../api/connection';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { ChatStore } from '../../chats/chat-store';
import { SpeakingAction } from '../../chats/speaking';
import { allMentionOffsets } from '../../markdown/mentions';
import { draftLinkUrls } from '../../messages/draft-link-urls';
import { redactDeletedMessage } from '../../messages/message-change';
import { type Composition } from '../../messages/message-composer/message-composer';
import { MessageOutbox, type OutgoingMessage } from '../../messages/message-outbox';
import { MessageSync } from '../../messages/message-sync';
import { userColors } from '../../messages/user-colors';
import { DiscardChanges, DiscardReason } from '../../navigation/discard-changes';
import { registerEscape } from '../../navigation/escape-navigation';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { SessionStore } from '../../session/session-store';
import { ConversationTargetKind } from '../conversation-navigation';
import { coversMessage, type MessageRange } from '../conversation-window';
import { DraftStore } from '../draft-store';
import { PositionKind, type ConversationPosition, type NavigationTarget } from './position';
import { type ConversationScope } from './scope';
import { type ConversationThread } from './thread';
import { type ConversationTimeline } from './timeline';
import { type ConversationView } from './view';
import { type MessageSelection } from './message-selection';

/** Draft, reply and edit state for the composer and its outgoing messages. */
export class ConversationEditor {
  private readonly panels = inject(PanelNavigation);
  private readonly discardChanges = inject(DiscardChanges);
  private readonly injector = inject(Injector);
  private readonly session = inject(SessionStore);
  private readonly messageSync = inject(MessageSync);
  private readonly chatInfo = inject(ChatStore);
  private readonly drafts = inject(DraftStore);
  private readonly outbox = inject(MessageOutbox);
  private readonly destroyRef = inject(DestroyRef);
  private readonly realtime = inject(Connection);

  private readonly editTarget = linkedSignal<MessageResponse | OutgoingMessage | undefined>(() => {
    this.scope.entryVersion();
    return undefined;
  });
  // Keep the original content for editing, but follow the server copy as a create acquires its ID.
  private readonly editedMessage = computed(() => {
    const target = this.editTarget();
    return target && 'delivery' in target ? target.confirmed() : target;
  });
  private readonly recalledBySync = linkedSignal({ source: this.editTarget, computation: () => false });
  readonly editRecalled = computed(() => this.recalledBySync() || !!this.editedMessage()?.isDeleted);
  readonly editing = computed(() => {
    const target = this.editTarget();
    return target && ('delivery' in target ? untracked(target.message) : target);
  });
  readonly editingPendingCreate = computed(() => {
    const original = this.editing();
    return !!original && original.id == null;
  });
  private readonly initialEditLinks = computed(() => {
    const target = this.editTarget();
    const choices = target && 'delivery' in target ? untracked(() => target.body.metadata?.linkPreviews) : undefined;
    return (
      choices ??
      (this.editing()?.metadata?.linkPreviews ?? [])
        .filter((preview) => preview.status === LinkPreviewStatus.disabled)
        .map(({ url }) => ({ url, status: LinkPreviewInputStatus.disabled }))
    );
  });
  readonly editingUploads = computed(() => {
    const target = this.editTarget();
    return target && 'delivery' in target ? untracked(() => target.uploads) : [];
  });

  constructor(
    private readonly view: Pick<ConversationView, 'composer' | 'linkPreviewPanel'>,
    private readonly scope: ConversationScope,
    private readonly timeline: ConversationTimeline,
    private readonly positioning: ConversationPosition,
    private readonly thread: ConversationThread,
    private readonly selection: MessageSelection,
    private readonly goTo: (target: NavigationTarget) => void,
  ) {
    registerEscape(() => (this.scope.active() ? this.escapeComposer() : false));
    effect((onCleanup) => {
      if (!this.scope.active()) return;
      const path = `/chats/chat/${decodeId(this.scope.id())}${this.scope.threadId() ? `/thread/${decodeId(this.scope.threadId()!)}` : ''}`;
      onCleanup(this.panels.registerLeaveCheck(path, () => this.confirmLeaveEdit()));
    });
    effect((onCleanup) => {
      if (!this.scope.active() || !(this.hasEditChanges() || this.view.composer()?.hasUnsavedMedia())) return;
      // Text drafts survive a reload, but edits and unsent media live only in this page.
      const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
      window.addEventListener('beforeunload', beforeUnload);
      onCleanup(() => window.removeEventListener('beforeunload', beforeUnload));
    });
    effect(() => {
      const target = this.editTarget();
      if (target && 'delivery' in target && target.cancelled() && !this.editRecalled())
        untracked(() => this.cancelEdit());
    });
  }

  async startEdit(message: MessageResponse | OutgoingMessage) {
    if (this.editTarget() === message) {
      void this.view.composer()?.setFocus();
      return;
    }
    if (this.editTarget() && !(await this.confirmLeaveEdit())) return;
    if (!this.scope.isCurrent()) return;
    if ('delivery' in message ? message.cancelled() : this.realtime.redactKnownRecalls(message).isDeleted) return;
    const content = 'delivery' in message ? message.message() : message;
    if (
      !this.chatInfo.canSpeak(
        this.scope.id(),
        content.replyRootId ? SpeakingAction.ThreadReply : SpeakingAction.ChatMessage,
        this.scope.conversationInfo()?.kind,
      )
    )
      return;
    this.editTarget.set(message);
    this.editText.set(this.editing()?.message ?? '');
    this.editLinks.set([...this.initialEditLinks()]);
    this.linkPreviewOpen.set(false);
    void this.view.composer()?.setFocus();
  }

  editLastMessage() {
    const row = [...this.timeline.rows()]
      .reverse()
      .find(
        (row) =>
          row.message.sender.uid === this.session.user()?.uid &&
          !row.message.isDeleted &&
          row.message.messageType === MessageType.text &&
          !row.message.forwardedFrom,
      );
    const message = row?.outgoing ?? row?.confirmed;
    if (message) this.startEdit(message);
  }

  private async escapeComposer() {
    if (this.linkPreviewOpen()) {
      this.linkPreviewOpen.set(false);
      return true;
    }
    const entry = this.scope.entryKey();
    const composer = this.view.composer();
    if (this.selection.selecting()) {
      this.selection.cancelSelection();
      return true;
    }
    if (composer?.voiceActive()) {
      if (await this.discardChanges.confirm(DiscardReason.Recording)) {
        if (this.scope.isCurrent(entry)) {
          composer.cancelRecording();
          afterNextRender(() => void composer.setFocus(), { injector: this.injector });
        }
      }
      return true;
    }
    if (this.editing()) {
      if (!(await this.confirmLeaveEdit()) || !this.scope.isCurrent(entry)) return true;
      this.cancelEdit();
    } else if (this.replyTo() || this.savedReplyId()) this.cancelReply();
    else {
      if (composer?.hasUnsavedAttachments()) {
        if (!(await this.discardChanges.confirm(DiscardReason.Attachments)) || !this.scope.isCurrent(entry))
          return true;
      }
      return false;
    }
    afterNextRender(() => void this.view.composer()?.setFocus(), { injector: this.injector });
    return true;
  }

  cancelEdit() {
    this.editTarget.set(undefined);
    this.editText.set('');
    this.editLinks.set([]);
    this.linkPreviewOpen.set(false);
  }

  private hasEditChanges() {
    const editing = this.editing();
    if (!editing) return false;
    const disabled = new Set(
      this.editLinks()
        .filter((choice) => choice.status === LinkPreviewInputStatus.disabled)
        .map(({ url }) => url),
    );
    return (
      this.editText() !== (editing.message ?? '') ||
      !!this.view.composer()?.hasAttachmentEdits() ||
      draftLinkUrls(this.editText()).some(
        (url) =>
          disabled.has(url) !==
          this.initialEditLinks().some(
            (preview) => preview.url === url && preview.status === LinkPreviewInputStatus.disabled,
          ),
      )
    );
  }

  private async confirmLeaveEdit() {
    if (!this.hasEditChanges()) return true;
    const entry = this.scope.entryKey();
    const target = this.editTarget();
    return (
      (await this.discardChanges.confirm(DiscardReason.MessageEdit)) &&
      entry === this.scope.entryKey() &&
      target === this.editTarget()
    );
  }

  readonly speakingRestriction = computed(() => {
    if (this.scope.groupChatWriteDisabled()) return undefined;
    const editing = this.editing();
    const allowed = editing
      ? this.chatInfo.canSpeak(
          this.scope.id(),
          editing.replyRootId ? SpeakingAction.ThreadReply : SpeakingAction.ChatMessage,
          this.scope.conversationInfo()?.kind,
        )
      : this.thread.canSendMessage();
    return allowed ? undefined : this.chatInfo.speakingMode(this.scope.id());
  });
  readonly savedReplyId = linkedSignal({
    source: () => this.scope.entryVersion(),
    computation: (): SnowflakeID | undefined => undefined,
  });
  readonly savedReplyDeleted = linkedSignal({ source: () => this.scope.entryVersion(), computation: () => false });
  private replyLookup?: Subject<void>;
  /** The current or completed quote lookup can be reused until the checkpoint or connection changes. */
  private replyLookupGeneration?: number;
  private replyNeedsRefresh = false;
  // Route cleanup saves the previous input before activate advances entryVersion.
  readonly draft = linkedSignal({ source: () => this.scope.entryVersion(), computation: () => '' });
  readonly draftMentions = linkedSignal({
    source: () => this.scope.entryVersion(),
    computation: () => new Map<number, MentionInfo>(),
  });
  readonly editText = linkedSignal({ source: () => this.scope.entryVersion(), computation: () => '' });
  private readonly draftLinks = linkedSignal({
    source: () => this.scope.entryVersion(),
    computation: (): readonly LinkPreviewInput[] => [],
  });
  private readonly editLinks = linkedSignal({
    source: () => this.scope.entryVersion(),
    computation: (): readonly LinkPreviewInput[] => [],
  });
  readonly linkPreviewOpen = linkedSignal({ source: () => this.scope.entryVersion(), computation: () => false });
  readonly linkPreviewText = computed(() => (this.editing() ? this.editText() : this.draft()));
  readonly linkPreviewChoices = computed(() => (this.editing() ? this.editLinks() : this.draftLinks()));
  readonly draftUrls = computed(() => draftLinkUrls(this.linkPreviewText()));
  readonly linkPreviewScope = computed(
    () =>
      `${this.session.user()?.uid}/${this.scope.entryVersion()}/${this.scope.id()}/${this.scope.threadId()}/${this.editing() ? 'edit:' + this.editTarget()!.clientGeneratedId : 'send'}`,
  );
  readonly draftPreviewColors = computed(() => {
    const user = this.session.user();
    return userColors(user?.username ?? String(user?.uid));
  });
  readonly linkIcon = linkOutline;
  readonly advancedIcon = optionsOutline;

  setLinkChoices(choices: readonly LinkPreviewInput[]) {
    (this.editing() ? this.editLinks : this.draftLinks).set(choices);
  }

  readonly replyTo = linkedSignal({
    source: () => this.scope.entryVersion(),
    computation: (): MessageResponse | undefined => undefined,
  });
  readonly composerContextColors = computed(() => {
    const sender = this.editing()?.sender ?? this.replyTo()?.sender;
    return sender ? userColors(sender.name ?? String(sender.uid)) : undefined;
  });
  readonly editContextIcon = createOutline;
  readonly replyContextIcon = arrowUndoOutline;

  restoreDraft() {
    const draft = this.drafts.get(this.scope.id(), this.scope.threadId());
    this.draft.set(draft?.text ?? '');
    this.draftMentions.set(new Map(draft?.mentions?.map((mention) => [mention.uid, { ...mention, gender: 0 }])));
    this.draftLinks.set(draft?.linkPreviews ?? []);
    this.savedReplyId.set(draft?.replyTo ? encodeId(draft.replyTo) : undefined);
    if (draft?.replyTo && !this.scope.reply()) void this.restoreReply(encodeId(draft.replyTo));
  }

  clearDraft() {
    this.draft.set('');
    this.replyTo.set(undefined);
  }

  onRecall(ids: ReadonlySet<SnowflakeID>) {
    const editId = this.editedMessage()?.id;
    if (editId != null && ids.has(editId)) this.recalledBySync.set(true);
    const replyId = this.replyTo()?.id ?? this.savedReplyId();
    if (replyId != null && ids.has(replyId)) this.markReplyDeleted();
  }

  invalidateReplyLookup() {
    this.replyLookupGeneration = undefined;
  }

  resetReplyLookup(refresh = false) {
    this.stopReplyLookup();
    this.replyNeedsRefresh = refresh;
  }

  refreshReply() {
    if (this.replyNeedsRefresh) void this.restoreReply();
  }

  updateDraft(text: string) {
    (this.editing() ? this.editText : this.draft).set(text);
    const urls = draftLinkUrls(text);
    const choices = this.editing() ? this.editLinks : this.draftLinks;
    choices.update((items) => items.filter((item) => urls.includes(item.url)));
    if (!urls.length) this.linkPreviewOpen.set(false);
  }

  saveDraft({ chatId, threadId } = { chatId: this.scope.id(), threadId: this.scope.threadId() }) {
    if (this.scope.active() && this.session.user())
      this.drafts.save(
        chatId,
        threadId,
        this.draft(),
        this.replyTo()?.id ?? this.savedReplyId(),
        this.draftLinks(),
        this.draftMentions(),
      );
  }

  cancelReply() {
    this.resetReplyLookup();
    this.replyTo.set(undefined);
    this.savedReplyId.set(undefined);
    this.savedReplyDeleted.set(false);
  }

  private markReplyDeleted() {
    this.replyNeedsRefresh = false;
    const reply = this.replyTo();
    if (!reply) this.savedReplyDeleted.set(true);
    else if (!reply.isDeleted) this.replyTo.set(redactDeletedMessage(reply));
  }

  updateReply(message: MessageResponse) {
    const reply = this.replyTo();
    if (message.id !== (reply?.id ?? this.savedReplyId()) || reply?.isDeleted || this.savedReplyDeleted()) return;
    this.resetReplyLookup();
    this.replyTo.set(message);
  }

  reconcileWindow(page: MessageRange) {
    const editId = this.editedMessage()?.id;
    if (editId != null && coversMessage(page, editId) && !page.messages.some((m) => m.id === editId && !m.isDeleted))
      this.recalledBySync.set(true);

    const reply = this.replyTo();
    const messageId = reply?.id ?? this.savedReplyId();
    if (messageId == null || reply?.isDeleted || this.savedReplyDeleted()) return;
    const message = page.messages.find(({ id }) => id === messageId);
    if (message) {
      this.updateReply(message);
    } else if (coversMessage(page, messageId)) {
      this.stopReplyLookup();
      this.markReplyDeleted();
    } else if (this.replyLookupGeneration !== this.messageSync.connectionGeneration) {
      this.stopReplyLookup();
      void this.restoreReply(messageId);
    }
  }

  stopReplyLookup() {
    this.replyLookup?.next();
    this.replyLookup = undefined;
    this.replyLookupGeneration = undefined;
  }

  private async restoreReply(messageId = this.replyTo()?.id ?? this.savedReplyId()) {
    if (messageId == null || this.replyTo()?.isDeleted || this.savedReplyDeleted()) {
      this.replyNeedsRefresh = false;
      return;
    }
    const entry = this.scope.entryKey();
    if (this.replyLookup || !this.scope.active() || !this.scope.accessible()) return;
    const lookup = (this.replyLookup = new Subject<void>());
    this.replyLookupGeneration = this.messageSync.connectionGeneration;
    this.replyNeedsRefresh = true;
    const isRestoring = () => this.replyLookup === lookup && this.scope.isCurrent(entry);
    try {
      const message = await firstValueFrom(
        this.thread.readMessage(entry, messageId).pipe(takeUntil(lookup), takeUntilDestroyed(this.destroyRef)),
      );
      if (isRestoring()) {
        const result =
          this.savedReplyDeleted() || this.replyTo()?.isDeleted
            ? redactDeletedMessage(message)
            : this.realtime.redactKnownRecalls(message);
        this.replyTo.set(result);
        this.replyNeedsRefresh = false;
      }
    } catch (error) {
      if (isRestoring() && error instanceof RpcError && error.code === RpcErrorCode.NotFound) this.markReplyDeleted();
    } finally {
      if (this.replyLookup === lookup) {
        this.replyLookup = undefined;
        if (this.replyNeedsRefresh) this.replyLookupGeneration = undefined;
      }
    }
  }

  async sendMessage(composition: Composition = { messageType: MessageType.text, attachmentIds: [] }) {
    if (this.editRecalled() || this.scope.groupChatWriteDisabled() || this.speakingRestriction()) return;
    const target = this.editTarget();
    if (
      composition.messageType === MessageType.text &&
      (this.draftUrls().length || this.initialEditLinks().length || this.editing()?.metadata?.linkPreviews.length)
    ) {
      const choices = [...this.linkPreviewChoices()];
      if (target) {
        for (const url of this.draftUrls()) {
          if (
            !choices.some((choice) => choice.url === url) &&
            this.initialEditLinks().some(
              (preview) => preview.url === url && preview.status === LinkPreviewInputStatus.disabled,
            )
          )
            choices.push({ url, status: LinkPreviewInputStatus.enabled });
        }
      }
      const previews = this.view.linkPreviewPanel()?.snapshot() ?? [];
      composition = {
        ...composition,
        metadata: choices.length || target ? { linkPreviews: choices } : undefined,
        previewMetadata: { linkPreviews: previews },
      };
    }
    const text = (target ? this.editText() : this.draft()).trim();
    const wasActive = this.editing()?.metadata?.mentionsEveryone === true;
    if ((wasActive || this.scope.allMentionEnabled()) && composition.messageType === MessageType.text) {
      const active = allMentionOffsets(text).size > 0;
      if (active || wasActive) {
        composition = {
          ...composition,
          previewMetadata: { linkPreviews: composition.previewMetadata?.linkPreviews ?? [], mentionsEveryone: active },
        };
      }
    }
    if (this.editingPendingCreate()) {
      // A create may have been acknowledged with server attachments while its caption editor was open.
      const confirmed = this.editedMessage();
      if (confirmed)
        composition = { ...composition, attachmentIds: confirmed.attachments.map((attachment) => attachment.id) };
    }
    if (!text && !composition.attachmentIds.length && !composition.uploads?.length && !composition.sticker) return;
    if (target) {
      const item =
        'delivery' in target
          ? this.outbox.edit(target, text, composition)
          : this.outbox.enqueueEdit(target, this.scope.threadId(), text, composition);
      this.cancelEdit();
      return item.operation;
    }
    const item = this.outbox.enqueue(
      this.scope.id(),
      this.scope.threadId(),
      text,
      composition,
      this.replyTo(),
      this.replyTo()?.id ?? this.savedReplyId(),
      this.savedReplyDeleted(),
    );
    if (composition.messageType === MessageType.text || composition.convertedText) {
      this.draft.set('');
      this.draftMentions.set(new Map());
      this.draftLinks.set([]);
      this.linkPreviewOpen.set(false);
      this.drafts.clear(this.scope.id(), this.scope.threadId());
    }
    this.cancelReply();
    void this.goTo({ type: ConversationTargetKind.Latest });
    return item.operation;
  }

  startReply(message: MessageResponse) {
    if (!this.thread.canSendMessage()) return;
    this.resetReplyLookup();
    this.replyTo.set(this.realtime.redactKnownRecalls(message));
    this.savedReplyId.set(undefined);
    this.savedReplyDeleted.set(false);
    if (!this.positioning.pendingNavigation() && this.positioning.followingLatest() && this.positioning.atBottom())
      this.positioning.adjustLayout({ type: PositionKind.Follow });
    void this.view.composer()?.setFocus();
  }
}
