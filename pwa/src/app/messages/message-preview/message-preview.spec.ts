import { AttachmentState } from '../../../generated/models';
import {
  LinkPreviewStatus,
  MessageSyncResetReason,
  SystemMessageKind,
  type MessageSyncReset,
  type SnowflakeID,
} from '../../../generated/models';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslocoService } from '@jsverse/transloco';
import { signal } from '@angular/core';
import { firstValueFrom, Subject } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import { Connection, ResyncReason } from '../../api/connection';
import { ChatStore } from '../../chats/chat-store';
import { SessionStore } from '../../session/session-store';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { encodeId } from '../../api/snowflake-id';
import { provideRouter, Router } from '@angular/router';
import { MessageType, type MessagePreview as ApiMessagePreview, type MessageResponse } from '../../../generated/models';
import { MessageSync } from '../message-sync';
import { mockRealtime, testMessage } from '../../api/testing';
import { MessagePreview } from './message-preview';

describe('MessagePreview', () => {
  let fixture: ComponentFixture<MessagePreview>;
  let reads: Subject<MessageResponse>[];
  const get = vi.fn(() => {
    const read = new Subject<MessageResponse>();
    reads.push(read);
    return read.asObservable();
  });
  const resets = new Subject<MessageSyncReset>();
  const reconnect = new Subject<ResyncReason>();
  const realtime = mockRealtime({ resync$: reconnect });
  const inaccessible = signal(new Set<SnowflakeID>());
  const user = signal({ uid: 1 });
  beforeEach(() => {
    reads = [];
    get.mockClear();
    inaccessible.set(new Set());
    user.set({ uid: 1 });
    TestBed.configureTestingModule({
      providers: [
        { provide: Connection, useValue: realtime },
        { provide: MessageSync, useValue: { resets$: resets } },
        { provide: RpcApi, useValue: { messages: { get } } },
        {
          provide: ChatStore,
          useValue: {
            isAccessible: (chat: SnowflakeID, thread?: SnowflakeID) =>
              !inaccessible().has(chat) && (thread == null || !inaccessible().has(thread)),
          },
        },
        { provide: SessionStore, useValue: { user } },
        provideRouter([
          { path: 'profile/:uid', children: [] },
          { path: 'm/:encoded', children: [] },
        ]),
      ],
    });
    fixture = TestBed.createComponent(MessagePreview);
  });
  function render(message: Partial<MessageResponse | ApiMessagePreview>) {
    fixture.componentRef.setInput('message', { ...testMessage, ...message });
    fixture.detectChanges();
    return fixture.nativeElement.textContent.replace(/\s+/g, ' ').trim();
  }

  it.each([
    [SystemMessageKind.member_joined, 'joined the chat', '测试用户 加入了群聊'],
    [
      SystemMessageKind.friend_request_accepted,
      "accepted O'Brien's friend request",
      "测试用户 接受了 O'Brien 的好友申请",
    ],
    [SystemMessageKind.member_left, 'left the chat', '测试用户 退出了群聊'],
    [SystemMessageKind.member_added, 'added 小花', '测试用户 邀请 小花 加入了群聊'],
    [SystemMessageKind.member_removed, 'removed 小花', '测试用户 将 小花 移出了群聊'],
    [SystemMessageKind.message_pinned, 'pinned a message', '测试用户 置顶了消息'],
    [SystemMessageKind.message_unpinned, 'unpinned a message', '测试用户 取消置顶了消息'],
    [SystemMessageKind.thread_message_pinned, 'pinned a message in this thread', '测试用户 在本话题中置顶了消息'],
    [
      SystemMessageKind.thread_message_unpinned,
      'unpinned a message in this thread',
      '测试用户 在本话题中取消置顶了消息',
    ],
  ] as const)('renders the system phrase %s with its actor', (systemKind, message, expected) => {
    expect(render({ messageType: MessageType.system, systemKind, message })).toBe(expected);
    expect(fixture.nativeElement.classList.contains('action')).toBe(true);
  });

  it('preserves the full target name as text, including spaces and markup', () => {
    expect(
      render({
        messageType: MessageType.system,
        systemKind: SystemMessageKind.member_added,
        message: 'added 小花 <b>And Bob</b>',
      }),
    ).toBe('测试用户 邀请 小花 <b>And Bob</b> 加入了群聊');
    expect(fixture.nativeElement.querySelector('b')).toBeNull();
  });

  it('updates the displayed actor from the message and falls back to the uid when the name is missing', () => {
    const message = {
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_joined,
      message: 'joined the chat',
    };
    expect(render({ ...message, sender: { uid: 2, name: '小花', gender: 0 } })).toBe('小花 加入了群聊');
    expect(render({ ...message, sender: { uid: 2, gender: 0 } })).toBe('用户 2 加入了群聊');
  });

  it('opens the actor profile only when the system message is interactive', async () => {
    const message = {
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_joined,
      message: 'joined the chat',
      sender: { uid: 2, name: '小花', gender: 0 },
    };
    render(message);
    expect(fixture.nativeElement.querySelector('a')).toBeNull();
    fixture.componentRef.setInput('interactive', true);
    render(message);
    const link: HTMLAnchorElement = fixture.nativeElement.querySelector('a');
    expect(link.textContent).toBe('小花');
    const parentClick = vi.fn();
    fixture.nativeElement.addEventListener('click', parentClick);
    link.click();
    await fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/profile/2');
    expect(parentClick).not.toHaveBeenCalled();
    fixture.componentRef.setInput('interactive', false);
    render(message);
    expect(fixture.nativeElement.querySelector('a')).toBeNull();
  });

  it.each([
    [SystemMessageKind.member_added, 'added 小花', '小花'],
    [SystemMessageKind.member_removed, 'removed 小花', '小花'],
    [SystemMessageKind.friend_request_accepted, "accepted O'Brien's friend request", "O'Brien"],
  ] as const)('links the target of %s using its UID', async (systemKind, message, name) => {
    const source = { messageType: MessageType.system, systemKind, message, systemLinks: { uid: 42 } };
    render(source);
    expect(fixture.nativeElement.querySelector('a')).toBeNull();
    fixture.componentRef.setInput('interactive', true);
    render(source);
    const links: NodeListOf<HTMLAnchorElement> = fixture.nativeElement.querySelectorAll('a');
    expect(links).toHaveLength(2);
    expect(links[1].textContent).toBe(name);
    const parentClick = vi.fn();
    fixture.nativeElement.addEventListener('click', parentClick);
    links[1].click();
    await fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/profile/42');
    expect(parentClick).not.toHaveBeenCalled();
    fixture.componentRef.setInput('interactive', false);
    render(source);
    expect(fixture.nativeElement.querySelector('a')).toBeNull();
  });

  it.each([
    [SystemMessageKind.message_pinned, 'pinned a message'],
    [SystemMessageKind.message_unpinned, 'unpinned a message'],
    [SystemMessageKind.thread_message_pinned, 'pinned a message in this thread'],
    [SystemMessageKind.thread_message_unpinned, 'unpinned a message in this thread'],
  ] as const)('links %s to the exact target, separately from its thread root', async (systemKind, message) => {
    const source = {
      messageType: MessageType.system,
      systemKind,
      message,
      systemLinks: { messageId: testMessage.id },
      replyRootId: encodeId('9007199254740995'),
    };
    fixture.componentRef.setInput('interactive', true);
    render(source);
    const links: NodeListOf<HTMLAnchorElement> = fixture.nativeElement.querySelectorAll('a');
    expect(links).toHaveLength(2);
    expect(links[1].textContent).toBe('消息');
    expect(links[1].getAttribute('href')).toBe('/m/ACAAAAAAAAEAIAAAAAAACw');
    const parentClick = vi.fn();
    fixture.nativeElement.addEventListener('click', parentClick);
    links[1].click();
    await fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/m/ACAAAAAAAAEAIAAAAAAACw');
    expect(parentClick).not.toHaveBeenCalled();
    fixture.componentRef.setInput('interactive', false);
    render(source);
    expect(fixture.nativeElement.querySelector('a')).toBeNull();
  });

  it.each([
    [SystemMessageKind.message_pinned, '置顶了'],
    [SystemMessageKind.message_unpinned, '取消置顶了'],
    [SystemMessageKind.thread_message_pinned, '在本话题中置顶了'],
    [SystemMessageKind.thread_message_unpinned, '在本话题中取消置顶了'],
  ] as const)('renders the linked target preview for %s', (systemKind, action) => {
    const target = { ...testMessage, message: '**今天**吃什么', mentions: [] };
    const notice = { messageType: MessageType.system, systemKind, systemLinks: { messageId: target.id } };
    fixture.componentRef.setInput('interactive', true);
    expect(render(notice)).toBe(`测试用户 ${action}消息`);
    expect(get).toHaveBeenCalledWith({ chatId: testMessage.chatId, messageId: target.id });
    reads[0].next(target);
    expect(render(notice)).toBe(`测试用户 ${action}今天吃什么`);
    const link = fixture.nativeElement.querySelectorAll('a')[1];
    expect(link.getAttribute('href')).toBe('/m/ACAAAAAAAAEAIAAAAAAACw');
    expect(link.querySelector('strong').textContent).toBe('今天');
    realtime.acceptChange({ type: 'messageDeleted', payload: target });
    expect(render(notice)).toBe(`测试用户 ${action}消息`);
    expect(get).toHaveBeenCalledTimes(1);
  });

  const pin = {
    messageType: MessageType.system,
    systemKind: SystemMessageKind.message_pinned,
    systemLinks: { messageId: testMessage.id },
  };

  it.each([
    ['```\n```', undefined, '消息'],
    ['https://example.com/article', undefined, 'https://example.com/article'],
    ['[文章](https://example.com/article)', undefined, '文章'],
    ['https://example.com/article', '文章标题', '[分享]文章标题'],
  ] as const)('opens the pinned message when its label renders as %s (%s)', async (message, title, expected) => {
    fixture.componentRef.setInput('interactive', true);
    render(pin);
    const metadata = title ? { linkPreviews: [{ url: message, status: LinkPreviewStatus.ready, title }] } : undefined;
    reads[0].next({ ...testMessage, message, metadata });
    render(pin);
    const label: HTMLElement = fixture.nativeElement.querySelector('.notice-target');
    expect(label.textContent.trim()).toBe(expected);
    expect(label.querySelectorAll('a')).toHaveLength(1);
    const link = label.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/m/ACAAAAAAAAEAIAAAAAAACw');
    (link.querySelector<HTMLElement>('app-message-preview') ?? link).click();
    await fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/m/ACAAAAAAAAEAIAAAAAAACw');
  });

  it('shares a target read with a list preview and keeps edits and recalls ahead of late reads', () => {
    render(pin);
    const list = TestBed.createComponent(MessagePreview);
    list.componentRef.setInput('chatId', testMessage.chatId);
    list.componentRef.setInput('message', { ...testMessage, ...pin, chatId: undefined });
    list.detectChanges();
    expect(get).toHaveBeenCalledTimes(1);
    realtime.acceptChange({ type: 'messageUpdated', payload: { ...testMessage, message: '编辑' } });
    reads[0].next(testMessage);
    expect(render(pin)).toContain('编辑');
    list.detectChanges();
    expect(list.nativeElement.textContent).toContain('编辑');
    reconnect.next(ResyncReason.Connected);
    expect(get).toHaveBeenCalledTimes(2);
    realtime.acceptChange({
      type: 'messagesBulkDeleted',
      payload: { chatId: testMessage.chatId, messageIds: [testMessage.id] },
    });
    reads[1].next(testMessage);
    expect(render(pin)).toBe('测试用户 置顶了消息');
    list.destroy();
  });

  it('keeps the displayed pin and its subscription when another chat loses or regains access', () => {
    render(pin);
    reads[0].next(testMessage);
    expect(render(pin)).toContain(testMessage.message);
    inaccessible.set(new Set([encodeId('42')]));
    expect(render(pin)).toContain(testMessage.message);
    inaccessible.set(new Set());
    expect(render(pin)).toContain(testMessage.message);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each(['chat', 'thread'] as const)('hides the pin when its %s loses access despite a late read', (scope) => {
    const threadId = encodeId('41');
    const target = { ...testMessage, replyRootId: threadId };
    fixture.componentRef.setInput('threadId', threadId);
    render(pin);
    reads[0].next(target);
    expect(render(pin)).toContain(target.message);
    reconnect.next(ResyncReason.Connected);
    inaccessible.set(new Set([scope === 'chat' ? target.chatId : threadId]));
    expect(render(pin)).toBe('测试用户 置顶了消息');
    reads[1].next(target);
    expect(render(pin)).toBe('测试用户 置顶了消息');
    expect(get).toHaveBeenCalledTimes(2);
    inaccessible.set(new Set());
    render(pin);
    reads[2].next(target);
    expect(render(pin)).toContain(target.message);
  });

  it('uses the generic label for inaccessible, missing and out-of-thread targets', () => {
    const root = encodeId('41');
    fixture.componentRef.setInput('threadId', root);
    render(pin);
    reads[0].next({ ...testMessage, replyRootId: encodeId('42') });
    expect(render(pin)).toBe('测试用户 置顶了消息');
    reconnect.next(ResyncReason.Connected);
    reads[1].next({ ...testMessage, replyRootId: root });
    expect(render(pin)).toContain(testMessage.message);
    resets.next({ chatId: testMessage.chatId, cursor: 'reset', reason: MessageSyncResetReason.expired });
    reads[2].error(new RpcError(RpcErrorCode.NotFound, 'missing'));
    expect(render(pin)).toBe('测试用户 置顶了消息');
    inaccessible.set(new Set([testMessage.chatId]));
    render(pin);
    reconnect.next(ResyncReason.Connected);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('drops a pending lookup on account change and preserves a read-only record snapshot', () => {
    render(pin);
    user.set({ uid: 2 });
    render(pin);
    reads[0].next(testMessage);
    expect(render(pin)).toBe('测试用户 置顶了消息');
    fixture.componentRef.setInput('freezePinTarget', true);
    render(pin);
    reads.at(-1)!.next({ ...testMessage, message: '快照' });
    expect(render(pin)).toContain('快照');
    realtime.acceptChange({ type: 'messageDeleted', payload: testMessage });
    reconnect.next(ResyncReason.Connected);
    expect(render(pin)).toContain('快照');
    inaccessible.set(new Set([testMessage.chatId]));
    expect(render(pin)).toContain('快照');
    user.set({ uid: 3 });
    expect(render(pin)).toBe('测试用户 置顶了消息');
  });

  it.each([
    [SystemMessageKind.member_added, 'added 小花'],
    [SystemMessageKind.friend_request_accepted, "accepted 小花's friend request"],
    [SystemMessageKind.thread_message_pinned, 'pinned a message in this thread'],
  ] as const)('does not guess a destination for legacy %s', (systemKind, message) => {
    fixture.componentRef.setInput('interactive', true);
    render({ messageType: MessageType.system, systemKind, message, replyRootId: testMessage.id });
    expect(fixture.nativeElement.querySelectorAll('a')).toHaveLength(1);
  });

  it('preserves translation word order and links when changing languages', async () => {
    fixture.componentRef.setInput('interactive', true);
    const transloco = TestBed.inject(TranslocoService);
    const target = {
      messageType: MessageType.system,
      systemKind: SystemMessageKind.friend_request_accepted,
      message: "accepted 小花's friend request",
      systemLinks: { uid: 42 },
    };
    for (const [locale, accepted, pinned] of [
      ['zh-CN', '测试用户 接受了 小花 的好友申请', '测试用户 在本话题中置顶了消息'],
      ['en', "测试用户 accepted 小花's friend request", 'In this thread, 测试用户 pinned a message'],
      ['zh-TW', '测试用户 接受了 小花 的好友申請', '测试用户 在本話題中置頂了訊息'],
    ]) {
      await firstValueFrom(transloco.load(locale));
      transloco.setActiveLang(locale);
      expect(render(target)).toBe(accepted);
      expect(fixture.nativeElement.querySelectorAll('a')[1].getAttribute('href')).toBe('/profile/42');
      expect(
        render({
          messageType: MessageType.system,
          systemKind: SystemMessageKind.thread_message_pinned,
          message: 'pinned a message in this thread',
          systemLinks: { messageId: testMessage.id },
        }),
      ).toBe(pinned);
      expect(fixture.nativeElement.querySelectorAll('a')[1].getAttribute('href')).toBe('/m/ACAAAAAAAAEAIAAAAAAACw');
      if (locale === 'en') {
        render({ ...pin, systemKind: SystemMessageKind.thread_message_unpinned });
        expect(fixture.nativeElement.querySelector('.notice-prefix').textContent.trim()).toBe(
          'In this thread, 测试用户 unpinned',
        );
        expect(fixture.nativeElement.querySelector('.notice-actor a').textContent).toBe('测试用户');
        expect(fixture.nativeElement.querySelector('.notice-target').textContent.trim()).toBe('a message');
      }
    }
  });

  it('renders target names as text even when they contain markup or interpolation markers', () => {
    fixture.componentRef.setInput('interactive', true);
    const name = '<img src=x> {{ target }} \uFFFC';
    expect(
      render({
        messageType: MessageType.system,
        systemKind: SystemMessageKind.friend_request_accepted,
        message: `accepted ${name}'s friend request`,
        systemLinks: { uid: 42 },
      }),
    ).toBe(`测试用户 接受了 ${name} 的好友申请`);
    expect(fixture.nativeElement.querySelector('img')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('a')).toHaveLength(2);
  });

  it('keeps unknown system text instead of silently discarding it', () => {
    expect(render({ messageType: MessageType.system, message: 'changed the group theme' })).toBe(
      '测试用户 changed the group theme',
    );
  });

  it('does not translate or highlight a user message that happens to contain a protocol phrase', () => {
    expect(render({ messageType: MessageType.text, message: 'joined the chat' })).toBe('joined the chat');
    expect(fixture.nativeElement.classList.contains('action')).toBe(false);
  });

  it('renders a ready standalone link as a literal share title and follows metadata updates', () => {
    const url = 'https://example.com/article';
    const source = { message: url, metadata: { linkPreviews: [{ url, status: LinkPreviewStatus.pending }] } };
    expect(render(source)).toBe(url);
    expect(
      render({
        ...source,
        metadata: { linkPreviews: [{ url, status: LinkPreviewStatus.ready, title: '<b>标题</b>' }] },
      }),
    ).toBe('[分享]<b>标题</b>');
    expect(fixture.nativeElement.querySelector('b, a')).toBeNull();
    expect(render({ ...source, metadata: { linkPreviews: [{ url, status: LinkPreviewStatus.ready }] } })).toBe(
      '[分享]example.com',
    );
    expect(render(source)).toBe(url);
  });

  it('shows the original link instead of a share title for a disabled preview', () => {
    const url = 'https://example.com/article';
    expect(
      render({
        message: url,
        metadata: { linkPreviews: [{ url, status: LinkPreviewStatus.disabled, title: 'Hidden title' }] },
      }),
    ).toBe(url);
  });

  it.each([
    ['[](https://example.com/article)', 'https://example.com/article'],
    [' \n [](https://example.com/a(b)) \n ', 'https://example.com/a(b)'],
    [String.raw`[](https://example.com/a\(b\))`, 'https://example.com/a(b)'],
    ['[](<https://example.com/a> "Link title")', 'https://example.com/a'],
  ])('renders a standalone empty-label link as a share summary: %s', (message, url) => {
    const source = {
      message,
      metadata: { linkPreviews: [{ url, status: LinkPreviewStatus.ready, title: '<b>标题</b>' }] },
    };
    expect(render(source)).toBe('[分享]<b>标题</b>');
    expect(fixture.nativeElement.querySelector('b, a')).toBeNull();
    expect(render({ ...source, metadata: { linkPreviews: [{ url, status: LinkPreviewStatus.ready }] } })).toBe(
      '[分享]example.com',
    );
  });

  it('keeps the URL visible while an empty-label link preview changes state', () => {
    const url = 'https://example.com/article';
    const message = `[](${url})`;
    expect(render({ message, metadata: undefined })).toBe(url);
    for (const status of [
      LinkPreviewStatus.pending,
      LinkPreviewStatus.ready,
      LinkPreviewStatus.unavailable,
      LinkPreviewStatus.disabled,
    ]) {
      expect(render({ message, metadata: { linkPreviews: [{ url, status, title: '标题' }] } })).toBe(
        status === LinkPreviewStatus.ready ? '[分享]标题' : url,
      );
    }
    const preview = { url, status: LinkPreviewStatus.ready, title: '标题' };
    expect(render({ message, metadata: { linkPreviews: [preview, preview] } })).toBe(url);
    expect(render({ message, metadata: { linkPreviews: [{ ...preview, url: 'https://other.example/' }] } })).toBe(url);
    expect(render({ message, metadata: { linkPreviews: [{ ...preview, url: 'not a URL' }] } })).toBe(url);
  });

  it('preserves labels, surrounding text and Markdown structure instead of making them share summaries', () => {
    const url = 'https://example.com/article';
    const metadata = { linkPreviews: [{ url, status: LinkPreviewStatus.ready, title: '标题' }] };
    for (const [message, expected] of [
      [`[说明](${url})`, '说明'],
      [`前文 [](${url}) 后文`, '前文 后文'],
      [`[](${url}) [另一个](https://other.example/)`, '另一个'],
      [`[](${url}) [](${url})`, ''],
      [`\`[](${url})\``, `[](${url})`],
      [`**[](${url})**`, ''],
      ['[](javascript:alert(1))', '[](javascript:alert(1))'],
    ]) {
      expect(render({ message, metadata })).toBe(expected);
    }
  });

  it('keeps ordinary text and unmatched links out of share summaries', () => {
    const url = 'https://example.com/article';
    const metadata = { linkPreviews: [{ url, status: LinkPreviewStatus.ready, title: '标题' }] };
    for (const message of ['说明 ' + url, 'https://other.example/', url + ' https://example.com/other']) {
      expect(render({ message, metadata })).not.toContain('[分享]');
    }
    expect(
      render({ message: url, metadata: { linkPreviews: [...metadata.linkPreviews, ...metadata.linkPreviews] } }),
    ).toBe(url);
    expect(render({ message: url, metadata, isDeleted: true })).toBe('消息已删除');
    expect(
      render({
        message: url,
        metadata,
        attachments: [{ id: testMessage.id, url: '/media', kind: 'image/jpeg', size: 1, fileName: 'image' }],
      }),
    ).not.toContain('[分享]');
  });

  it('describes an invitation instead of displaying its protocol code', () => {
    expect(render({ messageType: MessageType.invite, message: 'abcdefghij' })).toBe('[邀请]');
    expect(fixture.nativeElement.classList.contains('action')).toBe(true);
  });

  it('marks generated media labels and deletion notices as actions, but leaves user captions as text', () => {
    expect(render({ messageType: MessageType.audio, message: undefined })).toBe('[语音]');
    expect(fixture.nativeElement.classList.contains('action')).toBe(true);
    expect(render({ messageType: MessageType.file, message: '我的文件说明' })).toBe('我的文件说明');
    expect(fixture.nativeElement.classList.contains('action')).toBe(false);
    expect(render({ isDeleted: true })).toBe('消息已删除');
    expect(fixture.nativeElement.classList.contains('action')).toBe(true);
  });
  it('uses generic attachment labels regardless of attachment availability', () => {
    const attachment = {
      id: testMessage.id,
      kind: 'image/jpeg',
      url: '/gone',
      size: 1,
      fileName: 'photo',
      state: AttachmentState.unavailable,
    };
    expect(render({ message: undefined, attachments: [attachment] })).toBe('[图片]');
    expect(render({ message: '图片说明', attachments: [attachment] })).toContain('图片说明');
  });
  it('appends the full sticker emoji to the localized label when available', () => {
    const preview = { messageType: MessageType.sticker, message: undefined };
    const sticker = { emoji: '🧑🏽‍🚀🌙' };
    expect(render({ ...preview, sticker })).toBe('[贴纸] 🧑🏽‍🚀🌙');
    expect(render(preview)).toBe('[贴纸]');
    expect(render({ ...preview, sticker: { emoji: '' } })).toBe('[贴纸]');
    expect(render({ ...preview, sticker, isDeleted: true })).toBe('消息已删除');
  });
  it('keeps attachment types alongside a caption and resolves mentions in the caption', () => {
    const attachment = { id: testMessage.id, url: '/local-media', size: 1, fileName: '附件' };
    const text = render({
      message: '给 @[uid:2] 看看',
      mentions: [{ uid: 2, username: '小花', gender: 0 }],
      attachments: [
        { ...attachment, kind: 'image/jpeg' },
        { ...attachment, kind: 'image/png' },
        { ...attachment, kind: 'video/mp4' },
      ],
    });
    expect(text).toContain('[图片]');
    expect(text).toContain('[视频]');
    expect(text.match(/\[图片\]/g)).toHaveLength(1);
    expect(text).toContain('给 @小花 看看');
    expect(fixture.nativeElement.querySelector('a')).toBeNull();
  });
});
