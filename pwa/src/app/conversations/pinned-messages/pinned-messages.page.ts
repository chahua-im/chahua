import {
  ChangeDetectorRef,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import {
  type ReorderEndEventDetail,
  IonAlert,
  IonButton,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonReorder,
  IonReorderGroup,
  IonToast,
  IonButtons,
  IonContent,
  IonHeader,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { chatbubbles } from 'ionicons/icons';
import { GroupKind, GroupRole, type MessageResponse } from '../../../generated/models';
import { Connection } from '../../api/connection';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { ConversationNavigation } from '../conversation-navigation';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { byPinTime } from '../../chats/chat-pins';
import { ChatAvatar } from '../../chats/chat-avatar/chat-avatar';
import { ChatDatePipe } from '../../chats/chat-date.pipe';
import { profileRoute } from '../../navigation/profile-route';
import { ChatChangeKind, ChatStore } from '../../chats/chat-store';
import { MessagePreview } from '../../messages/message-preview/message-preview';
import { pinOffOutline } from '../../messages/pin-off-outline';
import { PageBack } from '../../navigation/page-back';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { SessionStore } from '../../session/session-store';
import { LoadError } from '../../ui/load-error/load-error';

@Component({
  selector: 'app-pinned-messages',
  templateUrl: './pinned-messages.page.html',
  styleUrl: './pinned-messages.page.scss',
  imports: [
    ChatAvatar,
    ChatDatePipe,
    RouterLink,
    IonAlert,
    IonButton,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonReorder,
    IonReorderGroup,
    IonToast,
    ContentScrollbars,
    TranslocoPipe,
    LoadError,
    PageBack,
    IonButtons,
    IonContent,
    IonHeader,
    IonSpinner,
    IonTitle,
    IonToolbar,
    MessagePreview,
  ],
})
export class PinnedMessagesPage {
  protected readonly profileRoute = profileRoute;
  protected readonly threadIcon = chatbubbles;
  protected readonly unpinIcon = pinOffOutline;
  private readonly chat = computed(() => this.chatInfo.conversationInfo(this.id(), this.threadId()));
  protected readonly profileGroupId = computed(() => (this.chat()?.kind === GroupKind.group ? this.id() : undefined));
  readonly id = input.required<SnowflakeID, string>({ transform: encodeId });
  readonly threadId = input<SnowflakeID | undefined, string | undefined>(undefined, {
    transform: (id) => (id ? encodeId(id) : undefined),
  });
  private readonly chatInfo = inject(ChatStore);
  protected readonly pins = computed(() => this.chatInfo.pins(this.id(), this.threadId()));
  protected readonly visible = computed(() => this.pins().visible());
  private readonly session = inject(SessionStore);
  private readonly hasPins = computed(() => this.visible().length > 0);
  protected readonly canManage = computed(() => {
    const chat = this.chat();
    if (chat?.kind !== GroupKind.dm) return chat?.myRole === GroupRole.admin;
    const uid = chat.peer?.uid;
    return !!uid && (uid === this.session.user()?.uid || !!this.chatInfo.relationship(uid).value()?.canDm);
  });
  protected readonly canSort = computed(() => this.visible().length >= 2 && this.canManage());
  protected readonly pendingUnpin = signal<SnowflakeID | undefined>(undefined);
  protected readonly removing = signal<SnowflakeID | undefined>(undefined);
  protected readonly draft = signal<SnowflakeID[] | undefined>(undefined);
  protected readonly rows = computed(() => {
    const draft = this.draft();
    const pins = this.visible();
    if (!draft) return pins;
    const byId = new Map(pins.map((pin) => [pin.id, pin]));
    return draft.flatMap((id) => byId.get(id) ?? []);
  });
  protected readonly saving = signal(false);
  protected readonly notice = signal<string | undefined>(undefined);
  private readonly navigation = inject(ConversationNavigation);
  private readonly destroyRef = inject(DestroyRef);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly active = signal(false);
  private version = 0;
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  protected readonly backHref = computed(
    () => `/chats/chat/${decodeId(this.id())}${this.threadId() ? `/thread/${decodeId(this.threadId()!)}` : ''}`,
  );
  constructor() {
    effect((onCleanup) => {
      const uid = this.chat()?.peer?.uid;
      if (this.active() && uid && uid !== this.session.user()?.uid && this.hasPins())
        onCleanup(this.chatInfo.relationship(uid).activate());
    });
    effect(() => {
      const draft = this.draft();
      if (!draft || this.saving()) return;
      const pins = this.visible();
      if (!this.canSort() || draft.length !== pins.length || pins.some((pin) => !draft.includes(pin.id))) {
        this.draft.set(undefined);
        this.notice.set('conversation.pinOrderChanged');
      }
    });
    effect(() => {
      this.id();
      this.threadId();
      untracked(() => this.activate());
    });
    inject(Connection)
      .resync$.pipe(takeUntilDestroyed())
      .subscribe(() => {
        if (this.active()) void this.load();
      });
    this.chatInfo.changes$.pipe(takeUntilDestroyed()).subscribe(({ kind, chatId }) => {
      if (this.active() && kind === ChatChangeKind.MessagePurge && chatId === this.id()) void this.load();
    });
    this.destroyRef.onDestroy(() => this.leave());
  }
  private activate() {
    this.active.set(true);
    this.resetActions();
    this.version++;
    void this.load();
  }
  ionViewDidEnter() {
    if (!this.active()) this.activate();
  }
  ionViewDidLeave() {
    this.leave();
    this.changeDetector.detectChanges();
  }
  private leave() {
    this.active.set(false);
    this.resetActions();
    this.version++;
    this.loading.set(false);
  }
  protected async load() {
    const version = this.version;
    this.loading.set(true);
    this.failed.set(false);
    try {
      await Promise.all([this.pins().ensure(), this.chatInfo.ensureDetails(this.id())]);
    } catch {
      if (version === this.version) this.failed.set(true);
    } finally {
      if (version === this.version) this.loading.set(false);
    }
  }
  private resetActions() {
    this.pendingUnpin.set(undefined);
    this.removing.set(undefined);
    this.draft.set(undefined);
    this.saving.set(false);
    this.notice.set(undefined);
  }
  protected startSorting() {
    this.draft.set(this.visible().map((pin) => pin.id));
  }
  protected reorder({ detail }: CustomEvent<ReorderEndEventDetail>) {
    const draft = this.draft();
    if (!draft || this.saving() || detail.from === detail.to) {
      detail.complete(false);
      return;
    }
    this.draft.set(detail.complete([...draft]));
  }
  protected restoreOrder() {
    const ids = [...this.visible()].sort(byPinTime).map((pin) => pin.id);
    this.draft.set(ids);
  }
  protected async saveOrder() {
    const draft = this.draft();
    if (!draft || this.saving() || !this.canSort()) return;
    if (this.visible().every((pin, i) => pin.id === draft[i]) && draft.length === this.visible().length) {
      this.draft.set(undefined);
      return;
    }
    const version = this.version;
    const pins = this.pins();
    this.saving.set(true);
    try {
      await pins.reorder(draft);
      if (version === this.version) this.draft.set(undefined);
    } catch (error) {
      if (version !== this.version) return;
      if (error instanceof RpcError && error.code === RpcErrorCode.Conflict) {
        this.draft.set(undefined);
        this.notice.set('conversation.pinOrderChanged');
        pins.invalidate();
        await this.load();
      } else this.notice.set('conversation.pinOrderFailed');
    } finally {
      if (version === this.version) this.saving.set(false);
    }
  }
  protected async confirmUnpin(event: CustomEvent<{ role?: string }>) {
    const id = this.pendingUnpin();
    this.pendingUnpin.set(undefined);
    if (event.detail.role !== 'confirm' || !this.canManage() || this.draft()) return;
    const pin = this.visible().find((item) => item.id === id);
    if (!pin) return;
    const version = this.version;
    this.removing.set(pin.id);
    try {
      await this.pins().remove(pin);
      if (version === this.version) this.notice.set('messages.menu.notice.unpinned');
    } catch {
      if (version === this.version) this.notice.set('messages.menu.notice.failed');
    } finally {
      if (version === this.version) this.removing.set(undefined);
    }
  }
  protected openThread(rootId: SnowflakeID) {
    if (this.draft()) return;
    void this.navigation.open(this.id(), rootId);
  }
  protected locateMessage(message: MessageResponse) {
    if (this.draft()) return;
    void this.navigation.open(message.chatId, this.threadId() ?? message.replyRootId ?? undefined, message.id);
  }
}
