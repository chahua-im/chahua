import { computed, DestroyRef, effect, inject, Injector, Service, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { SwPush } from '@angular/service-worker';
import { ModalController } from '@ionic/angular';
import { translateSignal, TranslocoService } from '@jsverse/transloco';
import { filter, firstValueFrom, map, timeout } from 'rxjs';
import { RpcApi } from '../../generated/rpc-api';
import {
  ApiPushProvider,
  GroupKind,
  MessageType,
  ServerWsMessageType,
  type ConversationRef,
  type MessageResponse,
} from '../../generated/models';
import { Connection } from '../api/connection';
import { decodeId, encodeId, type SnowflakeID } from '../api/snowflake-id';
import { ChatListStore } from '../chats/chat-list-store';
import { BlockedGroupMessages } from '../chats/blocked-group-messages';
import { ChatStore } from '../chats/chat-store';
import { ConversationNavigation } from '../conversations/conversation-navigation';
import { MessageSync } from '../messages/message-sync';
import { PanelNavigation } from '../navigation/panel-navigation';
import { SessionStore } from '../session/session-store';
import { Preferences, readLocale } from '../settings/preferences';
import { isAppForeground } from './app-foreground';
import { notificationText, shouldNotify } from './notification-policy';

const ENABLED_KEY = 'chahua.notifications.enabled';
const ID = /^\d+$/;
const REGISTRATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export enum PushNotificationError {
  UnsupportedBrowser = 'unsupported_browser',
  PermissionDenied = 'permission_denied',
  ServiceWorkerUnavailable = 'service_worker_unavailable',
  SubscribeFailed = 'subscribe_failed',
  BackendSubscribeFailed = 'backend_subscribe_failed',
  UnsubscribeFailed = 'unsubscribe_failed',
}

@Service()
export class PushNotifications {
  private readonly push = inject(SwPush);
  private readonly transloco = inject(TranslocoService);
  private readonly threadLabel = translateSignal('conversation.thread');
  private readonly api = inject(RpcApi);
  private readonly permissionState = signal<NotificationPermission>(
    'Notification' in window ? Notification.permission : 'default',
  );
  private readonly enabledState = signal(window.localStorage.getItem(ENABLED_KEY) === 'true');
  readonly enabled = this.enabledState.asReadonly();
  private readonly working = signal(false);
  private readonly failure = signal<PushNotificationError | undefined>(undefined);
  readonly permission = this.permissionState.asReadonly();
  readonly busy = this.working.asReadonly();
  readonly error = this.failure.asReadonly();
  readonly supported =
    'Notification' in window && 'PushManager' in window && 'serviceWorker' in navigator && this.push.isEnabled;
  private syncing: Promise<void> = Promise.resolve();
  private pendingSync?: { key: string; promise: Promise<void> };
  private registration?: { key: string; at: number };

  private readonly destroy = inject(DestroyRef);
  private readonly connection = inject(Connection);
  private readonly messageSync = inject(MessageSync);
  private readonly chats = inject(ChatStore);
  private readonly blocks = inject(BlockedGroupMessages);
  private readonly lists = inject(ChatListStore);
  private readonly preferences = inject(Preferences);
  private readonly injector = inject(Injector);
  private readonly session = inject(SessionStore);
  private readonly router = inject(Router);
  private readonly modals = inject(ModalController);
  private readonly panels = inject(PanelNavigation);
  private readonly navigation = inject(ConversationNavigation);
  private readonly seen = new Set<SnowflakeID>();
  private started = false;

  constructor() {
    if (this.supported && Notification.permission === 'granted' && window.localStorage.getItem(ENABLED_KEY) === null) {
      this.setDeviceEnabled(true);
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    const syncAccount = () => {
      this.preferences.selectedLocale();
      void this.workerCommand({ type: 'CHAHUA_SESSION' });
    };
    effect(syncAccount, { injector: this.injector });
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('controllerchange', syncAccount);
      this.destroy.onDestroy(() => navigator.serviceWorker.removeEventListener('controllerchange', syncAccount));
    }
    const baseTitle = document.title;
    const isInactive = () => !isAppForeground(document);
    const inactive = signal(isInactive());
    const updateActivity = () => inactive.set(isInactive());
    document.addEventListener('visibilitychange', updateActivity);
    window.addEventListener('focus', updateActivity);
    window.addEventListener('blur', updateActivity);
    this.destroy.onDestroy(() => {
      document.removeEventListener('visibilitychange', updateActivity);
      window.removeEventListener('focus', updateActivity);
      window.removeEventListener('blur', updateActivity);
      document.title = baseTitle;
    });
    const conversation = toSignal(
      this.router.events.pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        map(() => this.routeConversation()),
      ),
      { injector: this.injector, initialValue: this.routeConversation() },
    );
    const title = computed(() => {
      const scope = conversation();
      if (!scope || !this.session.user() || !this.preferences.showChatNameInTitle()) return baseTitle;
      const chat = this.chats.conversationInfo(scope.chatId, scope.threadId);
      const name = (chat?.kind === GroupKind.dm ? chat.peer?.username : chat?.name)?.trim();
      if (!name) return baseTitle;
      const chatTitle = `${name}·${baseTitle}`;
      return scope.threadId ? `${this.threadLabel()}·${chatTitle}` : chatTitle;
    });
    effect(
      (onCleanup) => {
        if ('setAppBadge' in navigator || inactive()) onCleanup(this.lists.unread.activate());
      },
      { injector: this.injector },
    );
    // Share the routed conversation's watch while its background title is displayed.
    effect(
      (onCleanup) => {
        const scope = conversation();
        if (!inactive() || !scope) return;
        onCleanup(this.chats.watchReadStates([scope]));
      },
      { injector: this.injector },
    );
    const prefix = computed(() => {
      if (!inactive() || !this.session.user()) return '';
      const scope = conversation();
      let count: number;
      if (scope) {
        if (this.chats.unreadMentions(scope.chatId, scope.threadId) > 0) return '(@) ';
        count = this.chats.unreadCount(scope.chatId, scope.threadId);
      } else {
        const tabs = this.lists.tabBadges(this.preferences.showThreadsInMessages());
        if (Object.values(tabs).some((badge) => badge.mention)) return '(@) ';
        count = tabs[this.lists.selection().tab].count;
      }
      return count > 0 ? `(${count >= 1000 ? '999+' : count}) ` : '';
    });
    effect(
      () => {
        document.title = prefix() + title();
      },
      { injector: this.injector },
    );
    if ('setAppBadge' in navigator) {
      let badgeOwner: number | undefined;
      effect(
        () => {
          const uid = this.session.user()?.uid;
          const counts = uid == null ? undefined : this.lists.unread.value();
          if (!counts && (badgeOwner == null || badgeOwner === uid)) return;
          badgeOwner = uid;
          const badges = navigator as Navigator & {
            setAppBadge(count: number): Promise<void>;
            clearAppBadge(): Promise<void>;
          };
          void (counts?.unreadCount ? badges.setAppBadge(counts.unreadCount) : badges.clearAppBadge()).catch(() => {});
        },
        { injector: this.injector },
      );
    }
    this.connection.resync$.pipe(takeUntilDestroyed(this.destroy)).subscribe(() => {
      if (!this.session.user()) return;
      void this.refresh();
    });
    this.connection.events$.pipe(takeUntilDestroyed(this.destroy)).subscribe((event) => {
      if (!this.session.user()) return;
      switch (event.type) {
        case ServerWsMessageType.message:
          if (this.messageSync.canNotify(event.payload.chatId)) void this.notify(event.payload).catch(() => {});
          break;
        case ServerWsMessageType.messageUpdated:
          if (event.payload.isDeleted) this.closeMessages([event.payload.id]);
          break;
        case ServerWsMessageType.messageDeleted:
          this.closeMessages([event.payload.id]);
          break;
        case ServerWsMessageType.messagesBulkDeleted:
          this.closeMessages(event.payload.messageIds);
          break;
      }
    });
    this.chats.changes$.pipe(takeUntilDestroyed(this.destroy)).subscribe(({ chatId, threadId, readThrough }) => {
      if (!readThrough) return;
      void this.workerCommand({
        type: 'CHAHUA_CLOSE',
        chatId: decodeId(chatId),
        threadRootId: threadId ? decodeId(threadId) : undefined,
        readThrough: decodeId(readThrough),
      });
    });
    this.push.notificationClicks.pipe(takeUntilDestroyed(this.destroy)).subscribe(({ notification }) => {
      if (document.hidden) return;
      const data = notification.data;
      const valid = (id: unknown): id is string => typeof id === 'string' && /^\d+$/.test(id);
      if (!valid(data?.chatId) || !valid(data?.messageId)) return;
      void this.navigation.open(
        encodeId(data.chatId),
        valid(data.threadRootId) ? encodeId(data.threadRootId) : undefined,
        encodeId(data.messageId),
      );
    });
    void this.refresh();
  }

  /** The conversation open in the router outlet, including a topic when one is shown. */
  private routeConversation(): ConversationRef | undefined {
    const parse = (value?: string) => (value && ID.test(value) ? encodeId(value) : undefined);
    const segments = this.router.parseUrl(this.router.url).root.children['primary']?.segments ?? [];
    const [root, kind, chatId, threadKind, threadId] = segments.map((segment) => segment.path);
    const chat = parse(chatId);
    if (root !== 'chats' || kind !== 'chat' || !chat) return undefined;
    const thread = threadKind === 'thread' ? parse(threadId) : undefined;
    return thread ? { chatId: chat, threadId: thread } : { chatId: chat };
  }

  private currentConversation(message: MessageResponse) {
    const url = this.router.parseUrl(this.router.url);
    const path = url.root.children['primary']?.segments.map((segment) => segment.path).join('/');
    const target =
      `chats/chat/${decodeId(message.chatId)}` +
      (message.replyRootId ? `/thread/${decodeId(message.replyRootId)}` : '');
    return path === target && !this.panels.covered() && url.queryParams['settings'] !== '1';
  }

  private async notify(message: MessageResponse) {
    const uid = this.session.user()?.uid;
    if (
      !uid ||
      message.sender.uid === uid ||
      message.isDeleted ||
      message.messageType === MessageType.system ||
      this.seen.has(message.id) ||
      window.localStorage.getItem(ENABLED_KEY) === 'false' ||
      !this.enabled() ||
      this.permission() !== 'granted'
    )
      return;
    await this.chats.ensureDetails(message.chatId).catch(() => {});
    const knownChat = this.chats.get(message.chatId);
    if (knownChat?.kind === GroupKind.group && this.blocks.hides(message)) return;
    const knownState = { ...knownChat, ...this.chats.chatState(message.chatId) };
    if (
      message.replyRootId &&
      !knownState.archived &&
      !shouldNotify(message, uid, knownState, undefined, Date.now(), this.session.user())
    )
      await this.chats.loadSubscription(message.chatId, message.replyRootId).catch(() => {});
    const modal = await this.modals.getTop();
    if (
      this.destroy.destroyed ||
      this.session.user()?.uid !== uid ||
      this.seen.has(message.id) ||
      window.localStorage.getItem(ENABLED_KEY) === 'false' ||
      !this.enabled() ||
      this.permission() !== 'granted'
    )
      return;
    const chat = this.chats.get(message.chatId);
    const state = this.chats.chatState(message.chatId) ?? chat;
    const thread = message.replyRootId
      ? this.chats.confirmedSubscription(message.chatId, message.replyRootId)
      : undefined;
    if (!shouldNotify(message, uid, { ...state, kind: chat?.kind }, thread, Date.now(), this.session.user())) return;
    const title =
      (chat?.kind === GroupKind.dm ? chat.peer?.username : chat?.name) ??
      message.sender.name ??
      String(message.sender.uid);
    const text = notificationText(message, (key) => this.transloco.translate(key));
    this.remember(message.id);
    await this.workerCommand({
      type: 'CHAHUA_NOTIFY',
      suppress:
        !document.hidden &&
        this.currentConversation(message) &&
        (!modal || (!!modal.classList?.contains('route-panel') && this.panels.sidebar())),
      payload: {
        type: 'newMessage',
        title,
        body: chat?.kind === GroupKind.dm ? text : `${message.sender.name ?? message.sender.uid}: ${text}`,
        data: {
          chatId: decodeId(message.chatId),
          messageId: decodeId(message.id),
          threadRootId: message.replyRootId ? decodeId(message.replyRootId) : undefined,
        },
      },
    });
  }

  private remember(id: SnowflakeID) {
    this.seen.add(id);
    if (this.seen.size > 512) this.seen.delete(this.seen.values().next().value!);
  }

  private closeMessages(ids: readonly SnowflakeID[]) {
    for (const id of ids) this.remember(id);
    void this.workerCommand({ type: 'CHAHUA_CLOSE', messageIds: ids.map(decodeId) });
  }

  private async workerCommand(data: { type: string; [key: string]: unknown }): Promise<void> {
    if (!this.push.isEnabled || !('serviceWorker' in navigator)) return;
    const uid = this.session.user()?.uid ?? null;
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      // A controller change can wake a tab whose in-memory language predates another tab's choice.
      const command = data.type === 'CHAHUA_SESSION' ? { ...data, locale: readLocale() } : data;
      registration?.active?.postMessage({ ...command, uid });
    } catch {}
  }

  async refresh(): Promise<void> {
    if (this.busy() || !this.supported) return;
    this.failure.set(undefined);
    this.permissionState.set(Notification.permission);
    const preference = window.localStorage.getItem(ENABLED_KEY);
    if (preference === null) return;
    this.enabledState.set(preference === 'true');
    if (this.enabled() && this.permission() !== 'granted') this.setDeviceEnabled(false);
    try {
      await this.synchronize();
    } catch {
      // A network failure does not change the user's choice. Retry on the next refresh.
      this.checkPermission();
    }
  }

  shouldPrompt(): boolean {
    return this.supported && window.localStorage.getItem(ENABLED_KEY) === null;
  }

  declinePermission(): void {
    this.setDeviceEnabled(false);
    void this.refresh();
  }

  // Call directly from a button or toggle event to retain the browser's user gesture.
  async setEnabled(enabled: boolean): Promise<boolean> {
    if (this.busy()) return false;
    this.failure.set(undefined);
    if (!this.supported) {
      this.failure.set(PushNotificationError.UnsupportedBrowser);
      return false;
    }
    this.working.set(true);
    try {
      if (enabled) {
        const permission =
          Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
        this.permissionState.set(permission);
        if (permission !== 'granted') throw PushNotificationError.PermissionDenied;
        this.setDeviceEnabled(true);
      } else {
        this.setDeviceEnabled(false);
      }
      await this.synchronize();
      return true;
    } catch (error) {
      this.checkPermission();
      this.failure.set(
        Object.values(PushNotificationError).includes(error as PushNotificationError)
          ? (error as PushNotificationError)
          : enabled
            ? PushNotificationError.SubscribeFailed
            : PushNotificationError.UnsubscribeFailed,
      );
      return false;
    } finally {
      this.working.set(false);
    }
  }

  private setDeviceEnabled(enabled: boolean) {
    this.enabledState.set(enabled);
    window.localStorage.setItem(ENABLED_KEY, String(enabled));
    if (!enabled) void this.workerCommand({ type: 'CHAHUA_CLOSE', all: true });
  }

  private checkPermission() {
    this.permissionState.set(Notification.permission);
    if (this.permission() !== 'granted') {
      this.setDeviceEnabled(false);
      void this.synchronize().catch(() => {});
    }
  }

  private synchronize(): Promise<void> {
    // A toggle can change while a background registration is pending. Cleanup runs after it,
    // reads the latest choice, and cannot be undone by that older registration completing.
    const key = `${this.session.user()?.uid}:${this.enabled()}`;
    if (this.pendingSync?.key === key) return this.pendingSync.promise;
    const promise = this.syncing.catch(() => {}).then(() => (this.enabled() ? this.subscribe() : this.unsubscribe()));
    const pending = { key, promise };
    this.pendingSync = pending;
    this.syncing = promise;
    void promise
      .finally(() => {
        if (this.pendingSync === pending) this.pendingSync = undefined;
      })
      .catch(() => {});
    return promise;
  }

  private async currentSubscription(): Promise<PushSubscription | null> {
    try {
      return await firstValueFrom(this.push.subscription.pipe(timeout({ first: 10000 })));
    } catch {
      throw PushNotificationError.ServiceWorkerUnavailable;
    }
  }

  private async subscribe(): Promise<void> {
    let subscription = await this.currentSubscription();
    if (!subscription) {
      const { publicKey } = await firstValueFrom(this.api.push.getVapidPublicKey());
      subscription = await this.push.requestSubscription({ serverPublicKey: publicKey });
    }
    const keys = subscription.toJSON().keys!;
    const uid = this.session.user()?.uid;
    if (uid == null) return;
    const key = JSON.stringify([uid, localStorage.getItem('chahua.client-id'), subscription.endpoint, keys]);
    if (this.registration?.key === key && Date.now() - this.registration.at < REGISTRATION_MAX_AGE_MS) return;
    try {
      await firstValueFrom(
        this.api.push.subscribe({
          provider: ApiPushProvider.webPush,
          endpoint: subscription.endpoint,
          keys: { p256dh: keys['p256dh'], auth: keys['auth'] },
        }),
      );
      this.registration = { key, at: Date.now() };
    } catch {
      this.registration = undefined;
      throw PushNotificationError.BackendSubscribeFailed;
    }
  }

  private async unsubscribe(): Promise<void> {
    this.registration = undefined;
    const subscription = await this.currentSubscription();
    if (!subscription) return;
    try {
      await firstValueFrom(
        this.api.push.unsubscribe({ provider: ApiPushProvider.webPush, endpoint: subscription.endpoint }),
      );
    } finally {
      // Stop browser delivery even if the backend is temporarily unreachable.
      await this.push.unsubscribe();
    }
  }
}
