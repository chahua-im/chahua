import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { IonPopover } from '@ionic/angular';
import { AttachmentState, ChatAttachmentKindFilter } from '../../../generated/models';
import { vi } from 'vitest';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testChat, testMessage, wireChat, wireMessage } from '../../api/testing';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { useInstalledIOS } from '../../messages/message-attachments/attachment-download.testing';
import { MediaKind } from '../../messages/message-attachments/media-kind';
import { SessionStore } from '../../session/session-store';
import { ChatAttachments } from './chat-attachments';

const photo = {
  id: '9007199254744001',
  messageId: wireMessage.id,
  kind: 'image/jpeg',
  url: 'https://media.invalid/photo.jpg',
  fileName: 'photo.jpg',
  size: 10,
  order: 0,
  messageCreatedAt: wireMessage.createdAt,
};
const video = {
  ...photo,
  id: '9007199254744002',
  kind: 'video/mp4',
  url: 'https://media.invalid/video.mp4',
  fileName: 'video.mp4',
  order: 1,
};
const report = {
  ...photo,
  sender: wireMessage.sender,
  fileName: '年报.修订版.PDF',
  kind: 'application/pdf',
  size: 1536,
  url: 'https://media.invalid/report.pdf',
  messageCreatedAt: '2026-02-15T00:00:00Z',
};
const second = { ...photo, id: '9007199254744003', url: 'https://media.invalid/second.jpg', order: 2 };

describe('ChatAttachments media viewer', () => {
  let peer: RpcTestPeer;
  const create = vi.fn().mockResolvedValue(true);
  beforeEach(() => {
    create.mockClear();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        provideRouter([]),
        { provide: SessionStore, useValue: { user: () => ({ uid: 1 }) } },
      ],
    });
    vi.spyOn(TestBed.inject(Router), 'navigate').mockImplementation(create);
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => peer.verify());
  function selectFromMenu(fixture: ComponentFixture<ChatAttachments>, target: HTMLElement) {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 88, clientY: 55 });
    target.dispatchEvent(event);
    fixture.detectChanges();
    expect(event.defaultPrevented).toBe(true);
    expect(fixture.nativeElement.querySelector('ion-popover').event).toBe(event);
    peer.expectNone('messages.get');
    const selected = fixture.componentInstance['menu']()!;
    expect(selected.event).toBe(event);
    return selected.item;
  }
  async function open(
    attachments = [{ ...second }, { ...photo, id: '9007199254744004', messageId: '9007199254741005' }],
  ) {
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    peer
      .expect('attachments.listForChat', {
        chatId: wireChat.id,
        kind: ChatAttachmentKindFilter.image,
        includeSender: false,
        limit: 36,
      })
      .flush({ attachments });
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }
  it('reveals a masked photo before fetching its album', async () => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    try {
      const masked = { ...photo, spoilered: true };
      const fixture = await open([masked]);
      const root: HTMLElement = fixture.nativeElement;
      root.querySelector<HTMLElement>('app-media-spoiler')!.click();
      fixture.detectChanges();
      peer.expectNone('messages.get');
      expect(root.querySelector('app-media-spoiler')).toBeNull();
      expect(root.querySelector('img')?.src).toBe(photo.url);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('settles each thumbnail placeholder independently on load or failure', async () => {
    const fixture = await open();
    const grid: HTMLElement = fixture.nativeElement.querySelector('.media');
    const [first, second] = grid.querySelectorAll('img');
    expect(grid.querySelectorAll('.skeleton-block')).toHaveLength(2);
    first.dispatchEvent(new Event('load'));
    expect(grid.querySelectorAll('.skeleton-block')).toHaveLength(1);
    second.dispatchEvent(new Event('error'));
    expect(grid.querySelector('.skeleton-block')).toBeNull();
  });

  it('renders video names without loading media and opens the selected video on demand', async () => {
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('kind', ChatAttachmentKindFilter.video);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.media > .skeleton-block')).not.toBeNull();
    peer
      .expect('attachments.listForChat', {
        chatId: wireChat.id,
        kind: ChatAttachmentKindFilter.video,
        includeSender: false,
        limit: 36,
      })
      .flush({ attachments: [video] });
    await fixture.whenStable();
    fixture.detectChanges();
    const grid: HTMLElement = fixture.nativeElement.querySelector('.media');
    expect(grid.textContent).toContain(video.fileName);
    expect(grid.querySelector('video, img, source, [src], [poster], a')).toBeNull();
    peer.expectNone('messages.get');
    grid.querySelector<HTMLButtonElement>('.preview')!.click();
    peer
      .expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ ...wireMessage, attachments: [photo, video] });
    await fixture.whenStable();
    expect(create).toHaveBeenCalledWith(['/media'], { state: { media: expect.any(Array), initial: 1 } });
  });

  it('groups files by local month across pages and keeps the original file link separate from locate', async () => {
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('kind', ChatAttachmentKindFilter.other);
    fixture.detectChanges();
    const params = { chatId: wireChat.id, kind: ChatAttachmentKindFilter.other, includeSender: true, limit: 36 };
    peer.expect('attachments.listForChat', params).flush({ attachments: [report], olderCursor: wireMessage.id });
    await fixture.whenStable();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const link = root.querySelector<HTMLAnchorElement>('a.file')!;
    expect(link.href).toBe(report.url);
    expect(link.querySelector('.name')!.textContent).toBe(report.fileName);
    expect(link.querySelector('.name span:last-child')!.textContent).toBe('.PDF');
    expect(link.querySelector('.meta')!.textContent).toContain('1.5 KB');
    expect(link.querySelector('.locate')).toBeNull();
    const next = fixture.componentInstance['load'](true);
    peer.expect('attachments.listForChat', { ...params, before: wireMessage.id }).flush({
      attachments: [
        {
          ...report,
          id: second.id,
          messageId: '9007199254741001',
          fileName: '计划.pdf',
          url: 'https://media.invalid/plan.pdf',
        },
        {
          ...report,
          id: video.id,
          messageId: '9007199254740999',
          fileName: 'README',
          kind: 'text/plain',
          url: 'https://media.invalid/README',
          messageCreatedAt: '2026-01-10T00:00:00Z',
        },
      ],
    });
    await next;
    fixture.detectChanges();
    expect(root.querySelectorAll('.month')).toHaveLength(2);
    expect(root.querySelector('ion-list')!.querySelectorAll('ion-item')).toHaveLength(2);
    expect(root.querySelector('a.file')).toBe(link);
    expect(root.querySelector('ion-list:last-of-type .badge ion-icon')).not.toBeNull();
    const navigate = vi.spyOn(TestBed.inject(ConversationNavigation), 'open').mockResolvedValue(true);
    expect(root.querySelector('.locate')).toBeNull();
    const selected = selectFromMenu(fixture, link);
    expect(selected.url).toBe(report.url);
    void fixture.componentInstance['locate'](selected);
    const replyRootId = '9007199254741001';
    peer
      .expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ ...wireMessage, replyRootId });
    await fixture.whenStable();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(testChat.id, encodeId(replyRootId), testMessage.id);
  });

  it.each([
    { kind: ChatAttachmentKindFilter.image, item: photo, older: second },
    {
      kind: ChatAttachmentKindFilter.other,
      item: report,
      older: { ...report, id: second.id, fileName: '附录.pdf', url: 'https://media.invalid/appendix.pdf' },
    },
  ])('shows the initial $kind layout and keeps items during a pagination retry', async ({ kind, item, older }) => {
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('kind', kind);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    const grid = kind !== ChatAttachmentKindFilter.other;
    const skeleton = grid ? '.media > .skeleton-block' : 'ion-item .skeleton-line';
    expect(el.querySelector(skeleton)).not.toBeNull();
    const params = { chatId: wireChat.id, kind, includeSender: !grid, limit: 36 };
    peer.expect('attachments.listForChat', params).flush({ attachments: [item], olderCursor: wireMessage.id });
    await fixture.whenStable();
    fixture.detectChanges();
    const selector = grid ? '.media .preview' : 'a.file';
    const first = el.querySelector(selector);
    expect(first).not.toBeNull();
    const next = { ...params, before: wireMessage.id };
    const more = fixture.componentInstance['load'](true);
    peer.expect('attachments.listForChat', next).error(1503);
    await more;
    fixture.detectChanges();
    el.querySelector<HTMLElement>('app-load-error ion-button')!.click();
    fixture.detectChanges();
    expect(el.querySelector(selector)).toBe(first);
    expect(el.querySelector(skeleton)).toBeNull();
    peer.expect('attachments.listForChat', next).flush({ attachments: [{ ...older, messageId: '9007199254741001' }] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelectorAll(selector)).toHaveLength(2);
    expect(el.querySelector(selector)).toBe(first);
  });
  it('fetches the clicked message and opens its full mixed album rather than the media tab contents', async () => {
    const fixture = await open();
    const item = fixture.componentInstance['items']()[0];
    const operation = fixture.componentInstance['view'](item);
    await fixture.componentInstance['view'](item);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.opening ion-spinner')).not.toBeNull();
    peer
      .expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ ...wireMessage, attachments: [{ ...photo }, { ...video }, { ...second }], hasAttachments: true });
    await operation;
    expect(create).toHaveBeenCalledExactlyOnceWith(
      ['/media'],
      expect.objectContaining({
        state: {
          media: [
            expect.objectContaining({ kind: MediaKind.Image, url: photo.url }),
            expect.objectContaining({ kind: MediaKind.Video }),
            expect.objectContaining({ url: second.url }),
          ],
          initial: 2,
        },
      }),
    );
    expect(fixture.componentInstance['opening']()).toBeUndefined();
  });
  it('preserves unavailable siblings and the clicked item index in the viewer album', async () => {
    const fixture = await open();
    fixture.nativeElement.querySelector('.preview img').click();
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      ...wireMessage,
      attachments: [{ ...photo, state: AttachmentState.unavailable }, second],
    });
    await fixture.whenStable();
    expect(create).toHaveBeenCalledWith(['/media'], {
      state: {
        media: [
          expect.objectContaining({ url: photo.url, state: AttachmentState.unavailable }),
          expect.objectContaining({ url: second.url }),
        ],
        initial: 1,
      },
    });
  });
  it('shows a toast if the album cannot be read and allows retrying the tile', async () => {
    const fixture = await open();
    const item = fixture.componentInstance['items']()[0];
    const operation = fixture.componentInstance['view'](item);
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).error(1503);
    await operation;
    expect(create).not.toHaveBeenCalled();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-toast')).toMatchObject({
      isOpen: true,
      message: '无法打开媒体，请重试。',
    });
    expect(fixture.componentInstance['opening']()).toBeUndefined();
    const retry = fixture.componentInstance['view'](item);
    peer
      .expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ ...wireMessage, attachments: [{ ...second }] });
    await retry;
    expect(create).toHaveBeenCalledOnce();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-toast')).toBeNull();
  });
  it('keeps the forwarded copy and its tile when the original message no longer includes the image', async () => {
    const fixture = await open([second, { ...second, messageId: '9007199254741005' }]);
    const grid: HTMLElement = fixture.nativeElement.querySelector('.media');
    const [source, forwarded] = grid.querySelectorAll<HTMLButtonElement>('.preview');
    source.click();
    fixture.detectChanges();
    expect(source.querySelector('ion-spinner')).not.toBeNull();
    expect(forwarded.querySelector('ion-spinner')).toBeNull();
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      ...wireMessage,
      attachments: [photo],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(grid.querySelectorAll('.preview')).toHaveLength(1);
    expect(grid.querySelector('.preview')).toBe(forwarded);
    expect(create).not.toHaveBeenCalled();
  });
  it('does not fall back to a cached URL when the fetched attachment is unavailable', async () => {
    const fixture = await open();
    const operation = fixture.componentInstance['view'](fixture.componentInstance['items']()[0]);
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      ...wireMessage,
      attachments: [{ ...second, state: AttachmentState.unavailable }, photo],
    });
    await operation;
    expect(create).not.toHaveBeenCalled();
    expect(fixture.componentInstance['items']().some((item) => item.url === second.url)).toBe(false);
  });
  it('opens the cached attachment when the message was recalled', async () => {
    const fixture = await open();
    const operation = fixture.componentInstance['view'](fixture.componentInstance['items']()[0]);
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      ...wireMessage,
      isDeleted: true,
      attachments: [],
    });
    await operation;
    expect(create).toHaveBeenCalledWith(['/media'], {
      state: { media: [expect.objectContaining({ url: second.url })], initial: 0 },
    });
  });
  it('never opens an unavailable attachment even on a recalled message', async () => {
    const fixture = await open();
    const operation = fixture.componentInstance['view'](fixture.componentInstance['items']()[0]);
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      ...wireMessage,
      isDeleted: true,
      attachments: [{ ...second, state: AttachmentState.unavailable }],
    });
    await operation;
    expect(create).not.toHaveBeenCalled();
  });

  it('scopes pagination to the thread and ignores late pages and previews after switching threads', async () => {
    const fixture = TestBed.createComponent(ChatAttachments);
    const component = fixture.componentInstance;
    const params = {
      chatId: wireChat.id,
      threadId: '9007199254741001',
      kind: ChatAttachmentKindFilter.image,
      includeSender: false,
      limit: 36,
    };
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('threadId', encodeId(params.threadId));
    fixture.detectChanges();
    peer.expect('attachments.listForChat', params).flush({ attachments: [photo], olderCursor: wireMessage.id });
    await fixture.whenStable();
    const older = component['load'](true);
    const page = peer.expect('attachments.listForChat', { ...params, before: wireMessage.id });
    const preview = component['view'](component['items']()[0]);
    const message = peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });

    const next = '9007199254741005';
    fixture.componentRef.setInput('threadId', encodeId(next));
    fixture.detectChanges();
    peer.expect('attachments.listForChat', { ...params, threadId: next }).flush({ attachments: [] });
    await fixture.whenStable();
    page.flush({ attachments: [second], olderCursor: params.threadId });
    message.flush({ ...wireMessage, attachments: [photo] });
    await Promise.all([older, preview]);
    expect(component['items']()).toEqual([]);
    expect(component['cursor']()).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it('locates the selected image from chat details without opening its album', async () => {
    const fixture = await open();
    const navigate = vi.spyOn(TestBed.inject(ConversationNavigation), 'open').mockResolvedValue(true);
    const grid: HTMLElement = fixture.nativeElement.querySelector('.media');
    expect(grid.querySelector('.locate')).toBeNull();
    const buttons = grid.querySelectorAll<HTMLButtonElement>('.preview');
    expect(buttons).toHaveLength(2);
    peer.expectNone('messages.get');
    void fixture.componentInstance['locate'](selectFromMenu(fixture, buttons[1]));
    const messageId = '9007199254741005';
    peer.expect('messages.get', { chatId: wireChat.id, messageId }).flush({ ...wireMessage, id: messageId });
    await fixture.whenStable();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(testChat.id, undefined, encodeId(messageId));
    expect(create).not.toHaveBeenCalled();
  });

  it('shows a toast when locating an image fails and clears it on dismissal', async () => {
    const fixture = await open();
    const component = fixture.componentInstance;
    const locating = component['locate'](component['items']()[0]);
    peer.expect('messages.get').error(1503);
    await locating;
    fixture.detectChanges();
    const toast = fixture.nativeElement.querySelector('ion-toast');
    expect(toast).toMatchObject({ isOpen: true, message: '无法定位原消息，请重试。' });
    toast.dispatchEvent(new CustomEvent('didDismiss'));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-toast')).toBeNull();
  });

  it.each([
    { kind: ChatAttachmentKindFilter.image, item: photo, threadId: wireMessage.id },
    { kind: ChatAttachmentKindFilter.video, item: video, threadId: '9007199254741001' },
    { kind: ChatAttachmentKindFilter.other, item: report, threadId: '9007199254741001' },
  ])('locates a $kind attachment directly inside thread $threadId', async ({ kind, item, threadId }) => {
    const navigate = vi.spyOn(TestBed.inject(ConversationNavigation), 'open').mockResolvedValue(true);
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('threadId', encodeId(threadId));
    fixture.componentRef.setInput('kind', kind);
    fixture.detectChanges();
    const file = kind === ChatAttachmentKindFilter.other;
    peer
      .expect('attachments.listForChat', {
        chatId: wireChat.id,
        threadId,
        kind,
        includeSender: file,
        limit: 36,
      })
      .flush({ attachments: [item] });
    await fixture.whenStable();
    fixture.detectChanges();
    const target = fixture.nativeElement.querySelector(file ? 'a.file' : '.tile .preview');
    const locating = fixture.componentInstance['locate'](selectFromMenu(fixture, target));
    peer.expectNone('messages.get');
    await locating;
    expect(create).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(testChat.id, encodeId(threadId), testMessage.id);
  });

  it('opens the touch menu once, suppresses the following click and cancels on scrolling', async () => {
    const fixture = await open();
    const target: HTMLButtonElement = fixture.nativeElement.querySelector('.preview');
    const pointer = (name: string, y = 22) =>
      target.dispatchEvent(
        new PointerEvent(name, {
          pointerType: 'touch',
          isPrimary: true,
          button: 0,
          clientX: 45,
          clientY: y,
        }),
      );
    vi.useFakeTimers();
    try {
      pointer('pointerdown');
      pointer('pointermove', 45);
      vi.advanceTimersByTime(500);
      expect(fixture.componentInstance['menu']()).toBeUndefined();
      pointer('pointerdown');
      vi.advanceTimersByTime(500);
      const menu = fixture.componentInstance['menu']();
      expect(menu?.item.fileName).toBe(second.fileName);
      target.dispatchEvent(new MouseEvent('contextmenu', { cancelable: true }));
      pointer('pointerup');
      const release = new Event('touchend', { cancelable: true });
      target.dispatchEvent(release);
      expect(release.defaultPrevented).toBe(true);
      target.click();
      expect(fixture.componentInstance['menu']()).toBe(menu);
      peer.expectNone('messages.get');
      expect(create).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['text/plain', MediaKind.Text],
    ['application/x-sh', MediaKind.Text],
    ['audio/wav', MediaKind.Audio],
    ['application/zip', MediaKind.File],
  ] as const)('opens a %s file directly using list metadata without looking up its message', async (kind, preview) => {
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('kind', ChatAttachmentKindFilter.other);
    fixture.detectChanges();
    const item = { ...photo, kind, fileName: 'example', url: '/files/example' };
    peer.expect('attachments.listForChat').flush({ attachments: [item] });
    await fixture.whenStable();
    fixture.detectChanges();
    fixture.nativeElement.querySelector('a.file').click();
    expect(create).toHaveBeenCalledExactlyOnceWith(['/media'], {
      state: {
        media: [
          {
            id: encodeId(item.id),
            url: item.url,
            fileName: item.fileName,
            kind: preview,
            size: item.size,
            origin: { chatId: testChat.id, messageId: testMessage.id, createdAt: item.messageCreatedAt },
          },
        ],
        initial: 0,
      },
    });
    peer.expectNone('messages.get');
  });

  it('links the selected attachment to the browser download in the menu without creating a queue', async () => {
    const fixture = await open();
    const item = selectFromMenu(fixture, fixture.nativeElement.querySelector('.preview'));
    const menu = fixture.debugElement.query(By.directive(IonPopover)).componentInstance as IonPopover;
    const content = menu.template.createEmbeddedView({});
    content.detectChanges();
    const link = (content.rootNodes[0] as HTMLElement).querySelector('ion-item')!;
    expect(link.href).toBe('/attachments/' + second.id + '/download?url=' + encodeURIComponent(second.url));
    expect(link.download).toBe(item.fileName);
    content.destroy();
    expect(fixture.componentInstance['download']).toBeUndefined();
    expect(fixture.nativeElement.querySelector('app-downloading-icon')).toBeNull();
  });

  it.each([
    [ChatAttachmentKindFilter.image, photo, '.preview'],
    [ChatAttachmentKindFilter.video, video, '.preview'],
    [ChatAttachmentKindFilter.other, report, 'a.file'],
  ] as const)('marks only the chosen %s copy while downloading on iOS', async (kind, file, selector) => {
    useInstalledIOS();
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('kind', kind);
    fixture.detectChanges();
    peer.expect('attachments.listForChat').flush({
      attachments: [file, { ...file, messageId: '9007199254741005' }],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const [source, forwarded] = root.querySelectorAll<HTMLElement>(selector);
    const item = selectFromMenu(fixture, forwarded);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    try {
      const request = fixture.componentInstance['download']!.start(
        new MouseEvent('click'),
        item,
        fixture.componentInstance['origin'](item),
      );
      fixture.detectChanges();
      expect(source.querySelector('app-downloading-icon')).toBeNull();
      expect(forwarded.querySelector('app-downloading-icon')).not.toBeNull();
      expect(forwarded.querySelector('ion-spinner')).toBeNull();
      if (kind === ChatAttachmentKindFilter.video) {
        expect(source.querySelector('ion-icon')).not.toBeNull();
        expect(forwarded.querySelector('ion-icon')).toBeNull();
      }
      await request;
      fixture.detectChanges();
      expect(forwarded.querySelector('app-downloading-icon')).toBeNull();
      if (kind === ChatAttachmentKindFilter.video) expect(forwarded.querySelector('ion-icon')).not.toBeNull();
      expect(fixture.componentInstance['download']!.tasks()[0].failed()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not navigate from a stale attachment after switching media tabs', async () => {
    const fixture = await open();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const operation = fixture.componentInstance['locate'](fixture.componentInstance['items']()[0]);
    const request = peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });
    fixture.componentRef.setInput('kind', ChatAttachmentKindFilter.video);
    fixture.detectChanges();
    peer
      .expect('attachments.listForChat', {
        chatId: wireChat.id,
        kind: ChatAttachmentKindFilter.video,
        includeSender: false,
        limit: 36,
      })
      .flush({ attachments: [] });
    request.flush(structuredClone(wireMessage));
    await operation;
    expect(navigate).not.toHaveBeenCalled();
    expect(fixture.componentInstance['notice']()).toBeUndefined();
  });

  it('does not open a viewer after its source component is destroyed', async () => {
    const fixture = await open();
    const operation = fixture.componentInstance['view'](fixture.componentInstance['items']()[0]);
    const request = peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });
    fixture.destroy();
    request.flush(structuredClone(wireMessage));
    await operation;
    expect(create).not.toHaveBeenCalled();
  });
});
