import { inject, Service } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationSkipped, NavigationSkippedCode, RedirectCommand, Router, type CanActivateFn } from '@angular/router';
import { ModalController } from '@ionic/angular';
import { Subject } from 'rxjs';
import { decodeId, encodeId, type SnowflakeID } from '../api/snowflake-id';
import { dismissChatOverlays } from '../chats/dismiss-chat-overlays';
import { panelPaths } from '../navigation/panel-url';

export enum ConversationTargetKind {
  Resume,
  Latest,
  Message,
  Unread,
}

export type ConversationTarget =
  | { type: ConversationTargetKind.Resume }
  | { type: ConversationTargetKind.Latest }
  | { type: ConversationTargetKind.Message; messageId: SnowflakeID };

export function conversationRoute(chatId: SnowflakeID, threadId?: SnowflakeID) {
  return ['/chats/chat', decodeId(chatId), ...(threadId ? ['thread', decodeId(threadId)] : [])];
}

export function parseMessageId(id: unknown) {
  return typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n
    ? encodeId(id)
    : undefined;
}

export class MessageNavigation {
  constructor(
    readonly chatId: SnowflakeID,
    readonly threadId: SnowflakeID | undefined,
    readonly messageId: SnowflakeID,
  ) {}
}

export const redirectLegacyMessage: CanActivateFn = (route, state) => {
  const router = inject(Router);
  const url = router.parseUrl(state.url);
  const fragment = new URLSearchParams(url.fragment ?? '');
  const hasFragment = fragment.has('msg');
  if (!hasFragment && !url.queryParamMap.has('message')) return true;

  const messageId = parseMessageId(fragment.get('msg')) ?? parseMessageId(url.queryParams['message']);
  delete url.queryParams['message'];
  if (hasFragment) {
    fragment.delete('msg');
    url.fragment = fragment.toString() || null;
  }

  const navigation = router.currentNavigation();
  const threadId = route.paramMap.get('threadId');
  return new RedirectCommand(url, {
    state: navigation?.extras.state,
    info:
      messageId && !parseMessageId(url.queryParams['reply'])
        ? new MessageNavigation(
            encodeId(route.paramMap.get('id')!),
            threadId ? encodeId(threadId) : undefined,
            messageId,
          )
        : navigation?.extras.info,
  });
};

@Service()
export class ConversationNavigation {
  private readonly router = inject(Router);
  private readonly modals = inject(ModalController);
  private readonly consumed = new WeakSet<MessageNavigation>();

  constructor() {
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (!(event instanceof NavigationSkipped) || event.code !== NavigationSkippedCode.IgnoredSameUrlNavigation)
        return;
      const target = this.router.currentNavigation()?.extras.info;
      if (target instanceof MessageNavigation && this.isOpen(target.chatId, target.threadId))
        this.goTo(
          target.chatId,
          { type: ConversationTargetKind.Message, messageId: target.messageId },
          target.threadId,
        );
    });
  }

  isOpen(chatId: SnowflakeID, threadId?: SnowflakeID) {
    return this.router.isActive(this.router.createUrlTree(conversationRoute(chatId, threadId)), {
      paths: 'exact',
      queryParams: 'ignored',
      fragment: 'ignored',
      matrixParams: 'ignored',
    });
  }

  search(chatId: SnowflakeID) {
    return this.router.navigate([...conversationRoute(chatId), 'search']);
  }

  async open(chatId: SnowflakeID, threadId?: SnowflakeID, messageId?: SnowflakeID) {
    const opened = await this.navigate(chatId, threadId ?? undefined, messageId);
    if (opened) await dismissChatOverlays(this.modals);
    return opened;
  }

  private async navigate(chatId: SnowflakeID, threadId?: SnowflakeID, messageId?: SnowflakeID) {
    const commands = conversationRoute(chatId, threadId);
    if (messageId && this.isOpen(chatId, threadId)) {
      const current = this.router.parseUrl(this.router.url);
      if (!panelPaths(current).length && !current.queryParamMap.has('reply')) {
        this.goTo(chatId, { type: ConversationTargetKind.Message, messageId }, threadId);
        return true;
      }
    }
    if (!messageId && this.router.url === this.router.serializeUrl(this.router.createUrlTree(commands))) return true;
    return messageId
      ? this.router.navigate(commands, { info: new MessageNavigation(chatId, threadId, messageId) })
      : this.router.navigate(commands);
  }

  hasMessageTarget(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const navigation = this.router.currentNavigation() ?? this.router.lastSuccessfulNavigation();
    return this.messageTarget(navigation?.extras.info, chatId, threadId) != null;
  }

  takeMessageTarget(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const target = this.messageTarget(this.router.lastSuccessfulNavigation()?.extras.info, chatId, threadId);
    if (!target) return;
    this.consumed.add(target);
    return target.messageId;
  }

  private messageTarget(info: unknown, chatId: SnowflakeID, threadId?: SnowflakeID) {
    return info instanceof MessageNavigation &&
      info.chatId === chatId &&
      info.threadId === threadId &&
      !this.consumed.has(info)
      ? info
      : undefined;
  }

  private readonly requests = new Subject<{
    chatId: SnowflakeID;
    target: ConversationTarget;
    threadId?: SnowflakeID;
  }>();
  readonly requests$ = this.requests.asObservable();

  goTo(chatId: SnowflakeID, target: ConversationTarget, threadId?: SnowflakeID) {
    this.requests.next({ chatId, target, threadId });
  }
}
