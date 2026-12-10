import { AttachmentState, GroupKind } from '../../../generated/models';
import { Location, NgTemplateOutlet } from '@angular/common';
import { encodeId } from '../../api/snowflake-id';
import { MessageNavigation } from '../../conversations/conversation-navigation';
import { By } from '@angular/platform-browser';
import { RecordMessageList } from './record-message-list';
import { TestBed } from '@angular/core/testing';
import { Component, input, signal } from '@angular/core';
import { IonContent, IonRouterOutlet, iosTransitionAnimation, NavController } from '@ionic/angular';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { provideChahuaBaseUrl } from '../../../generated/endpoints/chahua.base-url';
import { MessageType, ServerWsMessageType, type ServerWsMessage } from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { mockRealtime, wireChat, wireMessage, testUser, testChat, testMessage } from '../../api/testing';
import { ChatChangeKind, ChatStore } from '../../chats/chat-store';
import { Preferences } from '../../settings/preferences';
import { SessionStore } from '../../session/session-store';
import { ForwardedRecords } from './forwarded-records';

const record = {
  originalMessageId: wireMessage.id,
  originalChatId: wireChat.id,
  originalCreatedAt: wireMessage.createdAt,
  message: 'captured content',
  messageType: 'text',
  sender: wireMessage.sender,
  attachments: [],
};

@Component({
  imports: [IonContent, RecordMessageList, NgTemplateOutlet],
  template: `
    <ion-content>
      <app-record-message-list #records [messages]="messages" [preview]="true" [recentChatKind]="recentChatKind()" />
      <ng-container [ngTemplateOutlet]="records.fixed()" />
    </ion-content>
  `,
})
class RecentRecordsHost {
  readonly messages = [testMessage, { ...testMessage, id: encodeId('991') }];
  readonly recentChatKind = input<GroupKind>();
}

describe('ForwardedRecords', () => {
  let events: Subject<ServerWsMessage>;
  let resync: Subject<ResyncReason>;
  let changes: Subject<{ kind: ChatChangeKind; chatId: typeof testChat.id; threadId?: typeof testChat.id }>;
  const allAvatars = signal(false);
  const dmDetails = signal(false);
  const release = vi.fn();
  let peer: RpcTestPeer | undefined;
  const watchReadStates = vi.fn(() => release);

  beforeEach(() => {
    events = new Subject();
    resync = new Subject();
    changes = new Subject();
    allAvatars.set(false);
    dmDetails.set(false);
    release.mockClear();
    watchReadStates.mockClear();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    TestBed.configureTestingModule({
      providers: [
        provideChahuaBaseUrl('/_api'),
        provideRpcTesting(),
        { provide: Preferences, useValue: { showAllAvatars: allAvatars, showDmDetails: dmDetails } },
        { provide: Connection, useValue: mockRealtime({ events$: events, resync$: resync }) },
        { provide: ChatStore, useValue: { changes$: changes, watchReadStates } },
        { provide: IonRouterOutlet, useValue: { canGoBack: vi.fn(() => true), pop: vi.fn() } },
      ],
    });
  });

  afterEach(() => {
    try {
      peer?.verify();
    } finally {
      peer = undefined;
      TestBed.resetTestingModule();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  function create(inputs: Record<string, string>) {
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    TestBed.inject(SessionStore).user.set(testUser);
    const fixture = TestBed.createComponent(ForwardedRecords);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    return { fixture, peer };
  }

  it.each([
    [
      'chat root',
      { id: wireChat.id, messageId: wireMessage.id },
      'messages.listForwardedMessages',
      { chatId: wireChat.id, messageId: wireMessage.id },
    ],
    [
      'chat child',
      { id: wireChat.id, messageId: wireMessage.id, bundleId: '456' },
      'messages.listForwardedBundleMessages',
      { chatId: wireChat.id, messageId: wireMessage.id, bundleId: '456' },
    ],
    ['saved root', { savedId: '123' }, 'savedMessages.listForwardedMessages', { savedMessageId: '123' }],
    [
      'saved child',
      { savedId: '123', bundleId: '456' },
      'savedMessages.listForwardedBundleMessages',
      { savedMessageId: '123', bundleId: '456' },
    ],
  ])('reads %s from its authorized RPC source', async (_name, inputs, method, params) => {
    const { fixture, peer } = create(inputs);
    peer.expect(method, params).flush({ total: 1, messages: [record] });
    await fixture.whenStable();
    fixture.detectChanges();
    const content = fixture.nativeElement.querySelector(':scope > ion-content');
    expect(content.textContent).toContain('captured content');
    expect(content.querySelector(':scope > .floating-date[slot="fixed"]')).not.toBeNull();
  });

  it.each(['forward', 'back'] as const)('includes the record content in the %s iOS transition', (direction) => {
    const { fixture, peer } = create({ savedId: '123' });
    peer.expect('savedMessages.listForwardedMessages', { savedMessageId: '123' }).flush({ total: 0, messages: [] });
    const page: HTMLElement = fixture.nativeElement;
    const other = document.createElement('div');
    const animation = iosTransitionAnimation(other, {
      baseEl: other,
      enteringEl: direction === 'forward' ? page : other,
      leavingEl: direction === 'back' ? page : other,
      direction,
    });
    const parts = [animation];
    for (const part of parts) parts.push(...part.childAnimations);
    const content = page.querySelector('ion-content')!;
    expect(
      parts
        .find((part) => part.elements.includes(content))
        ?.getKeyframes()
        .some((frame) => frame['transform']),
    ).toBe(true);
    animation.destroy();
  });

  it('renders captured link metadata, topic counts and localized invite placeholders', async () => {
    const { fixture, peer } = create({ id: wireChat.id, messageId: wireMessage.id });
    const metadata = { linkPreviews: [{ url: 'https://example.com/', status: 'ready', title: 'Forwarded title' }] };
    peer.expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      total: 2,
      messages: [
        {
          ...record,
          metadata,
          forwardedThreadReplyCount: 12,
          reply: {
            kind: 'redacted',
            externalPreview: { ...wireMessage, mentions: [], message: '发送时的外部引用' },
          },
        },
        { ...record, originalMessageId: '456', messageType: MessageType.placeholder, message: 'groupInvite' },
      ],
    });
    await fixture.whenStable();
    expect(fixture.componentInstance['messages']()[0].metadata).toEqual(metadata);
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('div.reply-preview')?.textContent).toContain('发送时的外部引用');
    expect(element.querySelector('.message-metadata .forwarded-topic')?.textContent?.trim()).toBe('12 条回复');
    expect(element.querySelector('.message-metadata > time')).not.toBeNull();
    expect(element.querySelector('button.thread-entry')).toBeNull();
    expect(element.textContent).toContain('[加入群聊邀请]');
    expect(element.querySelector('app-invite-card')).toBeNull();
  });
  it('renders unavailable forwarded attachments alongside available snapshot media', async () => {
    const { fixture, peer } = create({ id: wireChat.id, messageId: wireMessage.id });
    peer.expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      total: 1,
      messages: [
        {
          ...record,
          message: undefined,
          attachments: [
            {
              id: '300',
              kind: 'image/jpeg',
              url: '/forwarded-gone.jpg',
              fileName: 'gone.jpg',
              size: 1,
              width: 1200,
              height: 800,
              state: AttachmentState.unavailable,
            },
            {
              id: '301',
              kind: 'image/jpeg',
              url: '/forwarded-available.jpg',
              fileName: 'available.jpg',
              size: 1,
              width: 1200,
              height: 800,
            },
          ],
        },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const attachments: HTMLElement = fixture.nativeElement.querySelector('app-message-attachments');
    expect(attachments.querySelectorAll('.media-frame')).toHaveLength(2);
    expect(attachments.textContent).toContain('附件已不可用');
    expect(attachments.querySelector('[src="/forwarded-gone.jpg"]')).toBeNull();
    expect(attachments.querySelector('[src="/forwarded-available.jpg"]')).not.toBeNull();
    fixture.destroy();
  });

  it('applies the target chat preferences to recent messages and keeps authors visible in merged records', () => {
    const fixture = TestBed.createComponent(RecentRecordsHost);
    fixture.componentRef.setInput('recentChatKind', GroupKind.dm);
    const avatarCount = () => {
      fixture.detectChanges();
      return fixture.nativeElement.querySelectorAll('app-message .avatar').length;
    };
    expect(avatarCount()).toBe(0);
    dmDetails.set(true);
    expect(avatarCount()).toBe(1);
    allAvatars.set(true);
    expect(avatarCount()).toBe(2);
    dmDetails.set(false);
    expect(avatarCount()).toBe(0);
    fixture.componentRef.setInput('recentChatKind', GroupKind.group);
    expect(avatarCount()).toBe(2);
    fixture.componentRef.setInput('recentChatKind', undefined);
    expect(avatarCount()).toBe(2);
    allAvatars.set(false);
    expect(avatarCount()).toBe(1);
  });

  it('keeps a text placeholder for the sticky record avatar while loading or on failure', async () => {
    const { fixture, peer } = create({ id: wireChat.id, messageId: wireMessage.id });
    peer
      .expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ total: 1, messages: [record] });
    await fixture.whenStable();
    const list = fixture.debugElement.query(By.directive(RecordMessageList)).injector.get(RecordMessageList);
    list['stickySender'].set({ ...testMessage.sender, name: '小茶', avatarUrl: '/record.png' });
    list['stickyRow'].set(0);
    fixture.detectChanges();
    const avatar = fixture.nativeElement.querySelector('.sticky-avatar ion-avatar') as HTMLElement;
    expect(avatar.textContent?.trim()).toBe('小茶');
    expect(avatar.classList.contains('placeholder')).toBe(true);
    avatar.querySelector('img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(true);
    avatar.querySelector('img')!.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(false);
  });

  it('restores the message avatar at the end of the record and reuses the loaded sticky avatar when scrolling back', async () => {
    const scroll = document.createElement('div');
    vi.spyOn(IonContent.prototype, 'getScrollElement').mockResolvedValue(scroll);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const { fixture, peer } = create({ id: wireChat.id, messageId: wireMessage.id });
    peer
      .expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ total: 1, messages: [{ ...record, sender: { ...record.sender, avatarUrl: '/record.png' } }] });
    await fixture.whenStable();
    const content = fixture.nativeElement.querySelector('ion-content') as HTMLElement;
    const message = content.querySelector('app-message')!;
    const inlineAvatar = message.querySelector<HTMLElement>('.avatar')!;
    let top = 183;
    vi.spyOn(message, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top, 300, 150));
    vi.spyOn(message.querySelector('.bubble')!, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(44, top, 200, 146),
    );
    vi.spyOn(inlineAvatar, 'getBoundingClientRect').mockImplementation(() => new DOMRect(7, top + 112, 34, 34));
    const scrollTo = async (messageTop: number) => {
      top = messageTop;
      content.dispatchEvent(new CustomEvent('ionScroll'));
      await fixture.whenStable();
    };
    await scrollTo(183);
    const avatar = content.querySelector<HTMLElement>('.sticky-avatar')!;
    expect(avatar.style.transform).toBe('translateY(17px)');
    expect(getComputedStyle(inlineAvatar).visibility).toBe('hidden');
    const image = avatar.querySelector('img')!;
    image.dispatchEvent(new Event('load'));

    for (const next of [40, 210, 183]) {
      await scrollTo(next);
      const sticky = next === 183;
      expect(content.querySelector('.sticky-avatar img')).toBe(image);
      expect(image.classList.contains('loaded')).toBe(true);
      expect(getComputedStyle(avatar).visibility).toBe(sticky ? 'visible' : 'hidden');
      expect(getComputedStyle(inlineAvatar).visibility).toBe(sticky ? 'hidden' : 'visible');
    }
  });

  it('uses browser history and an authorized fallback', async () => {
    const { fixture, peer } = create({ id: wireChat.id, messageId: wireMessage.id });
    peer
      .expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ total: 1, messages: [record] });
    await fixture.whenStable();
    fixture.detectChanges();
    const outlet = TestBed.inject(IonRouterOutlet);
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateBack').mockResolvedValue(true);
    (fixture.nativeElement.querySelector('ion-header ion-buttons > *') as HTMLElement).click();
    expect(back).toHaveBeenCalledOnce();
    vi.mocked(outlet.canGoBack).mockReturnValue(false);
    fixture.componentInstance['back']();
    expect(navigate).toHaveBeenCalledWith(`/chats/chat/${wireChat.id}`, {
      replaceUrl: true,
      info: new MessageNavigation(encodeId(wireChat.id), undefined, encodeId(wireMessage.id)),
    });
    peer.verify();
  });

  it('ignores a late response after the authorized record scope changes', async () => {
    const { fixture, peer } = create({ id: wireChat.id, messageId: wireMessage.id });
    const root = peer.expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id });
    fixture.componentRef.setInput('bundleId', '103');
    fixture.detectChanges();
    peer
      .expect('messages.listForwardedBundleMessages', {
        chatId: wireChat.id,
        messageId: wireMessage.id,
        bundleId: '103',
      })
      .flush({ total: 1, messages: [{ ...record, message: 'child content' }] });
    await fixture.whenStable();
    fixture.detectChanges();
    root.flush({ total: 1, messages: [record] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('child content');
    expect(fixture.nativeElement.textContent).not.toContain('captured content');
    peer.verify();
  });

  it.each([
    [
      'message deletion',
      () => events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } }),
    ],
    [
      'bulk deletion',
      () =>
        events.next({
          type: ServerWsMessageType.messagesBulkDeleted,
          payload: { chatId: testChat.id, messageIds: [testMessage.id] },
        }),
    ],
    ['membership revocation', () => changes.next({ kind: ChatChangeKind.Removed, chatId: testChat.id })],
  ])('clears records after %s and cannot restore them from a late response', async (_name, revoke) => {
    const { fixture, peer } = create({ id: wireChat.id, messageId: wireMessage.id });
    peer
      .expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ total: 1, messages: [record] });
    await fixture.whenStable();
    fixture.detectChanges();
    resync.next(ResyncReason.Connected);
    const refresh = peer.expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id });
    revoke();
    expect(fixture.componentInstance['unavailable']()).toBe(true);
    refresh.flush({ total: 1, messages: [record] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['data']()).toBeUndefined();
    peer.verify();
  });

  it('retains known records for transport failure but clears confirmed RPC permission loss', async () => {
    const { fixture, peer } = create({ id: wireChat.id, messageId: wireMessage.id });
    peer
      .expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ total: 1, messages: [record] });
    await fixture.whenStable();
    fixture.detectChanges();
    const node = fixture.nativeElement.querySelector('app-message');
    resync.next(ResyncReason.Connected);
    peer
      .expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id })
      .error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBe(node);
    expect(fixture.nativeElement.querySelector('app-load-error.compact ion-button')).not.toBeNull();
    resync.next(ResyncReason.Connected);
    peer
      .expect('messages.listForwardedMessages', { chatId: wireChat.id, messageId: wireMessage.id })
      .error(RpcErrorCode.Forbidden);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['unavailable']()).toBe(true);
    expect(fixture.nativeElement.querySelector('app-load-error ion-button')).toBeNull();
    peer.verify();
  });

  it('keeps saved records after source deletion or membership loss', async () => {
    const { fixture, peer } = create({ savedId: '123' });
    peer
      .expect('savedMessages.listForwardedMessages', { savedMessageId: '123' })
      .flush({ total: 1, messages: [record] });
    await fixture.whenStable();
    fixture.detectChanges();
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    changes.next({ kind: ChatChangeKind.Removed, chatId: testChat.id });
    expect(fixture.componentInstance['data']()?.messages).toHaveLength(1);
    expect(watchReadStates).not.toHaveBeenCalled();
    peer.verify();
  });
});
