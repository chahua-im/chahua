import { ModalButton } from '../../ui/modal-button';
import { Component, computed, DestroyRef, effect, inject, input, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { disabled, form, FormField, maxLength, pattern, required } from '@angular/forms/signals';
import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonItem,
  IonList,
  IonSearchbar,
  IonSkeletonText,
  IonSpinner,
  IonTextarea,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { people } from 'ionicons/icons';
import { firstValueFrom, of, Subject, switchMap, takeUntil, timer } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import { Connection, ResyncReason } from '../../api/connection';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import {
  InviteJoinRequestStatus,
  InviteType,
  ServerWsMessageType,
  SpeakingMode,
  type InvitePreviewResponse,
  type SnowflakeID,
} from '../../../generated/models';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { SessionStore } from '../../session/session-store';
import { LoadError } from '../../ui/load-error/load-error';
import { ChatAvatar } from '../chat-avatar/chat-avatar';
import { ChatListStore } from '../chat-list-store';
import { ChatStore } from '../chat-store';
import { DirectorySearch } from '../directory-search/directory-search';
import {
  inviteCode,
  inviteExpired,
  invitePreviewIssue,
  InvitePreviewIssue,
  inviteStatus,
  InviteStatus,
} from '../invite';
import { StartChatKind } from './start-chat-kind';
import { DiscardChanges } from '../../navigation/discard-changes';
export { StartChatKind } from './start-chat-kind';

enum StartChatAction {
  Lookup,
  Submit,
}
@Component({
  selector: 'app-start-chat',
  templateUrl: './start-chat.html',
  styleUrl: './start-chat.scss',
  imports: [
    ModalButton,
    ChatAvatar,
    ContentScrollbars,
    FormField,
    IonHeader,
    IonToolbar,
    IonTitle,
    IonButtons,
    IonButton,
    IonContent,
    IonItem,
    IonList,
    IonSpinner,
    IonSearchbar,
    IonSkeletonText,
    IonTextarea,
    LoadError,
    DirectorySearch,
    TranslocoPipe,
    LocalDatePipe,
  ],
  host: { class: 'ion-page' },
})
export class StartChat {
  readonly panelPath = input<string>();
  readonly kind = input(StartChatKind.Create);
  readonly code = input('');
  protected readonly Kind = StartChatKind;
  protected readonly defaultAvatarIcon = people;
  protected readonly SpeakingMode = SpeakingMode;
  protected readonly status = inviteStatus;
  protected readonly Status = InviteStatus;
  protected readonly panels = inject(PanelNavigation);
  private readonly api = inject(RpcApi);
  private readonly navigation = inject(ConversationNavigation);
  private readonly lists = inject(ChatListStore);
  private readonly store = inject(ChatStore);
  private readonly session = inject(SessionStore);
  protected readonly values = linkedSignal(() => ({ name: '', code: this.code(), verificationMessage: '' }));
  protected readonly approvalQuestion = computed(() => this.preview()?.invite.approvalQuestion);
  protected readonly fields = form(this.values, (path) => {
    disabled(path.verificationMessage, () => this.pending() === StartChatAction.Submit);
    required(path.verificationMessage, { when: () => !!this.approvalQuestion() });
    pattern(path.verificationMessage, /\S/, { when: () => !!this.approvalQuestion() });
    maxLength(path.verificationMessage, 200);
  });
  private readonly resolvedCode = computed(() => inviteCode(this.values().code));
  protected readonly uid = computed(() => this.session.user()?.uid);
  private readonly lookupAttempt = signal(0);
  private readonly cancelLookup = new Subject<void>();
  protected readonly query = signal('');
  protected readonly Action = StartChatAction;
  protected readonly pending = signal<StartChatAction | undefined>(undefined);
  protected readonly busy = computed(() => this.pending() != null);
  protected readonly error = signal(false);
  protected readonly previewIssue = signal<InvitePreviewIssue | undefined>(undefined);
  protected readonly preview = signal<InvitePreviewResponse | undefined>(undefined);
  private readonly discardChanges = inject(DiscardChanges);
  private readonly destroy = inject(DestroyRef);
  private leaveConfirmation?: Promise<boolean>;
  private submitted = false;
  private membershipChangedDuringSubmit = false;
  private readonly connection = inject(Connection);
  constructor() {
    effect((onCleanup) => {
      const path = this.panelPath();
      if (path) onCleanup(this.panels.registerLeaveCheck(path, () => this.canLeave()));
    });
    this.connection.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => {
      const preview = this.preview();
      if (
        this.kind() === StartChatKind.Join &&
        this.pending() !== StartChatAction.Submit &&
        preview &&
        (reason !== ResyncReason.Foreground || preview.requestStatus === InviteJoinRequestStatus.pending)
      )
        this.retryLookup();
    });
    this.connection.events$.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (
        event.type === ServerWsMessageType.chatMembershipChanged &&
        this.preview()?.chat.id === event.payload.chatId
      ) {
        if (this.pending() === StartChatAction.Submit) this.membershipChangedDuringSubmit = true;
        else this.retryLookup();
      }
    });
    let previousCode: string | undefined;
    let previousUid: number | undefined;
    effect((onCleanup) => {
      if (this.kind() !== StartChatKind.Join) return;
      const code = this.resolvedCode();
      const uid = this.uid();
      this.lookupAttempt();
      this.error.set(false);
      const sameInvite = previousCode === code && previousUid === uid;
      previousCode = code;
      previousUid = uid;
      if (!sameInvite) {
        this.previewIssue.set(undefined);
        this.preview.set(undefined);
        this.pending.set(undefined);
        this.clearVerificationMessage();
        this.submitted = false;
      }
      if (!code || uid == null || untracked(this.pending) === StartChatAction.Submit) return;
      if (!sameInvite || !untracked(this.preview)) this.pending.set(StartChatAction.Lookup);
      const delay = this.code() ? of(0) : timer(300);
      const subscription = delay
        .pipe(
          switchMap(() => this.api.invites.getByCode({ inviteCode: code })),
          takeUntil(this.cancelLookup),
        )
        .subscribe({
          next: (preview) => {
            this.acceptPreview(preview);
            this.previewIssue.set(undefined);
            if (this.pending() !== StartChatAction.Submit) this.pending.set(undefined);
          },
          error: (error: unknown) => {
            const issue = invitePreviewIssue(error);
            this.previewIssue.set(issue);
            if (issue != null) this.preview.set(undefined);
            this.error.set(issue == null);
            if (this.pending() !== StartChatAction.Submit) this.pending.set(undefined);
          },
        });
      onCleanup(() => subscription.unsubscribe());
    });
  }
  private canLeave() {
    if (this.submitted && !this.values().verificationMessage) return true;
    if (this.pending() === StartChatAction.Submit) return false;
    this.leaveConfirmation ??= this.discardForm().finally(() => {
      this.leaveConfirmation = undefined;
    });
    return this.leaveConfirmation;
  }
  private async discardForm() {
    const values = this.values();
    if (
      (values.name || values.code !== this.code() || values.verificationMessage) &&
      !(await this.discardChanges.confirm())
    )
      return false;
    if (this.destroy.destroyed || this.values() !== values) return false;
    this.values.set({ name: '', code: this.code(), verificationMessage: '' });
    return true;
  }
  protected retryLookup() {
    this.lookupAttempt.update((attempt) => attempt + 1);
  }
  protected readonly previewValid = computed(() => {
    const preview = this.preview();
    return (
      !!preview &&
      preview.invite.code === this.resolvedCode() &&
      (preview.alreadyMember ||
        (!inviteExpired(preview.invite) &&
          (preview.canJoin || (preview.canApply && this.fields.verificationMessage().valid()))))
    );
  });
  protected readonly submitLabel = computed(() => {
    if (this.kind() === StartChatKind.Create) return 'chats.start.submitCreate';
    const preview = this.preview();
    if (!preview) return 'chats.start.submitJoin';
    if (preview.alreadyMember) return 'chats.start.submitOpen';
    if (preview.requestStatus === InviteJoinRequestStatus.pending) return 'chats.invites.requestStatus.pending';
    if (preview.invite.revokedAt) return 'chats.inviteStatus.revoked';
    if (inviteExpired(preview.invite)) return 'chats.inviteStatus.expired';
    if (preview.canApply)
      return preview.requestStatus === InviteJoinRequestStatus.rejected
        ? 'chats.invites.reapply'
        : 'chats.invites.apply';
    if (preview.canJoin) return 'chats.start.submitJoin';
    if (preview.invite.usedAt && preview.invite.targetUid === this.uid()) return 'chats.inviteStatus.used';
    return preview.invite.inviteType === InviteType.targeted ? 'chats.start.notInvited' : 'chats.invites.ineligible';
  });
  protected readonly showReviewStatus = computed(() => {
    const status = this.preview()?.requestStatus;
    return status && status !== InviteJoinRequestStatus.pending ? status : undefined;
  });
  protected async submit() {
    if (this.busy() || (this.kind() === StartChatKind.Join && !this.previewValid())) return;
    const uid = this.session.user()?.uid;
    const code = this.resolvedCode();
    const version = this.store.snapshot();
    const alreadyMember = this.preview()?.alreadyMember;
    this.cancelLookup.next();
    this.pending.set(StartChatAction.Submit);
    this.error.set(false);
    try {
      let chatId: SnowflakeID;
      if (this.kind() === StartChatKind.Create) {
        chatId = (await firstValueFrom(this.api.groups.create({ name: this.values().name.trim() }))).id;
      } else {
        if (!alreadyMember && this.preview()?.canApply) {
          const verificationMessage = this.values().verificationMessage.trim() || undefined;
          const request = await firstValueFrom(this.api.invites.apply({ code, verificationMessage }));
          if (uid !== this.uid() || code !== this.resolvedCode()) return;
          this.preview.update((preview) => preview && { ...preview, canApply: false, requestStatus: request.status });
          this.clearVerificationMessage();
          this.submitted = true;
          return;
        }
        const chat = alreadyMember
          ? this.preview()!.chat
          : (await firstValueFrom(this.api.invites.redeem({ code }))).chat;
        if (uid !== this.session.user()?.uid || code !== this.resolvedCode()) return;
        if (!alreadyMember) this.store.acceptJoinedChat(chat, version);
        chatId = chat.id;
      }
      if (uid !== this.session.user()?.uid) return;
      if (this.kind() === StartChatKind.Create) this.lists.ensureChatListed(chatId);
      else this.lists.refreshChats();
      this.submitted = true;
      await this.navigation.open(chatId);
    } catch (error) {
      if (uid !== this.session.user()?.uid || code !== this.resolvedCode()) return;
      if (
        this.kind() === StartChatKind.Join &&
        error instanceof RpcError &&
        (error.code === RpcErrorCode.Forbidden || error.code === RpcErrorCode.Conflict)
      ) {
        try {
          const preview = await firstValueFrom(this.api.invites.getByCode({ inviteCode: code }));
          if (uid !== this.session.user()?.uid || code !== this.resolvedCode()) return;
          this.acceptPreview(preview);
          return;
        } catch (refreshError) {
          if (uid !== this.session.user()?.uid || code !== this.resolvedCode()) return;
          error = refreshError;
        }
      }
      const issue = this.kind() === StartChatKind.Join ? invitePreviewIssue(error) : undefined;
      if (issue) {
        this.previewIssue.set(issue);
        this.preview.set(undefined);
      }
      this.error.set(issue == null);
    } finally {
      if (uid === this.session.user()?.uid && code === this.resolvedCode()) {
        this.pending.set(undefined);
        if (this.membershipChangedDuringSubmit && this.preview()?.requestStatus === InviteJoinRequestStatus.pending) {
          this.retryLookup();
        }
      }
      this.membershipChangedDuringSubmit = false;
    }
  }

  private acceptPreview(preview: InvitePreviewResponse) {
    if (preview.alreadyMember) this.clearVerificationMessage();
    this.preview.set(preview);
  }

  private clearVerificationMessage() {
    this.values.update((values) => (values.verificationMessage ? { ...values, verificationMessage: '' } : values));
  }
}
