import { NgTemplateOutlet } from '@angular/common';
import { ModalButton } from '../../ui/modal-button';
import { DetailView } from './detail-view';
import { registerEscape } from '../../navigation/escape-navigation';
import { DiscardChanges } from '../../navigation/discard-changes';
import {
  type AnimationCallbackEvent,
  afterNextRender,
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  Injector,
  input,
  linkedSignal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { form, FormField } from '@angular/forms/signals';
import { Router } from '@angular/router';
import {
  AlertController,
  IonBadge,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonListHeader,
  IonNote,
  IonRadio,
  IonRadioGroup,
  IonSegment,
  IonSegmentButton,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonTitle,
  IonToast,
  IonToggle,
  IonToolbar,
  ModalController,
  ToastController,
  type ToggleCustomEvent,
} from '@ionic/angular';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import {
  archiveOutline,
  arrowRedoOutline,
  banOutline,
  cameraOutline,
  chatbubbleOutline,
  chatbubblesOutline,
  checkmarkOutline,
  closeOutline,
  createOutline,
  documentTextOutline,
  femaleOutline,
  maleOutline,
  lockClosedOutline,
  exitOutline,
  globeOutline,
  imageOutline,
  linkOutline,
  chevronForward,
  notificationsOffOutline,
  notificationsOutline,
  peopleOutline,
  personAddOutline,
  personOutline,
  personRemoveOutline,
  searchOutline,
  settingsOutline,
  shieldCheckmarkOutline,
  videocamOutline,
} from 'ionicons/icons';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import {
  ChatAttachmentKindFilter,
  FriendAddVerificationMode,
  FriendRequestDirection,
  FriendRequestStatus,
  FriendPresenceOverride,
  FriendReadReceiptOverride,
  GroupKind,
  GroupRole,
  MembershipMessageVisibility,
  PrivacyExceptionKind,
  SpeakingMode,
  type FriendRequestHistoryEntry,
  type MemberSummary,
  type MessagePreview as MessagePreviewData,
  type MessageResponse,
  type SnowflakeID,
} from '../../../generated/models';
import { archiveOffOutline } from '../../ui/archive-off-outline';
import { ProfileDescription } from './profile-description';
import { ForumProfile } from './forum-profile';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import { Connection, ResyncReason } from '../../api/connection';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { openMediaViewer } from '../../messages/media-viewer/media-viewer';
import { MediaKind } from '../../messages/message-attachments/media-kind';
import { mediaDimensions } from '../../messages/media-processing/media-dimensions';
import { MessageDatePipe } from '../../messages/message-date.pipe';
import { MessagePreview } from '../../messages/message-preview/message-preview';
import { uploadBlob } from '../../messages/upload';
import { UploadProgress } from '../../messages/upload-progress/upload-progress';
import { panelSlide, reducedMotion, switchPages } from '../../navigation/panel-animation';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { Presence } from '../../presence/presence';
import { GroupPresenceDisplay, UserPresenceDisplay } from '../../presence/presence-display';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { SessionStore } from '../../session/session-store';
import { LoadError } from '../../ui/load-error/load-error';
import { ParentChatIcon } from '../../ui/parent-chat-icon';
import { DetailListSkeleton } from '../detail-list-skeleton';
import { ChatAttachments } from '../chat-attachments/chat-attachments';
import { ChatAvatar, conversationAvatar } from '../chat-avatar/chat-avatar';
import { ChatInviteReviews } from '../join-requests/chat-invite-reviews';
import { JoinRequestInbox } from '../join-requests/join-request-inbox';
import { ChatInvites } from '../chat-invites/chat-invites';
import { ChatListStore, FriendRequestAction } from '../chat-list-store';
import { profileMembership } from '../profile-membership';
import { confirmMemberRemoval } from '../member-management';
import { effectiveSpeakingMode } from '../speaking';
import { ChatMute } from '../chat-mute/chat-mute';
import { notificationPermanentlyMuted, threadMuted } from '../notification-setting';
import { ChatMembers } from '../chat-members/chat-members';
import { BlockedGroupMessages } from '../blocked-group-messages';
import { ChatStore, type UserProfile } from '../chat-store';
import { CommonGroups } from './common-groups';
import { ChatThreads } from '../chat-threads/chat-threads';
import { dismissChatOverlays } from '../dismiss-chat-overlays';
import { ThreadParticipants } from '../thread-participants/thread-participants';
enum MemberAction {
  Role = 'role',
  Remove = 'remove',
}

enum DetailAction {
  MembershipVisibility,
  Thread,
  Name,
  Description,
  Avatar,
  Leave,
  AddFriend,
  ReviewRequest,
  Presence,
  ReadReceipt,
  Block,
  Speaking,
  Member,
  Notifications,
}

enum GroupField {
  Name = 'name',
  Description = 'description',
}

export { DetailView } from './detail-view';
export type DetailPage =
  DetailView | ChatAttachmentKindFilter.image | ChatAttachmentKindFilter.video | ChatAttachmentKindFilter.other;
function detailSection(page: DetailPage) {
  return page === DetailView.Review ? DetailView.Invites : page;
}

const managementPages = new Set<DetailPage>([
  DetailView.Management,
  DetailView.Invites,
  DetailView.Review,
  DetailView.MembershipVisibility,
  DetailView.Speaking,
]);

@Component({
  selector: 'app-chat-details',
  templateUrl: './chat-details.html',
  styleUrls: ['./chat-details.scss', './profile-actions.scss'],
  // Nested messages and member lists can open these same details again.
  imports: [
    ModalButton,
    ContentScrollbars,
    FormField,
    DetailListSkeleton,
    LoadError,
    ParentChatIcon,
    IonBadge,
    IonItem,
    IonButton,
    IonButtons,
    IonHeader,
    NgTemplateOutlet,
    IonList,
    IonListHeader,
    IonTitle,
    IonToolbar,
    IonNote,
    IonContent,
    IonLabel,
    IonIcon,
    IonSelect,
    IonSelectOption,
    IonSpinner,
    IonToast,
    IonToggle,
    IonRadio,
    IonRadioGroup,
    IonSegment,
    IonSegmentButton,
    ChatAvatar,
    GroupPresenceDisplay,
    UserPresenceDisplay,
    ForumProfile,
    ProfileDescription,
    LocalDatePipe,
    MessageDatePipe,
    UploadProgress,
    MessagePreview,
    ChatMembers,
    CommonGroups,
    ChatMute,
    ThreadParticipants,
    ChatThreads,
    ChatInvites,
    ChatInviteReviews,
    ChatAttachments,
    TranslocoPipe,
  ],
  host: { class: 'ion-page' },
})
export class ChatDetails {
  protected readonly joinRequests = inject(JoinRequestInbox);
  readonly chatId = input<SnowflakeID>();
  readonly panelPath = input<string>();
  readonly view = input<DetailPage>(DetailView.Info);
  readonly user = input<MemberSummary | UserProfile>();
  readonly sourceGroupId = input<SnowflakeID>();
  readonly panelActive = input(true);
  readonly panelLoading = input(false);
  readonly retryPanel = input<() => void>();
  readonly profileReadVersion = input<number>();
  readonly membershipPending = input(false);
  protected readonly Role = GroupRole;
  readonly friendRequest = input<FriendRequestHistoryEntry>();
  readonly currentConversation = input(false);
  readonly threadId = input<SnowflakeID>();
  readonly threadUnavailable = input(false);
  protected readonly unavailable = computed(
    () => this.threadUnavailable() || (!!this.threadId() && !this.store.isAccessible(this.chatId()!, this.threadId())),
  );
  readonly threadRoot = input<MessageResponse | MessagePreviewData>();
  protected readonly visibleRoot = computed(() => {
    const root = this.threadRoot();
    const threadId = this.threadId();
    if (this.unavailable()) return;
    if (root || !threadId) return root;
    const summary = this.store.threadSummary(threadId);
    return summary && summary.chatId === this.chatId() ? summary.threadRootMessage : undefined;
  });
  // Until the chat kind is known a topic may still be subject to group filtering.
  protected readonly waitingRootVisibility = computed(() => {
    const root = this.visibleRoot();
    if (!root || this.chat()?.kind === GroupKind.dm) return false;
    return this.blocks.waiting() || (!this.chat() && this.loading() && this.blocks.hides(root));
  });
  protected readonly blockedRoot = computed(() => {
    const root = this.visibleRoot();
    return root && this.chat()?.kind !== GroupKind.dm && (this.waitingRootVisibility() || this.blocks.hides(root));
  });
  readonly forwardTopic = input<() => void>();
  protected readonly threadStats = computed(() => {
    const root = this.visibleRoot();
    if (!root) return;
    const info = 'chatId' in root ? root.threadInfo : this.store.threadSummary(root.id);
    if (!info && !('chatId' in root)) return;
    const replyCount = info?.replyCount ?? 0;
    return { replyCount, lastReplyAt: replyCount ? (info?.lastReplyAt ?? info?.lastReply?.createdAt) : undefined };
  });
  protected readonly icons = {
    archiveOffOutline,
    archiveOutline,
    arrowRedoOutline,
    searchOutline,
    chevronForward,
    notificationsOffOutline,
    notificationsOutline,
    exitOutline,
    personOutline,
    personRemoveOutline,
    linkOutline,
    createOutline,
    peopleOutline,
    personAddOutline,
    chatbubbleOutline,
    chatbubblesOutline,
    globeOutline,
    banOutline,
    closeOutline,
    cameraOutline,
    checkmarkOutline,
    settingsOutline,
    shieldCheckmarkOutline,
    imageOutline,
    videocamOutline,
    documentTextOutline,
    femaleOutline,
    maleOutline,
    lockClosedOutline,
  };
  private readonly api = inject(RpcApi);
  private readonly destroy = inject(DestroyRef);
  private loadVersion = 0;
  private presenceSettingsVersion = 0;
  private receiptSettingsVersion = 0;
  protected readonly person = computed(() => {
    if (this.threadId()) return;
    const chat = this.chatId() ? this.store.get(this.chatId()!) : undefined;
    return this.user() ?? (chat?.kind === GroupKind.dm ? chat.peer : undefined);
  });
  private releaseRelationship?: () => void;
  protected readonly relationshipQuery = computed(() => {
    const uid = this.person()?.uid;
    return uid && uid !== this.session.user()?.uid ? this.store.relationship(uid) : undefined;
  });
  protected readonly relationship = computed(() => this.relationshipQuery()?.value());
  // A cached relationship can still be displayed while its replacement is pending.
  private readonly relationshipKnown = computed(() => this.person() && !this.relationshipQuery()?.dirty());
  protected readonly id = computed(() => this.chatId() ?? this.relationship()?.dmChatId);
  protected readonly forumSpaceUrl = computed(() => this.session.user()?.forumSpaceUrl);
  protected readonly otherUser = computed(() => this.person() && this.person()!.uid !== this.session.user()?.uid);
  private readonly presenceSettingsUid = computed(() => {
    const person = this.person();
    return person && this.otherUser() && this.relationship()?.isFriend ? person.uid : undefined;
  });
  protected readonly navigation = inject(ConversationNavigation);
  protected readonly modals = inject(ModalController);
  protected readonly panels = inject(PanelNavigation);
  private readonly router = inject(Router);
  private readonly session = inject(SessionStore);
  private readonly presence = inject(Presence);
  private readonly blocks = inject(BlockedGroupMessages);
  protected readonly store = inject(ChatStore);
  private readonly lists = inject(ChatListStore);
  private readonly alerts = inject(AlertController);
  private readonly toasts = inject(ToastController);
  private readonly transloco = inject(TranslocoService);
  private readonly injector = inject(Injector);
  protected readonly chat = computed(() =>
    this.id() ? this.store.conversationInfo(this.id()!, this.threadId()) : undefined,
  );
  protected readonly groupAvatar = computed(() =>
    !this.threadId() && this.chat()?.kind === GroupKind.group ? this.chat()?.avatar : undefined,
  );
  protected previewAvatar(url: string) {
    return openMediaViewer(this.router, [{ kind: MediaKind.Image, url }], 0);
  }
  protected readonly chatState = computed(() => {
    const id = this.chatId();
    return id == null ? undefined : this.store.chatState(id);
  });
  protected async setArchived(id: SnowflakeID, archived: boolean) {
    const scope = this.scope();
    try {
      await this.store.setArchived(id, archived);
    } catch {
      if (scope.account !== this.session.user()?.uid) return;
      if (this.isCurrent(scope) && this.panelActive() && this.page() === DetailView.Info)
        return this.saveError().present();

      // The user can leave the panel while the archive request is in flight.
      const toast = await this.toasts.create({
        header: this.transloco.translate(archived ? 'chats.details.archive' : 'chats.content.unarchive'),
        message: this.transloco.translate('chats.details.saveFailed'),
        duration: 3000,
      });
      await toast.present();
    }
  }
  protected readonly notificationStatus = computed(() => {
    const id = this.chatId();
    const state = this.chatState();
    if (id == null || !state) return;
    if (!this.store.isMuted(id)) return { label: 'notificationPreferences.enabled', icon: notificationsOutline };
    const permanent = notificationPermanentlyMuted(this.chat()?.kind, state, this.store.notificationDefaults());
    return {
      label: permanent ? 'notificationPreferences.muted' : 'notificationPreferences.temporarilyMuted',
      icon: notificationsOffOutline,
    };
  });
  protected editNotifications(menu: ChatMute, id: SnowflakeID) {
    return this.perform(DetailAction.Notifications, () => menu.openDetails(id), true);
  }
  protected readonly memberPermissions = computed(() => {
    const member = this.membership.member();
    const group = this.membership.groupSpeakingMode();
    if (!member || !group) return;
    return { group, effective: effectiveSpeakingMode(member.role, group, member.speakingMode) };
  });
  protected readonly speakingMode = linkedSignal(() => this.chat()?.speakingMode);
  protected async saveSpeakingMode(mode: SpeakingMode | undefined) {
    if (!mode || mode === this.speakingMode() || !this.canManage() || this.busy()) return;
    const scope = this.scope();
    this.speakingMode.set(mode);
    await this.perform(DetailAction.Speaking, () => this.store.setSpeakingMode(this.id()!, mode), true);
    if (this.isCurrent(scope)) this.speakingMode.set(this.chat()?.speakingMode);
  }
  protected readonly loading = linkedSignal({ source: this.id, computation: () => false });
  protected readonly groupDetailsLoading = computed(() => {
    const chat = this.chat();
    // applyDetails writes the key even when the description is empty. A list summary has no such key.
    return this.loading() && chat?.kind === GroupKind.group && !('description' in chat);
  });
  protected readonly PresenceOverride = FriendPresenceOverride;
  protected readonly presenceOverride = linkedSignal({
    source: this.presenceSettingsUid,
    computation: (): FriendPresenceOverride | undefined => undefined,
  });
  protected readonly presenceOverrideLoading = linkedSignal({
    source: this.presenceSettingsUid,
    computation: () => false,
  });
  protected readonly presenceOverrideError = linkedSignal({
    source: this.presenceSettingsUid,
    computation: () => false,
  });
  protected readonly ReceiptOverride = FriendReadReceiptOverride;
  protected readonly receiptOverride = linkedSignal({
    source: this.presenceSettingsUid,
    computation: (): FriendReadReceiptOverride | undefined => undefined,
  });
  protected readonly receiptOverrideLoading = linkedSignal({
    source: this.presenceSettingsUid,
    computation: () => false,
  });
  protected readonly receiptOverrideError = linkedSignal({
    source: this.presenceSettingsUid,
    computation: () => false,
  });
  protected readonly Action = DetailAction;
  protected readonly visibilityOptions = Object.values(MembershipMessageVisibility);
  protected readonly speakingOptions = Object.values(SpeakingMode);
  protected readonly membershipVisibility = linkedSignal(() => {
    const id = this.id();
    return id ? this.store.membershipPolicy(id)?.visibility : undefined;
  });

  protected async saveMembershipVisibility(value: unknown) {
    if (!this.canManage() || this.busy() || !this.visibilityOptions.includes(value as MembershipMessageVisibility))
      return;
    const visibility = value as MembershipMessageVisibility;
    if (visibility === this.membershipVisibility()) return;
    const chatId = this.id()!;
    const scope = this.scope();
    const account = this.session.user()?.uid;
    const previous = this.membershipVisibility();
    this.membershipVisibility.set(visibility);
    await this.perform(
      DetailAction.MembershipVisibility,
      async () => {
        await firstValueFrom(this.api.groups.update({ chatId, membershipMessageVisibility: visibility }));
        if (account === this.session.user()?.uid) await this.store.refreshMembershipPolicy(chatId);
      },
      true,
    );
    if (account === this.session.user()?.uid && this.isCurrent(scope))
      this.membershipVisibility.set(this.store.membershipPolicy(chatId)?.visibility ?? previous);
  }

  private readonly accountId = computed(() => this.session.user()?.uid);
  private readonly scope = computed(() => ({
    chatId: this.chatId(),
    threadId: this.threadId(),
    uid: this.user()?.uid,
    groupId: this.sourceGroupId(),
    account: this.accountId(),
  }));
  // Ordinary profile routes already loaded users.get. DMs and requests start with a summary.
  private readonly profileUid = computed(() => this.person()?.uid);
  private readonly profileSnapshot = linkedSignal({
    source: () => ({ user: this.user(), scope: this.scope(), uid: this.profileUid() }),
    computation: (
      { user },
      previous,
    ): { profile: UserProfile; version?: number; membershipPending: boolean } | undefined => {
      // A snapshot from the last panel cannot describe a new source group or account.
      if (!user || previous?.source.user === user || !('medals' in user)) return;
      return { profile: user, version: this.profileReadVersion(), membershipPending: this.membershipPending() };
    },
  });
  protected readonly profile = computed(() => this.profileSnapshot()?.profile);
  protected readonly profileError = linkedSignal({ source: this.scope, computation: () => false });
  protected readonly needsProfile = computed(
    () =>
      this.profileUid() != null && (!this.user() || !!this.friendRequest()) && !this.profile() && !this.profileError(),
  );
  private profileRequest?: ReturnType<typeof this.scope>;
  protected readonly membership = profileMembership(
    this.sourceGroupId,
    this.profile,
    computed(() => this.profileSnapshot()?.version),
    computed(() => !!this.profileSnapshot()?.membershipPending),
    this.panelActive,
  );
  protected readonly sourceMembership = this.membership.source;
  protected readonly requestHandled = linkedSignal({ source: this.friendRequest, computation: () => false });
  protected readonly incoming = computed(() => {
    const request = this.friendRequest();
    return (
      !this.requestHandled() &&
      request?.direction === FriendRequestDirection.incoming &&
      (request.status === FriendRequestStatus.pending || request.status === FriendRequestStatus.archived)
    );
  });
  protected readonly pending = linkedSignal({
    source: this.scope,
    computation: (): DetailAction | undefined => undefined,
  });
  protected readonly busy = computed(() => this.pending() != null);
  protected readonly subscriptionError = linkedSignal({ source: this.scope, computation: () => false });
  protected readonly error = linkedSignal({ source: this.scope, computation: () => false });
  protected readonly View = DetailView;
  private readonly detailAnimations = new Map<HTMLElement, { entering: boolean; finish: () => void }>();
  private detailVisited = false;
  protected animateDetail(event: AnimationCallbackEvent, entering: boolean) {
    const element = event.target as HTMLElement;
    for (const [target, animation] of this.detailAnimations) {
      if (target === element || animation.entering === entering) animation.finish();
    }
    // Direct links enter with the outer panel. Subsequent steps slide even if the overview was skipped.
    const initial = !this.detailVisited && !this.overviewVisited();
    this.detailVisited = true;
    if (reducedMotion() || this.panels.nativeTransition() || initial) {
      event.animationComplete();
      return;
    }
    const animation = panelSlide(element, entering, this.panels.backwards());
    const finish = () => {
      this.detailAnimations.delete(element);
      unregister();
      animation.destroy();
      for (const property of ['pointer-events', 'z-index', 'transform']) element.style.removeProperty(property);
      event.animationComplete();
    };
    const unregister = this.destroy.onDestroy(finish);
    this.detailAnimations.set(element, { entering, finish });
    animation.onFinish(finish, { oneTimeCallback: true });
    void animation.play();
  }
  protected readonly overviewVisited = linkedSignal({ source: this.scope, computation: () => false });
  protected readonly page = linkedSignal<DetailPage>(() => {
    this.scope();
    return this.unavailable() ? DetailView.Info : this.view();
  });
  protected readonly currentSection = computed(() => detailSection(this.page()));
  protected readonly waitingForManagement = computed(() => {
    const page = this.page();
    if (page === DetailView.MemberManagement || page === DetailView.MemberSpeaking)
      return this.panelLoading() || this.membership.member() === undefined;
    return managementPages.has(page) && !this.canManage() && this.loading();
  });
  private readonly linksPage = viewChild('linksPage', { read: ElementRef<HTMLElement> });
  private readonly reviewsPage = viewChild('reviewsPage', { read: ElementRef<HTMLElement> });
  private readonly overviewScroll = linkedSignal({ source: this.scope, computation: () => 0 });
  private readonly overview = viewChild.required<IonContent>('overview');
  protected readonly Kind = GroupKind;
  protected readonly Field = GroupField;
  protected readonly canManage = computed(
    () => !this.threadId() && this.chat()?.kind === GroupKind.group && this.chat()?.myRole === GroupRole.admin,
  );
  protected readonly AttachmentKind = ChatAttachmentKindFilter;
  private readonly actionError = viewChild.required<IonToast>('actionError');
  private readonly saveError = viewChild.required<IonToast>('saveError');
  protected readonly subscription = computed(() => {
    const root = this.threadId();
    return root ? this.store.subscription(this.id()!, root) : undefined;
  });
  protected readonly cachedSubscription = computed(() => {
    const root = this.threadId();
    return root ? this.store.cachedSubscription(this.id()!, root) : undefined;
  });
  private readonly waitingRelationship = computed(() => {
    const query = this.relationshipQuery();
    return !!query && !query.value() && !query.error();
  });
  protected readonly waitingActions = computed(() => {
    if (this.threadId()) return !this.cachedSubscription() && !this.subscriptionError();
    if (this.waitingRelationship()) return true;
    if (!this.currentConversation()) return this.panelLoading() && !this.person();
    return (
      this.loading() &&
      (!this.chat() || this.chatState()?.archived == null || (this.chat()?.kind === GroupKind.dm && !this.person()))
    );
  });
  protected readonly threadMuted = threadMuted;
  protected readonly avatarEntry = computed(() =>
    conversationAvatar(
      this.chat() ?? (this.person() ? { kind: GroupKind.dm, peer: this.person() } : undefined),
      this.blockedRoot() ? undefined : this.visibleRoot(),
      !!this.threadId(),
    ),
  );
  protected readonly edits = linkedSignal({
    source: this.scope,
    computation: (): Record<GroupField, { value: string } | undefined> => ({ name: undefined, description: undefined }),
  });
  protected readonly fields = form(this.edits);
  private readonly discardChanges = inject(DiscardChanges);
  private leaveConfirmation?: Promise<boolean>;
  protected editingField = GroupField.Name;
  protected readonly avatarProgress = linkedSignal({ source: this.scope, computation: () => 0 });
  constructor() {
    effect((onCleanup) => {
      const path = this.panelPath();
      if (path) onCleanup(this.panels.registerLeaveCheck(path, () => this.canLeave()));
    });
    let previousTab: HTMLElement | undefined;
    afterRenderEffect((onCleanup) => {
      const reviews = this.page() === DetailView.Review;
      const next = (reviews ? this.reviewsPage() : this.linksPage())?.nativeElement;
      const from = previousTab;
      previousTab = next;
      if (!from || !next || from === next || this.panels.nativeTransition()) return;
      const cancel = switchPages(from, next, !reviews);
      if (cancel) onCleanup(cancel);
    });
    registerEscape(() => {
      const edits = this.edits();
      const field = edits[this.editingField]
        ? this.editingField
        : Object.values(GroupField).find((field) => edits[field]);
      if (!field) return this.busy();
      return this.escapeEdit(field);
    });
    effect(() => {
      if (this.page() === DetailView.Info) this.overviewVisited.set(true);
    });
    afterRenderEffect(() => {
      if (this.page() === DetailView.Info) {
        const scroll = this.overviewScroll();
        untracked(() => {
          void this.overview().scrollToPoint(0, scroll, 0);
        });
      }
    });

    effect(() => {
      const page = this.page();
      if (!this.chatId() && (this.panelLoading() || this.retryPanel())) return;
      if (
        ((page === DetailView.MemberManagement || page === DetailView.MemberSpeaking) &&
          this.membership.member() === null) ||
        (page === DetailView.MemberSpeaking && this.membership.member()?.role === GroupRole.admin) ||
        ((page === ChatAttachmentKindFilter.image ||
          page === ChatAttachmentKindFilter.video ||
          page === ChatAttachmentKindFilter.other) &&
          !this.id() &&
          this.relationshipKnown()) ||
        (page === DetailView.Members && !this.threadId() && (this.user() || this.chat()?.kind === GroupKind.dm)) ||
        (page === DetailView.CommonGroups && !this.otherUser() && (this.person() || this.chat())) ||
        (page === DetailView.Privacy &&
          !this.presenceSettingsUid() &&
          (this.relationshipKnown() || (this.chat() && !this.person()))) ||
        (managementPages.has(page) &&
          !this.canManage() &&
          (this.chat()?.kind === GroupKind.dm ||
            this.threadId() != null ||
            this.chat()?.myRole != null ||
            (this.chatId() != null && this.store.groupReadDenied(this.chatId()!))))
      ) {
        this.page.set(DetailView.Info);
        this.edits.set({ name: undefined, description: undefined });
        const path = this.panelPath();
        if (path)
          untracked(() => {
            if (page === DetailView.MemberManagement || page === DetailView.MemberSpeaking)
              void this.panels.returnToOverview(path);
            else void this.panels.replacePage(path, DetailView.Info);
          });
      }
    });
    this.store.privacyOverrides$.pipe(takeUntilDestroyed()).subscribe(({ kind, uid, share }) => {
      if (!this.presenceSettingsUid() || (uid != null && uid !== this.presenceSettingsUid())) return;
      if (kind === PrivacyExceptionKind.presence) {
        this.presenceSettingsVersion++;
        this.presenceOverride.set(
          share == null
            ? FriendPresenceOverride.inherit
            : share
              ? FriendPresenceOverride.share
              : FriendPresenceOverride.hide,
        );
        this.presenceOverrideLoading.set(false);
        this.presenceOverrideError.set(false);
      } else {
        this.receiptSettingsVersion++;
        this.receiptOverride.set(
          share == null
            ? FriendReadReceiptOverride.inherit
            : share
              ? FriendReadReceiptOverride.share
              : FriendReadReceiptOverride.hide,
        );
        this.receiptOverrideLoading.set(false);
        this.receiptOverrideError.set(false);
      }
    });
    effect(() => {
      if (this.panelActive() && this.page() === DetailView.Info && this.needsProfile())
        untracked(() => void this.loadProfile());
    });
    inject(Connection)
      .resync$.pipe(takeUntilDestroyed())
      .subscribe((reason) => {
        if (this.panelActive()) void this.load();
        if (reason === ResyncReason.Connected && this.profileError()) this.profileError.set(false);
      });
    effect((onCleanup) => {
      const query = this.relationshipQuery();
      if (!this.panelActive() || !query) return;
      const release = query.activate();
      this.releaseRelationship = release;
      onCleanup(() => {
        this.releaseRelationship = undefined;
        release();
      });
    });
    effect(() => {
      if (this.presenceSettingsUid() == null) {
        this.presenceSettingsVersion++;
        this.receiptSettingsVersion++;
        return;
      }
      if (!this.panelActive() || this.page() !== DetailView.Privacy) return;
      if (this.presenceOverride() == null && !this.presenceOverrideLoading() && !this.presenceOverrideError())
        untracked(() => void this.loadFriendPresenceSettings());
      if (this.receiptOverride() == null && !this.receiptOverrideLoading() && !this.receiptOverrideError())
        untracked(() => void this.loadFriendReadReceiptSettings());
    });
    effect(() => {
      if (!this.panelActive() || this.unavailable()) return;
      this.scope();
      if (this.threadId() && !this.subscription()) untracked(() => this.loadSubscription());
      else this.subscriptionError.set(false);
    });
    effect(() => {
      this.id();
      if (this.panelActive() && !this.unavailable()) untracked(() => void this.load());
    });
  }
  protected async loadProfile() {
    const uid = this.profileUid();
    if (uid == null) return;
    const scope = this.scope();
    if (this.profileRequest === scope) return;
    this.profileRequest = scope;
    const current = () => this.isCurrent(scope) && uid === this.profileUid();
    this.profileError.set(false);
    try {
      const { result, version, membershipPending } = this.store.getProfile(uid, scope.groupId);
      const profile = await firstValueFrom(result.pipe(takeUntilDestroyed(this.destroy)));
      if (current()) this.profileSnapshot.set({ profile, version, membershipPending });
    } catch {
      if (current()) this.profileError.set(true);
    } finally {
      if (this.profileRequest === scope) this.profileRequest = undefined;
    }
  }

  protected retryOverview() {
    if (this.error()) void this.load();
    if (this.subscriptionError()) this.loadSubscription();
    const relationship = this.relationshipQuery();
    if (relationship?.error()) void relationship.refresh();
  }

  protected loadSubscription() {
    const scope = this.scope();
    if (!scope.threadId) return;
    this.subscriptionError.set(false);
    void this.store
      .loadSubscription(scope.chatId!, scope.threadId, () => this.isCurrent(scope) && this.panelActive())
      .catch(() => {
        if (this.isCurrent(scope)) this.subscriptionError.set(true);
      });
  }

  protected async load() {
    const version = ++this.loadVersion;
    const id = this.id();
    if (!id) return;
    this.loading.set(true);
    this.error.set(false);
    try {
      const active = () => !this.destroy.destroyed && this.panelActive() && this.id() === id;
      const chat = this.store.get(id);
      if (chat?.kind === GroupKind.dm && chat.peer && this.store.chatState(id)?.archived != null)
        await this.store.ensure(id, active);
      else await this.store.ensureDetails(id, active);
    } catch {
      if (version === this.loadVersion && !this.destroy.destroyed) this.error.set(true);
    } finally {
      if (version === this.loadVersion) this.loading.set(false);
    }
  }
  protected async loadFriendPresenceSettings() {
    const uid = this.presenceSettingsUid();
    if (uid == null) return;
    const version = ++this.presenceSettingsVersion;
    this.presenceOverrideLoading.set(true);
    this.presenceOverrideError.set(false);
    try {
      const settings = await firstValueFrom(
        this.api.friends.getPresenceSettings({ uid }).pipe(takeUntilDestroyed(this.destroy)),
      );
      if (version === this.presenceSettingsVersion && uid === this.presenceSettingsUid() && !this.destroy.destroyed)
        this.presenceOverride.set(settings.override);
    } catch {
      if (version === this.presenceSettingsVersion && uid === this.presenceSettingsUid() && !this.destroy.destroyed)
        this.presenceOverrideError.set(true);
    } finally {
      if (version === this.presenceSettingsVersion && uid === this.presenceSettingsUid())
        this.presenceOverrideLoading.set(false);
    }
  }

  protected async loadFriendReadReceiptSettings() {
    const uid = this.presenceSettingsUid();
    if (uid == null) return;
    const version = ++this.receiptSettingsVersion;
    this.receiptOverrideLoading.set(true);
    this.receiptOverrideError.set(false);
    try {
      const settings = await firstValueFrom(
        this.api.friends.getReadReceiptSettings({ uid }).pipe(takeUntilDestroyed(this.destroy)),
      );
      if (version === this.receiptSettingsVersion && uid === this.presenceSettingsUid() && !this.destroy.destroyed)
        this.receiptOverride.set(settings.override);
    } catch {
      if (version === this.receiptSettingsVersion && uid === this.presenceSettingsUid() && !this.destroy.destroyed)
        this.receiptOverrideError.set(true);
    } finally {
      if (version === this.receiptSettingsVersion && uid === this.presenceSettingsUid())
        this.receiptOverrideLoading.set(false);
    }
  }

  protected async saveFriendReadReceiptOverride(value: unknown) {
    if (
      this.busy() ||
      this.receiptOverrideLoading() ||
      !Object.values(FriendReadReceiptOverride).includes(value as FriendReadReceiptOverride)
    )
      return;
    const uid = this.presenceSettingsUid();
    if (uid == null) return;
    const override = value as FriendReadReceiptOverride;
    const previous = this.receiptOverride();
    if (override === previous) return;
    this.receiptOverride.set(override);
    const scope = this.scope();
    const saved = await this.perform(
      DetailAction.ReadReceipt,
      async () => {
        const settings = await firstValueFrom(this.api.friends.updateReadReceiptSettings({ uid, override }));
        this.store.invalidateReadReceiptPrivacy(uid);
        if (this.isCurrent(scope) && uid === this.presenceSettingsUid()) {
          this.receiptOverride.set(settings.override);
          this.store.publishPrivacyOverride(
            PrivacyExceptionKind.readReceipts,
            uid,
            settings.override === FriendReadReceiptOverride.inherit
              ? undefined
              : settings.override === FriendReadReceiptOverride.share,
          );
        }
      },
      true,
    );
    if (!saved && this.isCurrent(scope) && uid === this.presenceSettingsUid()) this.receiptOverride.set(previous);
  }

  protected async saveFriendPresenceOverride(value: unknown) {
    if (
      this.busy() ||
      this.presenceOverrideLoading() ||
      !Object.values(FriendPresenceOverride).includes(value as FriendPresenceOverride)
    )
      return;
    const uid = this.presenceSettingsUid();
    if (uid == null) return;
    const override = value as FriendPresenceOverride;
    const previous = this.presenceOverride();
    if (override === previous) return;
    this.presenceOverride.set(override);
    const scope = this.scope();
    const saved = await this.perform(
      DetailAction.Presence,
      async () => {
        const settings = await firstValueFrom(this.api.friends.updatePresenceSettings({ uid, override }));
        this.presence.invalidateUsers([uid]);
        if (this.isCurrent(scope) && uid === this.presenceSettingsUid()) {
          this.presenceOverride.set(settings.override);
          this.store.publishPrivacyOverride(
            PrivacyExceptionKind.presence,
            uid,
            settings.override === FriendPresenceOverride.inherit
              ? undefined
              : settings.override === FriendPresenceOverride.share,
          );
        }
      },
      true,
    );
    if (!saved && this.isCurrent(scope) && uid === this.presenceSettingsUid()) this.presenceOverride.set(previous);
  }

  protected edit(field: GroupField) {
    if (!this.canManage() || this.busy()) return;
    this.edits.update((edits) => ({ ...edits, [field]: { value: this.chat()?.[field] ?? '' } }));
    this.editingField = field;
    afterNextRender(() => this.fields[field]?.value().focusBoundControl(), { injector: this.injector });
  }
  protected cancelEdit(field: GroupField) {
    this.edits.update((edits) => ({ ...edits, [field]: undefined }));
  }
  protected editKeydown(event: KeyboardEvent, field: GroupField) {
    if (event.isComposing || this.busy()) return;
    if (event.key === 'Enter' && field === GroupField.Name) {
      event.preventDefault();
      void this.save(field);
    }
  }
  private async escapeEdit(field: GroupField) {
    await this.discardEdits([field]);
    return true;
  }
  private canLeave() {
    this.leaveConfirmation ??= this.discardEdits().finally(() => {
      this.leaveConfirmation = undefined;
    });
    return this.leaveConfirmation;
  }
  protected async discardEdits(fields = Object.values(GroupField)) {
    const edits = this.edits();
    if (!fields.some((field) => edits[field])) return true;
    if (this.busy()) return false;
    const scope = this.scope();
    const changed = fields.some((field) => edits[field] && edits[field]!.value !== (this.chat()?.[field] ?? ''));
    if (changed && !(await this.discardChanges.confirm())) return false;
    if (!this.isCurrent(scope) || this.edits() !== edits) return false;
    for (const field of fields) this.cancelEdit(field);
    return true;
  }
  private isCurrent(scope: ReturnType<typeof this.scope>) {
    return !this.destroy.destroyed && scope === this.scope();
  }

  private async perform(action: DetailAction, operation: () => Promise<unknown>, saving = false) {
    if (this.busy()) return false;
    const scope = this.scope();
    this.pending.set(action);
    try {
      await operation();
      return this.isCurrent(scope);
    } catch {
      if (this.isCurrent(scope)) await (saving ? this.saveError() : this.actionError()).present();
      return false;
    } finally {
      if (this.isCurrent(scope)) this.pending.set(undefined);
    }
  }

  protected openOriginal() {
    return this.navigation.open(this.chatId()!, undefined, this.threadId());
  }

  protected async setThreadNotifications(event: ToggleCustomEvent) {
    const scope = this.scope();
    const status = this.subscription();
    if (status?.subscribed && !status.archived)
      await this.perform(
        DetailAction.Notifications,
        () => this.store.setThreadMuted(scope.chatId!, scope.threadId!, !event.detail.checked),
        true,
      );
    // A fast failure can roll back before Angular renders the optimistic value.
    const current = this.cachedSubscription();
    if (this.isCurrent(scope) && current) event.target.checked = !threadMuted(current);
  }

  protected updateThread() {
    const status = this.subscription();
    if (!status) return;
    return this.perform(DetailAction.Thread, () =>
      status.subscribed
        ? this.store.setThreadArchived(this.id()!, this.threadId()!, !status.archived)
        : this.store.subscribeThread(this.id()!, this.threadId()!),
    );
  }
  private async refreshDetails(chatId: SnowflakeID) {
    this.store.invalidate();
    await this.store.ensureDetails(chatId);
    this.lists.refreshChats();
  }
  protected async save(field: GroupField) {
    if (!this.canManage() || this.busy()) return;
    const value = this.edits()[field]?.value;
    if (value == null || (field === GroupField.Name && !value.trim())) return;
    const chatId = this.id()!;
    if (value === (this.chat()?.[field] ?? '')) {
      this.cancelEdit(field);
      return;
    }
    if (
      await this.perform(
        field === GroupField.Name ? DetailAction.Name : DetailAction.Description,
        async () => {
          await firstValueFrom(this.api.groups.update({ chatId, [field]: value }));
          await this.refreshDetails(chatId);
        },
        true,
      )
    )
      this.cancelEdit(field);
  }
  protected avatar(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !this.canManage() || this.busy()) return;
    const chatId = this.id()!;
    const scope = this.scope();
    this.avatarProgress.set(0);
    return this.perform(
      DetailAction.Avatar,
      async () => {
        const dimensions = await mediaDimensions(file);
        const upload = await firstValueFrom(
          this.api.groups.createAvatarUploadUrl({
            chatId,
            filename: file.name,
            contentType: file.type,
            size: file.size,
            ...dimensions,
          }),
        );
        await uploadBlob(upload.uploadUrl, file, upload.uploadHeaders, undefined, (value) => {
          if (this.isCurrent(scope)) this.avatarProgress.set(value);
        });
        await firstValueFrom(this.api.groups.update({ chatId, avatarImageId: upload.imageId }));
        await this.refreshDetails(chatId);
      },
      true,
    );
  }
  protected async leave() {
    if (this.busy()) return;
    const scope = this.scope();
    const chatId = this.id()!;
    const person = this.person();
    const isDm = !!person;
    const alert = await this.alerts.create({
      header: this.transloco.translate(isDm ? 'chats.details.leaveDmTitle' : 'chats.details.leaveGroupTitle'),
      buttons: [
        { text: this.transloco.translate('common.cancel'), role: 'cancel' },
        {
          text: this.transloco.translate(isDm ? 'chats.details.leaveDmAction' : 'chats.details.leaveGroupAction'),
          role: 'confirm',
        },
      ],
    });
    await alert.present();
    if ((await alert.onDidDismiss()).role !== 'confirm' || !this.isCurrent(scope)) return;
    if (
      await this.perform(DetailAction.Leave, async () => {
        const uid = this.session.user()!.uid;
        await firstValueFrom(
          isDm ? this.api.friends.remove({ uid: person!.uid }) : this.api.groups.removeMember({ chatId, uid }),
        );
        if (isDm) this.store.invalidateReadReceiptPrivacy(person!.uid);
        else if (this.session.user()?.uid === uid) this.joinRequests.removeChat(chatId);
        this.lists.refreshChats();
        if (person) await this.store.relationship(person.uid).refresh();
      })
    ) {
      if (!this.user()) {
        if (await this.router.navigate(['/chats'])) await dismissChatOverlays(this.modals);
      }
    }
  }
  protected readonly MemberAction = MemberAction;
  protected async changeMemberMode(radios: IonRadioGroup, mode: SpeakingMode) {
    await this.manageMember(mode);
    radios.value = this.membership.member()?.speakingMode;
  }
  protected async manageMember(action: MemberAction | SpeakingMode) {
    const member = this.membership.member();
    const scope = this.scope();
    const chatId = scope.groupId;
    if (!member || !chatId || this.busy()) return;
    const page = this.page();
    if (action === MemberAction.Remove || action === MemberAction.Role) {
      if (page !== DetailView.MemberManagement) return;
    } else if (page !== DetailView.MemberSpeaking || member.role === GroupRole.admin || action === member.speakingMode)
      return;
    if (action === MemberAction.Role) {
      const key = member.role === GroupRole.admin ? 'chats.members.demoteTitle' : 'chats.members.promoteTitle';
      const alert = await this.alerts.create({
        header: this.transloco.translate(key, { name: member.username || member.uid }),
        buttons: [
          { text: this.transloco.translate('common.cancel'), role: 'cancel' },
          { text: this.transloco.translate('common.confirm'), role: 'confirm' },
        ],
      });
      await alert.present();
      if ((await alert.onDidDismiss()).role !== 'confirm') return;
    }
    const removal =
      action === MemberAction.Remove ? await confirmMemberRemoval(this.alerts, this.transloco, member) : undefined;
    if (
      !this.isCurrent(scope) ||
      this.page() !== page ||
      this.membership.member() !== member ||
      (action === MemberAction.Remove && !removal)
    )
      return;
    const saved = await this.perform(
      DetailAction.Member,
      () => {
        if (action === MemberAction.Remove) return this.store.removeMember(chatId, member.uid, removal?.deleteMessages);
        if (action === MemberAction.Role)
          return this.store.setMemberRole(
            chatId,
            member.uid,
            member.role === GroupRole.admin ? GroupRole.member : GroupRole.admin,
          );
        return this.store.setMemberSpeakingMode(chatId, member.uid, action);
      },
      true,
    );
    if (!saved && this.isCurrent(scope)) void this.membership.refresh();
  }
  protected async openPage(page: DetailPage) {
    if (this.busy()) return;
    if (page === DetailView.Privacy && !this.presenceSettingsUid()) return;
    if (managementPages.has(page) && !this.canManage()) return;
    const current = this.page();
    if (current === page) return;
    if (this.currentSection() === DetailView.Invites && detailSection(page) === DetailView.Invites) {
      await this.panels.replacePage(this.panelPath()!, page);
      return;
    }
    const scope = this.scope();
    if (current === DetailView.Info) {
      const scroll = await this.overview().getScrollElement();
      if (!this.isCurrent(scope)) return;
      this.overviewScroll.set(scroll.scrollTop);
    }
    await this.panels.updatePage(page);
  }

  protected back() {
    if (!this.busy()) void this.panels.back();
  }

  protected close() {
    if (!this.busy()) void this.panels.close();
  }
  protected async reviewRequest() {
    const request = this.friendRequest();
    if (!request || !this.incoming() || this.busy()) return;
    const scope = this.scope();
    const alert = await this.alerts.create({
      header: this.transloco.translate('chats.details.reviewRequest'),
      message: request.from.username,
      buttons: [
        { text: this.transloco.translate('common.cancel'), role: 'cancel' },
        { text: this.transloco.translate('chats.details.reject'), role: 'reject' },
        { text: this.transloco.translate('chats.details.accept'), role: 'accept' },
      ],
    });
    await alert.present();
    const { role } = await alert.onDidDismiss();
    if ((role !== 'accept' && role !== 'reject') || !this.isCurrent(scope) || request !== this.friendRequest()) return;
    const action = role === 'accept' ? FriendRequestAction.Accept : FriendRequestAction.Reject;
    const done = await this.perform(
      DetailAction.ReviewRequest,
      async () => {
        try {
          await this.lists.decideRequest(request.id, action, this.releaseRelationship);
        } catch (error) {
          if (!(error instanceof RpcError && error.code === RpcErrorCode.Conflict)) throw error;
          if (!this.isCurrent(scope) || request !== this.friendRequest()) return;
          // The request is final, but another device may have made the opposite decision.
          this.requestHandled.set(true);
          await this.store.refreshRelationship(request.from.uid);
          const relationship = this.relationship();
          if (this.isCurrent(scope) && this.relationshipKnown() && relationship?.isFriend)
            this.lists.refreshFriendChat(relationship.dmChatId);
        }
      },
      true,
    );
    if (done && request === this.friendRequest() && !this.requestHandled()) this.back();
  }

  protected messageUser() {
    const id = this.id();
    if (id) return this.navigation.open(id);
    return Promise.resolve();
  }
  protected async addFriend() {
    const user = this.person();
    if (!user || !this.relationship() || this.busy()) return;
    const scope = this.scope();
    await this.perform(DetailAction.AddFriend, async () => {
      const relation = this.relationship()!;
      const info = await firstValueFrom(
        this.api.friends.getAddInfo({ uid: user.uid }).pipe(takeUntilDestroyed(this.destroy)),
      );
      if (!this.isCurrent(scope)) return;
      const unavailable = relation.hasPendingOutgoingRequest
        ? this.transloco.translate('chats.content.friendRequestSent')
        : relation.blocking
          ? this.transloco.translate('chats.details.blockedFirst')
          : relation.blockedBy || info.mode === FriendAddVerificationMode.forbid
            ? this.transloco.translate('chats.details.notAccepting')
            : undefined;
      const needsMessage = !unavailable && info.mode !== FriendAddVerificationMode.direct;
      const alert = await this.alerts.create({
        header: unavailable ?? this.transloco.translate('chats.details.addFriend'),
        message: needsMessage
          ? (info.question ?? this.transloco.translate('chats.details.verificationMessage'))
          : undefined,
        inputs: needsMessage
          ? [
              {
                name: 'message',
                type: 'text',
                placeholder: this.transloco.translate('chats.details.verificationPlaceholder'),
              },
            ]
          : [],
        buttons: unavailable
          ? [{ text: this.transloco.translate('common.okay'), role: 'cancel' }]
          : [
              { text: this.transloco.translate('common.cancel'), role: 'cancel' },
              { text: this.transloco.translate('common.add'), role: 'confirm' },
            ],
      });
      await alert.present();
      const result = await alert.onDidDismiss<{ values?: { message?: string } }>();
      if (result.role !== 'confirm' || !this.isCurrent(scope)) return;
      const request = await firstValueFrom(
        this.api.friends.createRequest({
          toUid: user.uid,
          message: result.data?.values?.message?.trim() || undefined,
        }),
      );
      if (request.status === FriendRequestStatus.accepted) this.lists.refreshFriendChat(request.dmChatId);
      await this.store.relationship(user.uid).refresh();
    });
  }
  protected async blockUser() {
    const user = this.person();
    if (!user || !this.relationship() || this.busy()) return;
    const scope = this.scope();
    const blocking = this.relationship()!.blocking;
    const alert = await this.alerts.create({
      cssClass: blocking ? undefined : 'block-user-confirmation',
      header: this.transloco.translate(blocking ? 'chats.details.unblockTitle' : 'chats.details.blockTitle'),
      buttons: [
        { text: this.transloco.translate('common.cancel'), role: 'cancel' },
        { text: this.transloco.translate('common.confirm'), role: 'confirm', cssClass: 'confirm-action' },
      ],
    });
    await alert.present();
    if ((await alert.onDidDismiss()).role !== 'confirm' || !this.isCurrent(scope)) return;
    await this.perform(DetailAction.Block, async () => {
      await firstValueFrom(
        blocking ? this.api.blocks.delete({ uid: user.uid }) : this.api.blocks.create({ uid: user.uid }),
      );
      if (scope.account !== this.accountId()) return;
      this.blocks.setBlocked(user.uid, !blocking);
      this.store.invalidateReadReceiptPrivacy(user.uid);
      this.lists.refreshChats();
      await this.store.relationship(user.uid).refresh();
    });
  }
}
