import { Router } from '@angular/router';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import {
  alertCircleOutline,
  checkmarkDoneOutline,
  checkmarkOutline,
  cloudUploadOutline,
  timeOutline,
} from 'ionicons/icons';
import { vi } from 'vitest';
import {
  AttachmentUploadPurpose,
  LinkPreviewStatus,
  MessageType,
  SystemMessageKind,
  type MessagePreview,
} from '../../../generated/models';
import { encodeId } from '../../api/snowflake-id';
import { testMessage } from '../../api/testing';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { MessageDelivery } from '../message-delivery';
import { UploadStatus, type AttachmentUpload } from '../upload';
import { UploadErrorCode, UploadStage } from '../upload-error';
import { UploadFailure } from '../upload-failure';
import { stubWaveform } from '../voice-player/voice-player.testing';
import { Message, type MessageContent } from './message';

describe('Message', () => {
  beforeEach(() => {
    stubWaveform();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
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
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function pointer(element: HTMLElement, type: string, options: PointerEventInit = {}) {
    element.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerType: 'touch',
        pointerId: 1,
        isPrimary: true,
        clientX: 50,
        clientY: 50,
        ...options,
      }),
    );
  }

  async function render() {
    await TestBed.configureTestingModule({
      imports: [Message],
    }).compileComponents();
    const fixture = TestBed.createComponent(Message);
    fixture.componentRef.setInput('message', {
      ...testMessage,
      createdAt: new Date(2026, 8, 5, 9, 7).toISOString(),
      sender: {
        uid: 2,
        name: '小茶',
        gender: 2,
        avatarUrl: 'https://example.com/avatar.jpg',
        userGroup: { groupId: 3, name: 'Lv.3', chatGroupColor: '#4e92cc' },
      },
    });
    fixture.componentRef.setInput('own', false);
    fixture.detectChanges();
    return fixture;
  }

  it('credits the thread starter and counts full days between the root and the notice', async () => {
    const fixture = await render();
    const notice = {
      ...testMessage,
      id: encodeId('555'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.thread_started,
      sender: { uid: 2, name: '小茶', gender: 2 },
      createdAt: '2026-09-08T11:59:59Z',
      systemLinks: { messageId: testMessage.id },
      threadTargetPreview: { ...testMessage, createdAt: '2026-09-05T12:00:00Z', mentions: [] },
    };
    fixture.componentRef.setInput('message', notice);
    fixture.detectChanges();
    const reason = fixture.nativeElement.querySelector('app-thread-notice .reason');
    expect(reason.textContent.trim()).toBe('小茶 在 2 天前的消息上开启了新话题');
    fixture.componentRef.setInput('message', { ...notice, threadTargetPreview: undefined });
    fixture.detectChanges();
    expect(reason.textContent.trim()).toBe('小茶 开启了新话题');
    fixture.componentRef.setInput('message', {
      ...notice,
      systemLinks: { messageId: testMessage.id, threadIntervalDays: 1 },
      threadTargetPreview: undefined,
    });
    fixture.detectChanges();
    expect(reason.textContent.trim()).toBe('小茶 在 1 天前的消息上开启了新话题');
  });

  it('opens the referenced thread, protects blocked previews and disables vanished targets', async () => {
    const hidden = signal(false);
    TestBed.overrideProvider(BlockedGroupMessages, { useValue: { hidesThreadPreview: () => hidden() } });
    const fixture = await render();
    const root = { ...testMessage, mentions: [], message: 'secret root' };
    const notice = {
      ...testMessage,
      id: encodeId('555'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.thread_revived,
      systemLinks: { messageId: root.id },
      threadTargetPreview: root,
    };
    fixture.componentRef.setInput('message', notice);
    fixture.componentRef.setInput('canOpenThread', true);
    fixture.detectChanges();
    const open = vi.fn();
    fixture.componentInstance.openThread.subscribe(open);
    const button = fixture.nativeElement.querySelector('app-thread-notice button');
    expect(button.querySelector('.reason').textContent.trim()).toBe('测试用户 回复了一个沉寂的话题');
    fixture.componentRef.setInput('message', {
      ...notice,
      sender: { uid: 2, name: '小茶', gender: 2 },
      systemLinks: { messageId: root.id, threadIntervalDays: 7 },
    });
    fixture.detectChanges();
    expect(button.querySelector('.reason').textContent.trim()).toBe('小茶 回复了沉寂了 7 天的话题');
    expect(button.textContent).toContain('secret root');
    button.click();
    expect(open).toHaveBeenCalledWith(root.id);
    hidden.set(true);
    fixture.detectChanges();
    expect(button.textContent).not.toContain('secret root');
    fixture.componentRef.setInput('message', { ...notice, threadTargetPreview: undefined });
    fixture.detectChanges();
    expect(button.disabled).toBe(true);
    button.click();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('shows link previews only for live content and disables them in menu and selection', async () => {
    const fixture = await render();
    expect(fixture.nativeElement.querySelector('app-message-link-previews')).toBeNull();
    const message = {
      ...testMessage,
      metadata: { linkPreviews: [{ url: 'https://example.com/', status: LinkPreviewStatus.ready, title: 'Example' }] },
    };
    fixture.componentRef.setInput('message', message);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message-link-previews a')).not.toBeNull();
    fixture.componentRef.setInput('preview', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message-link-previews a')).toBeNull();
    fixture.componentRef.setInput('preview', false);
    fixture.componentRef.setInput('selecting', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message-link-previews a')).toBeNull();
    fixture.componentRef.setInput('selecting', false);
    fixture.componentRef.setInput('message', { ...message, isDeleted: true });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message-link-previews')).toBeNull();
  });

  it('renders a lone URL as original text and an inline preview with timestamp and delivery status', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('own', true);
    fixture.componentRef.setInput('message', {
      ...testMessage,
      message: ' \nhttps://example.com\n ',
      metadata: {
        linkPreviews: [
          {
            url: 'https://example.com/',
            status: LinkPreviewStatus.ready,
            title: 'Example',
            description: 'A page description',
          },
        ],
      },
    });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('.bubble.card-bubble')).toBeNull();
    expect(element.querySelectorAll('app-message-link-previews')).toHaveLength(1);
    expect(element.querySelector('app-message-text')?.textContent).toContain('https://example.com');
    expect(element.querySelector('.sender')).not.toBeNull();
    expect(element.querySelector('app-message-link-previews a')?.getAttribute('href')).toBe('https://example.com/');
    expect(element.querySelector('.description')?.textContent).toBe('A page description');
    expect(element.querySelectorAll('time')).toHaveLength(1);
    expect(element.querySelector('.message-body .timestamp app-message-status')).not.toBeNull();
    fixture.componentRef.setInput('preview', true);
    fixture.detectChanges();
    expect(element.querySelector('app-message-text')).not.toBeNull();
    expect(element.querySelector('app-message-link-previews a')).toBeNull();
    fixture.componentRef.setInput('preview', false);
    fixture.componentRef.setInput('selecting', true);
    fixture.detectChanges();
    expect(element.querySelector('.chat-row')?.hasAttribute('inert')).toBe(true);
    expect(element.querySelector('app-message-link-previews a')).toBeNull();
  });

  it.each([
    'Look at https://example.com/',
    'https://example.com/ extra text',
    'https://example.com/ https://example.com/',
    'https://example.com/\nhttps://other.example/',
    '[Example](https://example.com/)',
    'https://different.example/',
    'https://example.com/。',
    'https://[invalid',
  ])('keeps ordinary text and inline previews for %s', async (message) => {
    const fixture = await render();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      message,
      metadata: { linkPreviews: [{ url: 'https://example.com/', status: LinkPreviewStatus.ready, title: 'Example' }] },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.link-card-content')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-text')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-link-previews')).not.toBeNull();
  });

  it('preserves the URL across all link preview states', async () => {
    const fixture = await render();
    const message = { ...testMessage, message: 'https://example.com/' };
    for (const status of [
      undefined,
      LinkPreviewStatus.pending,
      LinkPreviewStatus.ready,
      LinkPreviewStatus.unavailable,
      LinkPreviewStatus.disabled,
    ]) {
      fixture.componentRef.setInput('message', {
        ...message,
        metadata: status
          ? {
              linkPreviews: [
                {
                  url: message.message,
                  status,
                  title: 'Example',
                  expiresAt: new Date(Date.now() + 30000).toISOString(),
                },
              ],
            }
          : undefined,
      });
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('app-message-text').textContent).toContain(message.message);
      expect(!!fixture.nativeElement.querySelector('app-message-link-previews .card')).toBe(
        status === LinkPreviewStatus.ready || status === LinkPreviewStatus.pending,
      );
    }
  });

  it('keeps media captions inline, and preserves quotes and read-only record links', async () => {
    const fixture = await render();
    const message = {
      ...testMessage,
      message: 'https://example.com/',
      replyToMessage: { ...testMessage, message: 'Quoted message' },
      metadata: { linkPreviews: [{ url: 'https://example.com/', status: LinkPreviewStatus.ready, title: 'Example' }] },
    };
    fixture.componentRef.setInput('message', {
      ...message,
      attachments: [
        { kind: 'image/jpeg', url: '/photo.jpg', width: 1200, height: 800, fileName: 'photo.jpg', size: 2048 },
      ],
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.link-card-content')).toBeNull();
    fixture.componentRef.setInput('preview', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.media-content').hasAttribute('inert')).toBe(true);
    fixture.componentRef.setInput('preview', false);
    fixture.componentRef.setInput('message', message);
    fixture.componentRef.setInput('interactive', false);
    fixture.componentRef.setInput('record', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.reply-preview').textContent).toContain('Quoted message');
    expect(fixture.nativeElement.querySelector('app-message-link-previews a')).not.toBeNull();
    fixture.componentRef.setInput('preview', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message-link-previews').textContent).toContain('Example');
    expect(fixture.nativeElement.querySelector('app-message-link-previews a')).toBeNull();
    fixture.componentRef.setInput('message', { ...message, message: undefined, isDeleted: true });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.link-card-content')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('消息已删除');
  });

  it('renders a source and a display-only original reply, and suppresses attribution on record cards', async () => {
    const fixture = await render();
    const forwardedFrom = {
      sender: { ...testMessage.sender, name: 'Original' },
      originalChatId: encodeId('999'),
      originalMessageId: encodeId('1000'),
      originalReplyTo: { ...testMessage, mentions: [] },
    };
    fixture.componentRef.setInput('message', { ...testMessage, forwardedFrom });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.forward-origin').textContent).toContain('Original');
    const originalReply = fixture.nativeElement.querySelector('.original-reply') as HTMLDivElement;
    expect(originalReply.tagName).toBe('DIV');
    expect(originalReply.querySelector('button')).toBeNull();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      forwardedFrom: { ...forwardedFrom, originalReplyTo: { ...forwardedFrom.originalReplyTo, isDeleted: true } },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.original-reply')).toBe(originalReply);
    expect(originalReply.querySelector('.reply-text')?.textContent).toBe('消息已删除');
    fixture.componentRef.setInput('message', {
      ...testMessage,
      messageType: MessageType.forwarded,
      forwardedFrom,
      forwardedPreview: { total: 2, containsForwardedMessages: false, messages: [] },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.forward-origin')).toBeNull();
    expect(fixture.nativeElement.querySelector('.original-reply')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-forwarded-card').textContent).toContain('聊天记录');
    fixture.componentRef.setInput('message', {
      ...testMessage,
      message: undefined,
      messageType: MessageType.forwarded,
      isDeleted: true,
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-forwarded-card')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('消息已删除');
  });

  it('scopes sender and mention profiles only to the current group', async () => {
    const fixture = await render();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const id = '9007199254740997';
    fixture.componentRef.setInput('groupId', encodeId(id));
    fixture.componentRef.setInput('message', {
      ...testMessage,
      sender: { ...testMessage.sender, uid: 3 },
      message: '@[uid:2]',
      mentions: [{ uid: 2, username: 'friend', gender: 0 }],
    });
    fixture.detectChanges();
    fixture.nativeElement.querySelector('.avatar').click();
    expect(navigate).toHaveBeenLastCalledWith(['/profile', 3, 'group', id]);
    fixture.nativeElement.querySelector('app-message-text button').click();
    expect(navigate).toHaveBeenLastCalledWith(['/profile', 2, 'group', id]);
    fixture.componentRef.setInput('groupId', undefined);
    fixture.detectChanges();
    fixture.nativeElement.querySelector('app-message-text button').click();
    expect(navigate).toHaveBeenLastCalledWith(['/profile', 2]);
  });

  it('selects a row instead of opening its mention or replying while in selection mode', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      message: '@[uid:2]',
      mentions: [{ uid: 2, username: 'friend', gender: 0 }],
    });
    fixture.componentRef.setInput('selecting', true);
    fixture.detectChanges();
    const mark = fixture.nativeElement.querySelector('app-message-selection-mark') as HTMLElement;
    expect(mark.querySelector('svg')).toBeNull();
    fixture.componentRef.setInput('selected', true);
    fixture.detectChanges();
    expect(mark.classList.contains('selected')).toBe(true);
    expect(mark.querySelector('svg')).not.toBeNull();
    const toggle = vi.fn();
    const reply = vi.fn();
    fixture.componentInstance.toggleSelected.subscribe(toggle);
    fixture.componentInstance.reply.subscribe(reply);
    fixture.nativeElement.querySelector('.bubble').click();
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('.reply-button')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-text button')).toBeNull();
    fixture.componentRef.setInput('selectable', false);
    fixture.detectChanges();
    fixture.nativeElement.querySelector('.bubble').click();
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it('folds only timeline text taller than 30 rendered lines and remeasures after reflow', async () => {
    const fixture = await render();
    const text = fixture.nativeElement.querySelector('app-message-text') as HTMLElement;
    text.style.lineHeight = '20px';
    let height = 600;
    vi.spyOn(text, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 250, height));
    let resize!: () => void;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const toggle = () => fixture.nativeElement.querySelector('.text-toggle') as HTMLButtonElement | null;
    fixture.componentRef.setInput('textExpanded', false);
    fixture.detectChanges();
    expect(toggle()).toBeNull();
    height = 620;
    resize();
    fixture.detectChanges();
    expect(text.parentElement!.style.maxHeight).toBe('30lh');
    expect(text.textContent).toContain(testMessage.message);
    const expand = vi.fn();
    fixture.componentInstance.toggleText.subscribe(expand);
    toggle()!.click();
    expect(expand).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('textExpanded', true);
    fixture.detectChanges();
    expect(text.parentElement!.style.maxHeight).toBe('');
    expect(toggle()?.textContent).toContain('收起');
    height = 420;
    resize();
    fixture.detectChanges();
    expect(toggle()).toBeNull();
  });

  it('keeps formatted blank lines inline and reserves block layout for lists and code blocks', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', { ...testMessage, message: '# 标题\n\nline two **bold**' });
    fixture.detectChanges();
    const text = fixture.nativeElement.querySelector('.message-text app-message-text') as HTMLElement;
    expect(text.classList.contains('blocks')).toBe(false);
    // Headings are out of the subset: '# 标题' renders as literal paragraph text.
    expect(text.querySelector('p')?.textContent).toContain('# 标题');
    expect(text.querySelector('h1')).toBeNull();
    expect(text.querySelector('strong')?.textContent).toBe('bold');
    expect(text.querySelectorAll('br')).toHaveLength(2);

    fixture.componentRef.setInput('message', { ...testMessage, message: '- first\n\n- second' });
    fixture.detectChanges();
    expect(text.classList.contains('blocks')).toBe(true);
    expect(text.querySelectorAll('li')).toHaveLength(2);
    expect(text.querySelector('.chat-line-gap')?.querySelectorAll('br')).toHaveLength(1);

    fixture.componentRef.setInput('message', { ...testMessage, message: 'plain legacy text' });
    fixture.detectChanges();
    const plainText = fixture.nativeElement.querySelector('.message-text app-message-text') as HTMLElement;
    expect(plainText.classList.contains('blocks')).toBe(false);
    expect(plainText.querySelector('p')).toBeNull();
  });

  it('replies after a left swipe starting on a mention and suppresses the following tap', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      message: '@[uid:2]',
      mentions: [{ uid: 2, username: '朋友', gender: 0 }],
    });
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('.chat-row') as HTMLElement;
    row.setPointerCapture = vi.fn();
    const mention = row.querySelector('app-message-text button') as HTMLElement;
    const replied = vi.fn();
    fixture.componentInstance.reply.subscribe(replied);
    pointer(mention, 'pointerdown', { clientX: 150 });
    pointer(mention, 'pointermove', { clientX: 80 });
    fixture.detectChanges();
    expect(row.style.transform).toBe('translateX(-70px)');
    const indicator = fixture.nativeElement.querySelector('app-message-swipe-reply') as HTMLElement;
    expect(indicator.classList.contains('burst')).toBe(true);
    expect(indicator.style.translate).toBe('70px -50%');
    indicator.dispatchEvent(new Event('animationend'));
    fixture.detectChanges();
    expect(indicator.classList.contains('burst')).toBe(false);
    pointer(row, 'pointerup', { clientX: 80 });
    expect(replied).toHaveBeenCalledOnce();
    const clicked = vi.fn();
    mention.addEventListener('click', clicked);
    mention.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(clicked).not.toHaveBeenCalled();
  });

  it('keeps vertical scrolling from activating swipe reply', async () => {
    const fixture = await render();
    const bubble = fixture.nativeElement.querySelector('.bubble') as HTMLElement;
    const replied = vi.fn();
    fixture.componentInstance.reply.subscribe(replied);
    pointer(bubble, 'pointerdown', { clientX: 150 });
    pointer(bubble, 'pointermove', { clientX: 148, clientY: 80 });
    pointer(bubble, 'pointermove', { clientX: 70, clientY: 80 });
    pointer(bubble, 'pointerup');
    fixture.detectChanges();
    expect(replied).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('.chat-row').style.transform).toBe('');
  });

  it('shows identity only on the first message and the avatar and tail only on the last', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('last', false);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('.sender')?.textContent).toContain('小茶');
    expect(element.querySelector('.sender-group')?.textContent).toContain('Lv.3');
    expect(element.querySelector('.gender')?.classList.contains('female')).toBe(true);
    expect(element.querySelector('ion-avatar')).toBeNull();
    expect(element.querySelector('.chat-row.last')).toBeNull();
    expect(element.querySelector('time')?.textContent?.trim()).toBe('09:07');

    fixture.componentRef.setInput('first', false);
    fixture.componentRef.setInput('last', true);
    fixture.componentRef.setInput('own', true);
    fixture.detectChanges();
    expect(element.querySelector('.sender')).toBeNull();
    expect(element.querySelector('.chat-row.sent.last')).not.toBeNull();
    expect(element.querySelector('ion-avatar img')?.getAttribute('src')).toBe('https://example.com/avatar.jpg');
  });

  it('keeps the sender identifiable while the avatar loads or fails', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('last', true);
    fixture.detectChanges();
    const avatar = fixture.nativeElement.querySelector('.avatar ion-avatar') as HTMLElement;
    expect(avatar.textContent?.trim()).toBe('小茶');
    expect(avatar.classList.contains('placeholder')).toBe(true);
    const image = avatar.querySelector('img')!;
    image.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(true);
    expect(image.classList.contains('loaded')).toBe(false);
    image.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(false);
    expect(image.classList.contains('loaded')).toBe(true);
    fixture.componentRef.setInput('stickyAvatar', true);
    fixture.detectChanges();
    expect(getComputedStyle(image).visibility).toBe('hidden');
    fixture.componentRef.setInput('stickyAvatar', false);
    fixture.detectChanges();
    expect(getComputedStyle(image).visibility).toBe('visible');
  });

  it('renders a quote, emits reply selection, and replaces a deleted quote with a disabled preview', async () => {
    const fixture = await render();
    const quote: MessagePreview = {
      ...testMessage,
      mentions: [],
      message: '原来的消息',
      sender: { uid: 3, name: '小花', gender: 0 },
    };
    fixture.componentRef.setInput('message', { ...testMessage, replyToMessage: quote });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('.reply-name')?.textContent).toBe('小花');
    expect(element.querySelector('.reply-text')?.textContent).toBe('原来的消息');
    const jumped = vi.fn();
    fixture.componentInstance.jump.subscribe(jumped);
    const preview = element.querySelector<HTMLButtonElement>('.reply-preview')!;
    preview.click();
    expect(jumped).toHaveBeenCalledWith(quote.id);
    const selected = vi.fn();
    fixture.componentInstance.reply.subscribe(selected);
    element.querySelector<HTMLButtonElement>('.reply-button')?.click();
    expect(selected).toHaveBeenCalledWith(expect.objectContaining({ id: testMessage.id }));

    fixture.componentRef.setInput('message', { ...testMessage, replyToMessage: { ...quote, isDeleted: true } });
    fixture.detectChanges();
    expect(element.querySelector('.reply-preview')).toBe(preview);
    expect(preview.querySelector('.reply-name')?.textContent).toBe('小花');
    expect(preview.querySelector('.reply-text')?.textContent).toBe('消息已删除');
    expect(preview.disabled).toBe(true);
    preview.click();
    expect(jumped).toHaveBeenCalledTimes(1);

    fixture.componentRef.setInput('message', { ...testMessage, replyToMessage: quote, isDeleted: true });
    fixture.detectChanges();
    expect(element.querySelector('.reply-preview')).toBeNull();
  });

  it('shows every message avatar immediately when the preference changes', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('last', false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.avatar')).toBeNull();
    fixture.componentRef.setInput('showAllAvatars', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.avatar img')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.chat-row.last')).not.toBeNull();
    fixture.componentRef.setInput('showAllAvatars', false);
  });

  it('hides the avatar and sender name and collapses the avatar column when details are hidden', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('showDetails', false);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('.avatar-slot')).toBeNull();
    expect(element.querySelector('.sender')).toBeNull();
    expect(element.querySelector('.chat-row.no-details')).not.toBeNull();
    fixture.componentRef.setInput('showDetails', true);
    fixture.detectChanges();
    expect(element.querySelector('.avatar-slot')).not.toBeNull();
    expect(element.querySelector('.sender')).not.toBeNull();
    expect(element.querySelector('.chat-row.no-details')).toBeNull();
  });

  it.runIf(document.documentElement.clientWidth > 0)(
    'sizes mobile portraits by bubble width and desktop portraits by viewport height',
    async () => {
      const fixture = await render();
      const host: HTMLElement = fixture.nativeElement;
      host.classList.add('plt-ios');
      host.style.width = '394px';
      host.style.setProperty('--app-reply-button-display', 'none');
      fixture.componentRef.setInput('first', false);
      const measure = (width: number, height: number, message = '') => {
        const attachments = [
          { kind: 'image/png', url: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', width, height },
        ];
        fixture.componentRef.setInput('message', { ...testMessage, attachments, message });
        fixture.detectChanges();
        const frame = host.querySelector<HTMLElement>('.media-frame')!;
        if (!message) {
          const photo = frame.querySelector('img')!;
          expect(photo.offsetWidth).toBe(frame.offsetWidth);
          expect(photo.offsetHeight).toBe(frame.offsetHeight);
        }
        return [frame.offsetWidth, frame.offsetHeight];
      };
      expect(measure(40, 40, 'Hi')).toEqual([120, 120]);
      for (const length of [25, 40, 41]) {
        expect(measure(40, 40, 'W'.repeat(length))).toEqual([300, 120]);
      }
      expect(measure(1080, 2400)).toEqual([120, 267]);
      expect(measure(1080, 1920)).toEqual([169, 300]);
      expect(measure(1080, 2400, 'W'.repeat(40))).toEqual([300, 400]);
      expect(measure(6000, 1000)).toEqual([300, 50]);

      host.classList.remove('plt-ios');
      host.style.width = '900px';
      const height = Math.min(720, window.innerHeight * 0.65);
      const portrait = measure(1080, 2400);
      expect(portrait[0]).toBe(Math.round(Math.max(120, height * 0.45)));
      expect(portrait[1]).toBe(Math.round(height));
      expect(measure(1080, 2400, 'W'.repeat(40))[1]).toBe(Math.round(height));
      expect(measure(1200, 800)).toEqual([420, 280]);
    },
  );

  it('renders attachments with captions and replaces the recalled body with a tombstone', async () => {
    const fixture = await render();
    const message = {
      ...testMessage,
      message: '图片说明 🙂',
      attachments: [
        {
          id: encodeId('9007199254741101'),
          kind: 'image/jpeg',
          url: 'https://example.com/photo.jpg',
          width: 1200,
          height: 800,
          size: 2048,
          fileName: '照片.jpg',
        },
      ],
    };
    fixture.componentRef.setInput('message', message);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('app-message-attachments img')).not.toBeNull();
    expect(element.querySelector('.message-text')?.textContent).toBe('图片说明 🙂');
    // A recalled message keeps only its tombstone row: the server and the stores clear the body.
    fixture.componentRef.setInput('message', {
      ...message,
      isDeleted: true,
      message: undefined,
      attachments: [],
    });
    fixture.detectChanges();
    expect(element.querySelector('app-message-attachments')).toBeNull();
    expect(element.querySelector('.chat-row')).not.toBeNull();
    expect(element.querySelector('.message-text')?.textContent).toBe('消息已删除');
    expect(element.textContent).toContain('消息已删除');
    expect(element.textContent).not.toContain('图片说明 🙂');
  });

  it('keeps the topic entry on a recalled root and hides it inside topics or without a thread', async () => {
    const fixture = await render();
    const open = vi.fn();
    fixture.componentInstance.openThread.subscribe(open);
    fixture.componentRef.setInput('canOpenThread', true);
    fixture.componentRef.setInput('message', {
      ...testMessage,
      threadInfo: { replyCount: 12 },
      reactions: [{ emoji: '👍', count: 3 }],
    });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const entry = element.querySelector<HTMLButtonElement>('.thread-entry')!;
    expect(entry.textContent).toContain('12 条回复');
    expect(entry.textContent).toContain('12');
    expect(entry.querySelectorAll('ion-avatar')).toHaveLength(0);
    expect(element.querySelector('.bubble-surface')?.lastElementChild?.tagName).toBe('APP-MESSAGE-THREAD');
    entry.click();
    expect(open).toHaveBeenCalledWith(testMessage.id);
    fixture.componentRef.setInput('canOpenThread', false);
    fixture.detectChanges();
    expect(element.querySelector('.thread-entry')).toBeNull();
    fixture.componentRef.setInput('canOpenThread', true);
    fixture.componentRef.setInput('message', { ...testMessage, threadInfo: { replyCount: 12 }, isDeleted: true });
    fixture.detectChanges();
    expect(element.querySelector('.thread-entry')).not.toBeNull();

    fixture.componentRef.setInput('message', testMessage);
    fixture.detectChanges();
    expect(element.querySelector('.thread-entry')).toBeNull();
    expect(element.textContent).not.toContain('发起话题');
  });

  it('renders the forwarded topic as static text alongside the current chat topic, when present', async () => {
    const fixture = await render();
    const open = vi.fn();
    fixture.componentInstance.openThread.subscribe(open);
    fixture.componentRef.setInput('canOpenThread', true);
    fixture.componentRef.setInput('message', {
      ...testMessage,
      forwardedThreadReplyCount: 12,
      threadInfo: { replyCount: 2 },
    });
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    const forwarded = element.querySelector<HTMLElement>('.message-metadata > span.forwarded-topic')!;
    expect(forwarded.textContent?.trim()).toBe('12 条回复');
    forwarded.click();
    expect(open).not.toHaveBeenCalled();

    const live = element.querySelector<HTMLButtonElement>('button.thread-entry')!;
    expect(live.textContent?.trim()).toBe('2 条回复');
    live.click();
    expect(open).toHaveBeenCalledWith(testMessage.id);
  });

  it.each([
    ['image/jpeg', MessageType.text, '', true],
    ['video/mp4', MessageType.text, '   ', true],
    ['image/jpeg', MessageType.text, '图片说明', false],
    ['image/jpeg', MessageType.file, '', false],
    ['audio/ogg', MessageType.audio, '', true],
    ['application/pdf', MessageType.file, '', false],
  ] as const)(
    'keeps reactions below the bubble and time with the content for %s / %s / %j',
    async (kind, type, caption, overlay) => {
      const fixture = await render();
      fixture.componentRef.setInput('message', {
        ...testMessage,
        messageType: type,
        message: caption,
        attachments: [
          {
            id: encodeId('9007199254741101'),
            kind,
            url: 'https://example.com/media',
            width: 1200,
            height: 800,
            size: 2048,
            fileName: '附件',
          },
        ],
        reactions: [{ emoji: '👍', count: 3 }],
      });
      fixture.detectChanges();
      const element: HTMLElement = fixture.nativeElement;
      expect(!!element.querySelector('app-message-attachments.photo-only')).toBe(overlay && kind === 'image/jpeg');
      expect(!!element.querySelector('.media-time time')).toBe(overlay);
      expect(!!element.querySelector('.bubble .message-body time')).toBe(!overlay);
      expect(element.querySelector('.bubble app-message-reactions')).toBeNull();
      expect(element.querySelector('.chat-row > app-message-reactions')).not.toBeNull();
      expect(element.querySelectorAll('time')).toHaveLength(1);
      fixture.componentRef.setInput('own', true);
      fixture.componentRef.setInput('delivery', MessageDelivery.Sending);
      fixture.detectChanges();
      expect(element.querySelectorAll('app-message-status ion-icon')).toHaveLength(1);
      expect(fixture.debugElement.query(By.css('app-message-status ion-icon')).componentInstance.icon).toBe(
        timeOutline,
      );
    },
  );

  it('keeps sticker reactions outside the transparent media and its timestamp on the sticker', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      messageType: MessageType.sticker,
      message: '',
      sticker: {
        id: encodeId('9007199254741105'),
        emoji: '🙂',
        isFavorited: false,
        createdAt: testMessage.createdAt,
        media: {
          id: encodeId('9007199254741107'),
          contentType: 'image/webp',
          url: 'https://example.com/sticker.webp',
          size: 123,
        },
      },
      reactions: [{ emoji: '❤️', count: 1, reactedByMe: true }],
    });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('.bubble')).toBeNull();
    expect(element.querySelector('.sticker-content .media-time')).not.toBeNull();
    expect(element.querySelector('.sticker-content app-message-reactions')).toBeNull();
    const reaction = element.querySelector<HTMLButtonElement>('app-message-reactions .reaction')!;
    const react = vi.fn();
    fixture.componentInstance.react.subscribe(react);
    reaction.click();
    expect(react).toHaveBeenCalledWith('❤️');
    fixture.componentRef.setInput('own', true);
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.css('.media-time app-message-status ion-icon')).componentInstance.icon).toBe(
      checkmarkOutline,
    );
    fixture.componentRef.setInput('read', true);
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.css('.media-time app-message-status ion-icon')).componentInstance.icon).toBe(
      checkmarkDoneOutline,
    );
    fixture.componentRef.setInput('preview', true);
    fixture.detectChanges();
    expect(element.querySelector('.bubble')).toBeNull();
    expect(element.querySelector('.sender')).toBeNull();
    expect(element.querySelector('.avatar')).not.toBeNull();
    expect(element.querySelector('.sticker-content .media-time')).not.toBeNull();
  });

  it('opens the message menu with the measured bubble and click position', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('first', false);
    fixture.componentRef.setInput('own', true);
    fixture.detectChanges();
    const bubble = fixture.nativeElement.querySelector('.bubble') as HTMLElement;
    const rect = new DOMRect(20, 30, 180, 80);
    vi.spyOn(bubble, 'getBoundingClientRect').mockReturnValue(rect);
    const menu = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    const context = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 110, clientY: 150 });
    bubble.dispatchEvent(context);
    expect(context.defaultPrevented).toBe(true);
    expect(menu).toHaveBeenLastCalledWith({
      messageId: fixture.componentInstance.message().id,
      clientGeneratedId: undefined,
      element: bubble,
      rect,
      point: { x: 110, y: 150 },
      own: true,
    });
    expect(menu).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('message', { ...testMessage, messageType: MessageType.system });
    fixture.detectChanges();
    fixture.nativeElement.dispatchEvent(context);
    expect(menu).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, testMessage.id])('opens a queued message menu with its real IDs: server ID %s', async (id) => {
    const fixture = await render();
    fixture.componentRef.setInput('message', { ...testMessage, id, message: '待发送' });
    fixture.componentRef.setInput('outgoingId', 'queued-message');
    fixture.componentRef.setInput('interactive', false);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const bubble = element.querySelector<HTMLElement>('.bubble')!;
    const menu = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    const context = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    bubble.dispatchEvent(context);
    expect(context.defaultPrevented).toBe(true);
    expect(menu).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        messageId: id,
        clientGeneratedId: 'queued-message',
        element: bubble,
      }),
    );
    expect(element.hasAttribute('data-message-id')).toBe(id != null);
  });

  it('opens a queued touch menu while profile, quote, reaction and swipe actions stay blocked', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      id: undefined,
      replyToMessage: { ...testMessage, mentions: [] },
      reactions: [{ emoji: '👍', count: 1 }],
      threadInfo: { replyCount: 1 },
    });
    fixture.componentRef.setInput('outgoingId', 'queued-message');
    fixture.componentRef.setInput('interactive', false);
    fixture.componentRef.setInput('canOpenThread', true);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const bubble = element.querySelector<HTMLElement>('.bubble')!;
    const menu = vi.fn();
    const serverAction = vi.fn();
    const profile = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture.componentInstance.menu.subscribe(menu);
    fixture.componentInstance.reply.subscribe(serverAction);
    fixture.componentInstance.jump.subscribe(serverAction);
    fixture.componentInstance.react.subscribe(serverAction);
    fixture.componentInstance.openThread.subscribe(serverAction);
    element.querySelector<HTMLButtonElement>('.reply-preview')!.click();
    element.querySelector<HTMLElement>('.avatar')!.click();
    expect(element.querySelector('.reply-button, button.reaction, .swipe-reply, .thread-entry')).toBeNull();
    vi.useFakeTimers();
    pointer(bubble, 'pointerdown', { clientX: 150 });
    vi.advanceTimersByTime(350);
    expect(menu).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ clientGeneratedId: 'queued-message', messageId: undefined, point: { x: 150, y: 50 } }),
    );
    bubble.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(menu).toHaveBeenCalledOnce();
    pointer(bubble, 'pointermove', { clientX: 70 });
    pointer(bubble, 'pointerup');
    expect(serverAction).not.toHaveBeenCalled();
    expect(profile).not.toHaveBeenCalled();
    expect(element.querySelector<HTMLElement>('.chat-row')!.style.transform).toBe('');
  });

  it.each(['pointermove', 'pointercancel'])('cancels a queued touch menu after %s', async (type) => {
    const fixture = await render();
    fixture.componentRef.setInput('message', { ...testMessage, id: undefined });
    fixture.componentRef.setInput('outgoingId', 'queued-message');
    fixture.componentRef.setInput('interactive', false);
    fixture.detectChanges();
    const bubble = fixture.nativeElement.querySelector('.bubble') as HTMLElement;
    const menu = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    vi.useFakeTimers();
    pointer(bubble, 'pointerdown');
    vi.advanceTimersByTime(200);
    pointer(bubble, type, { clientY: 80 });
    vi.advanceTimersByTime(400);
    expect(menu).not.toHaveBeenCalled();
  });

  it('keeps queued previews from opening another menu', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', { ...testMessage, id: undefined });
    fixture.componentRef.setInput('outgoingId', 'queued-message');
    fixture.componentRef.setInput('preview', true);
    fixture.detectChanges();
    const bubble = fixture.nativeElement.querySelector('.bubble') as HTMLElement;
    const menu = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    bubble.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    vi.useFakeTimers();
    pointer(bubble, 'pointerdown');
    vi.advanceTimersByTime(400);
    expect(menu).not.toHaveBeenCalled();
  });

  it('preserves the message menu on the first text hold', async () => {
    const fixture = await render();
    const text = fixture.nativeElement.querySelector('.message-text app-message-text') as HTMLElement;
    const menu = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    vi.useFakeTimers();
    pointer(text, 'pointerdown');
    vi.advanceTimersByTime(400);
    const context = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    text.dispatchEvent(context);
    expect(context.defaultPrevented).toBe(true);
    expect(menu).toHaveBeenCalledOnce();
  });

  it('opens once after a touch hold and suppresses its synthesized quote click without changing taps', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', { ...testMessage, replyToMessage: { ...testMessage, mentions: [] } });
    fixture.detectChanges();
    const quote = fixture.nativeElement.querySelector('.reply-preview') as HTMLElement;
    const menu = vi.fn();
    const jump = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    fixture.componentInstance.jump.subscribe(jump);
    vi.useFakeTimers();
    pointer(quote, 'pointerdown');
    vi.advanceTimersByTime(349);
    expect(menu).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(menu).toHaveBeenCalledOnce();
    quote.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(menu).toHaveBeenCalledOnce();
    pointer(quote, 'pointerup');
    quote.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    expect(jump).not.toHaveBeenCalled();
    pointer(quote, 'pointerdown');
    pointer(quote, 'pointerup');
    quote.click();
    expect(jump).toHaveBeenCalledWith(testMessage.id);
  });

  it.each([
    ['pointermove', { clientX: 61 }],
    ['pointermove', { clientY: 61 }],
    ['pointerup', {}],
    ['pointercancel', {}],
    ['pointerdown', { pointerId: 2, isPrimary: false }],
  ] as const)('cancels a pending hold after %s %j', async (type, options) => {
    const fixture = await render();
    const bubble = fixture.nativeElement.querySelector('.bubble') as HTMLElement;
    const menu = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    vi.useFakeTimers();
    pointer(bubble, 'pointerdown');
    vi.advanceTimersByTime(200);
    pointer(bubble, type, options);
    vi.advanceTimersByTime(400);
    expect(menu).not.toHaveBeenCalled();
  });

  it('clears a pending hold when destroyed and ignores mouse holds', async () => {
    const fixture = await render();
    const bubble = fixture.nativeElement.querySelector('.bubble') as HTMLElement;
    const menu = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    vi.useFakeTimers();
    pointer(bubble, 'pointerdown', { pointerType: 'mouse' });
    vi.advanceTimersByTime(400);
    expect(menu).not.toHaveBeenCalled();
    pointer(bubble, 'pointerdown');
    fixture.destroy();
    vi.advanceTimersByTime(400);
    expect(menu).not.toHaveBeenCalled();
  });

  it('shows reaction counts and own state, emits a toggle, and hides reactions on deleted messages', async () => {
    const fixture = await render();
    const message = { ...testMessage, reactions: [{ emoji: '👍', count: 3, reactedByMe: true }] };
    fixture.componentRef.setInput('message', message);
    fixture.detectChanges();
    const reaction = fixture.nativeElement.querySelector('.reaction') as HTMLButtonElement;
    expect(reaction.textContent).toMatch(/👍\s*3/);
    expect(reaction.classList.contains('reacted')).toBe(true);
    const react = vi.fn();
    fixture.componentInstance.react.subscribe(react);
    reaction.click();
    expect(react).toHaveBeenCalledWith('👍');
    fixture.componentRef.setInput('message', { ...message, isDeleted: true });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.reactions')).toBeNull();
  });

  it('shows up to five reaction avatars with overflow and a name when the avatar URL is absent', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      reactions: [
        {
          emoji: '👍',
          count: 7,
          reactors: Array.from({ length: 6 }, (_, i) => ({
            uid: i + 10,
            name: '小茶',
            avatarUrl: i ? `https://example.com/${i}.jpg` : undefined,
          })),
        },
      ],
    });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelectorAll('.reactor')).toHaveLength(5);
    expect(element.querySelectorAll('.reactor img')).toHaveLength(4);
    expect(element.querySelector('.reactor')?.textContent?.trim()).toBe('小');
    expect(element.querySelector('.overflow')?.textContent).toBe('+2');
    expect(element.querySelector('.count')).toBeNull();
    const react = vi.fn();
    fixture.componentInstance.react.subscribe(react);
    element.querySelector<HTMLImageElement>('.reactor img')!.click();
    expect(react).toHaveBeenCalledExactlyOnceWith('👍');
  });

  it('uses the reactor UID as a placeholder until the reaction avatar loads', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      reactions: [{ emoji: '❤️', count: 1, reactors: [{ uid: 42, avatarUrl: '/reactor.png' }] }],
    });
    fixture.detectChanges();
    const avatar = fixture.nativeElement.querySelector('.reactor ion-avatar') as HTMLElement;
    expect(avatar.textContent?.trim()).toBe('4');
    expect(avatar.classList.contains('placeholder')).toBe(true);
    avatar.querySelector('img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(true);
    avatar.querySelector('img')!.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(false);
  });

  it.each([false, true])(
    'updates reaction avatars when the summary changes, including previews: %s',
    async (preview) => {
      const fixture = await render();
      fixture.componentRef.setInput('preview', preview);
      const setReactor = (uid: number) => {
        fixture.componentRef.setInput('message', {
          ...testMessage,
          reactions: [{ emoji: '❤️', count: 1, reactors: [{ uid, avatarUrl: `https://example.com/${uid}.jpg` }] }],
        });
        fixture.detectChanges();
      };
      setReactor(10);
      setReactor(20);
      const element: HTMLElement = fixture.nativeElement;
      expect(element.querySelectorAll('.reactor')).toHaveLength(1);
      expect(element.querySelector<HTMLImageElement>('.reactor img')?.src).toBe('https://example.com/20.jpg');
      expect(element.querySelector('.count, .overflow')).toBeNull();
      expect(element.querySelector('button.reaction') !== null).toBe(!preview);
    },
  );

  it('allows native text selection in previews while keeping quotes and actions inactive', async () => {
    const fixture = await render();
    fixture.componentRef.setInput('preview', true);
    fixture.componentRef.setInput('canOpenThread', true);
    fixture.componentRef.setInput('message', {
      ...testMessage,
      replyToMessage: { ...testMessage, mentions: [] },
      reactions: [{ emoji: '❤️', count: 2, reactedByMe: true }],
    });
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const bubble = element.querySelector('.bubble') as HTMLElement;
    expect(bubble.hasAttribute('inert')).toBe(false);
    expect(element.querySelector('.reply-preview')?.tagName).toBe('DIV');
    expect(element.querySelector('ion-avatar')).not.toBeNull();
    expect(element.querySelector('.reply-button, ion-button')).toBeNull();
    expect(element.querySelector('.reaction')?.textContent).toMatch(/❤️\s*2/);
    expect(element.querySelector('button.reaction')).toBeNull();
    const menu = vi.fn();
    const jump = vi.fn();
    fixture.componentInstance.menu.subscribe(menu);
    fixture.componentInstance.jump.subscribe(jump);
    element.querySelector<HTMLButtonElement>('.reply-preview')?.click();
    vi.useFakeTimers();
    const text = element.querySelector('.message-text app-message-text') as HTMLElement;
    pointer(text, 'pointerdown');
    vi.advanceTimersByTime(400);
    const context = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    text.dispatchEvent(context);
    expect(context.defaultPrevented).toBe(false);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    text.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(menu).not.toHaveBeenCalled();
    expect(jump).not.toHaveBeenCalled();
  });

  it('defaults confirmed own messages to Sent and follows delivery changes after the timestamp', async () => {
    const fixture = await render();
    const element: HTMLElement = fixture.nativeElement;
    const icon = () =>
      fixture.debugElement.query(By.css('.timestamp app-message-status ion-icon'))?.componentInstance.icon;
    expect(icon()).toBeUndefined();
    fixture.componentRef.setInput('own', true);
    fixture.detectChanges();
    expect(icon()).toBe(checkmarkOutline);
    expect(element.querySelector('time')?.textContent).toContain('09:07');
    fixture.componentRef.setInput('delivery', MessageDelivery.Sending);
    fixture.detectChanges();
    expect(icon()).toBe(timeOutline);
    const sendingIcon = element.querySelector('time app-message-status ion-icon');
    fixture.componentRef.setInput('delivery', MessageDelivery.Sent);
    fixture.detectChanges();
    expect(icon()).toBe(checkmarkOutline);
    expect(element.querySelector('time app-message-status ion-icon')).toBe(sendingIcon);
    fixture.componentRef.setInput('own', false);
    fixture.detectChanges();
    expect(icon()).toBeUndefined();
  });

  it.each([false, true])('keeps status in the text timestamp when reactions are present: %s', async (reactions) => {
    const fixture = await render();
    fixture.componentRef.setInput('own', true);
    fixture.componentRef.setInput('message', {
      ...testMessage,
      isEdited: true,
      reactions: reactions ? [{ emoji: '👍', count: 1 }] : [],
    });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelectorAll('time')).toHaveLength(1);
    expect(element.querySelector('time')?.textContent).toContain('已编辑');
    expect(element.querySelectorAll('time app-message-status ion-icon')).toHaveLength(1);
    expect(element.querySelector('.message-body time')).not.toBeNull();
    expect(element.querySelector('.bubble app-message-reactions')).toBeNull();
    expect(!!element.querySelector('.chat-row > app-message-reactions')).toBe(reactions);
  });

  it.each([
    [MessageType.text, undefined],
    [MessageType.text, 'image/jpeg'],
    [MessageType.text, 'video/mp4'],
    [MessageType.audio, 'audio/ogg'],
    [MessageType.file, 'application/pdf'],
    [MessageType.sticker, 'image/webp'],
  ])('offers message retry for failed %s / %s even while server interactions are disabled', async (type, kind) => {
    const fixture = await render();
    const message: MessageContent = {
      ...testMessage,
      id: undefined,
      messageType: type,
      message: kind ? '' : '待发送',
      attachments: kind ? [{ kind, url: 'blob:local-attachment', fileName: '附件', size: 5 }] : [],
    };
    fixture.componentRef.setInput('message', message);
    fixture.componentRef.setInput('own', true);
    fixture.componentRef.setInput('interactive', false);
    fixture.componentRef.setInput('delivery', MessageDelivery.Failed);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.hasAttribute('data-message-id')).toBe(false);
    expect(element.querySelectorAll('time')).toHaveLength(1);
    expect(element.querySelector('app-message-status ion-icon')).toBeNull();
    expect(fixture.debugElement.query(By.css('.retry-button ion-icon')).componentInstance.icon).toBe(
      alertCircleOutline,
    );
    const retry = vi.fn();
    fixture.componentInstance.retry.subscribe(retry);
    const button = element.querySelector<HTMLButtonElement>('.retry-button')!;
    expect(button.textContent?.trim()).toBe('');
    button.click();
    expect(retry).toHaveBeenCalledExactlyOnceWith(undefined);
    fixture.componentRef.setInput('delivery', MessageDelivery.Sending);
    fixture.detectChanges();
    expect(element.querySelector('.retry-button')).toBeNull();
    expect(element.querySelectorAll('app-message-status ion-icon')).toHaveLength(1);
    fixture.componentRef.setInput('delivery', MessageDelivery.Failed);
    fixture.detectChanges();
    expect(element.querySelector('.retry-button ion-icon')).not.toBeNull();
    expect(element.querySelector('app-message-status ion-icon')).toBeNull();
    fixture.componentRef.setInput('preview', true);
    fixture.detectChanges();
    expect(element.querySelector('.retry-button')).toBeNull();
  });

  it.each([
    [undefined, true],
    [undefined, false],
    [testMessage.id, false],
  ])('blocks server actions for message ID %s and interactive %s', async (id, interactive) => {
    const fixture = await render();
    fixture.componentRef.setInput('message', {
      ...testMessage,
      id,
      replyToMessage: { ...testMessage, mentions: [] },
      reactions: [{ emoji: '👍', count: 1 }],
      threadInfo: { replyCount: 1 },
    });
    fixture.componentRef.setInput('own', true);
    fixture.componentRef.setInput('interactive', interactive);
    fixture.componentRef.setInput('canOpenThread', true);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.hasAttribute('data-message-id')).toBe(id != null);
    expect(element.querySelector('.reply-button, button.reaction, .swipe-reply')).toBeNull();
    const emitted = vi.fn();
    fixture.componentInstance.menu.subscribe(emitted);
    fixture.componentInstance.reply.subscribe(emitted);
    fixture.componentInstance.jump.subscribe(emitted);
    fixture.componentInstance.react.subscribe(emitted);
    fixture.componentInstance.openThread.subscribe(emitted);
    element.querySelector<HTMLButtonElement>('.reply-preview')!.click();
    element.querySelector<HTMLButtonElement>('.thread-entry')?.click();
    element.querySelector<HTMLElement>('.avatar')?.click();
    const bubble = element.querySelector<HTMLElement>('.bubble')!;
    bubble.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    vi.useFakeTimers();
    pointer(bubble, 'pointerdown', { clientX: 150 });
    vi.advanceTimersByTime(400);
    pointer(bubble, 'pointermove', { clientX: 70 });
    pointer(bubble, 'pointerup');
    expect(emitted).not.toHaveBeenCalled();
    if (id == null) {
      expect(element.querySelector('app-message-status ion-icon, .thread-entry')).toBeNull();
    }
  });

  it('flags a hidden failed file but keeps whole-message retry for a pending create', async () => {
    const fixture = await render();
    const last = {
      file: new File(['file'], '4.txt'),
      url: 'blob:4',
      state: signal<ReturnType<AttachmentUpload['state']>>({
        status: UploadStatus.Failed,
        progress: 0,
        error: { code: UploadErrorCode.StorageRejected, stage: UploadStage.Signing, canRetry: true, autoRetry: false },
      }),
    };
    fixture.componentRef.setInput('message', {
      ...testMessage,
      id: undefined,
      message: undefined,
      messageType: MessageType.file,
      attachments: [1, 2, 3, 4].map((i) => ({ kind: 'text/plain', url: 'blob:' + i, fileName: i + '.txt', size: 4 })),
    });
    fixture.componentRef.setInput('pendingCreate', true);
    fixture.componentRef.setInput('uploads', [last]);
    fixture.componentRef.setInput('delivery', MessageDelivery.Failed);
    fixture.componentRef.setInput('own', true);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('.file-toggle ion-icon[color="danger"]')).not.toBeNull();
    element.querySelector<HTMLButtonElement>('.file-toggle')!.click();
    fixture.detectChanges();
    expect(element.querySelector('.file-toggle ion-icon[color="danger"], .upload-failure')).toBeNull();
    expect(element.querySelector('.retry-button')).not.toBeNull();
  });

  it('keeps upload failures on their files and forwards actions for only the selected attachment', async () => {
    const fixture = await render();
    const failed = (name: string, code: UploadErrorCode, canRetry: boolean) => ({
      file: new File(['file'], name),
      url: `blob:${name}`,
      state: signal<ReturnType<AttachmentUpload['state']>>({
        status: UploadStatus.Failed,
        progress: 0,
        error: { code, stage: UploadStage.Signing, canRetry, autoRetry: false, maxSizeMiB: 50 },
      }),
    });
    const first = failed('large.zip', UploadErrorCode.TooLarge, false);
    const second = failed('document.pdf', UploadErrorCode.StorageRejected, true);
    fixture.componentRef.setInput('message', {
      ...testMessage,
      messageType: MessageType.file,
      attachments: [first, second].map((upload) => ({
        kind: 'application/octet-stream',
        url: upload.url,
        fileName: upload.file.name,
        size: 4,
      })),
    });
    fixture.componentRef.setInput('uploads', [first, second]);
    fixture.componentRef.setInput('own', true);
    fixture.componentRef.setInput('delivery', MessageDelivery.Failed);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelectorAll('.file-frame .upload-failure')).toHaveLength(2);
    expect(element.querySelector('.retry-button, .send-error, .upload-action, app-upload-failures')).toBeNull();
    const retry = vi.fn();
    const remove = vi.fn();
    fixture.componentInstance.retryUpload.subscribe(retry);
    fixture.componentInstance.removeUpload.subscribe(remove);
    const failures = fixture.debugElement.queryAll(By.directive(UploadFailure));
    (failures[0].componentInstance as UploadFailure).remove.emit();
    (failures[1].componentInstance as UploadFailure).retry.emit();
    expect(remove).toHaveBeenCalledExactlyOnceWith(first);
    expect(retry).toHaveBeenCalledExactlyOnceWith(second);
    fixture.componentRef.setInput('pendingCreate', true);
    fixture.detectChanges();
    expect(element.querySelector('.upload-failure')).toBeNull();
    const retryMessage = vi.fn();
    fixture.componentInstance.retry.subscribe(retryMessage);
    element.querySelector<HTMLButtonElement>('.retry-button')!.click();
    expect(retryMessage).toHaveBeenCalledOnce();
    first.state.set({ status: UploadStatus.Ready, progress: 1 });
    second.state.set({ status: UploadStatus.Ready, progress: 1 });
    fixture.detectChanges();
    expect(element.querySelector('.upload-failure')).toBeNull();
    expect(element.querySelector('.retry-button')).not.toBeNull();
  });

  it.each(['', '图片说明'])('shows upload, send, confirmation and failure status with caption %j', async (caption) => {
    const fixture = await render();
    const upload = {
      file: new File(['image'], '图片.jpg', { type: 'image/jpeg' }),
      url: 'blob:pending-image',
      purpose: AttachmentUploadPurpose.media,
      state: signal<ReturnType<AttachmentUpload['state']>>({ status: UploadStatus.Processing, progress: 0 }),
      retry: vi.fn<AttachmentUpload['retry']>(),
    } satisfies Pick<AttachmentUpload, 'file' | 'url' | 'purpose' | 'state' | 'retry'>;
    fixture.componentRef.setInput('message', {
      ...testMessage,
      id: undefined,
      message: caption,
      attachments: [{ kind: upload.file.type, url: upload.url, fileName: upload.file.name, size: upload.file.size }],
    });
    fixture.componentRef.setInput('uploads', [upload]);
    fixture.componentRef.setInput('own', true);
    fixture.componentRef.setInput('interactive', false);
    fixture.componentRef.setInput('delivery', MessageDelivery.Sending);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('.media-frame .upload-overlay app-upload-progress')).not.toBeNull();
    expect(element.querySelector('img')?.getAttribute('src')).toBe(upload.url);
    const icon = () => fixture.debugElement.query(By.css('app-message-status ion-icon')).componentInstance.icon;
    expect(icon()).toBe(cloudUploadOutline);
    upload.state.set({ status: UploadStatus.Uploading, progress: 0.5 });
    await fixture.whenStable();
    expect(icon()).toBe(cloudUploadOutline);
    expect(element.querySelector('.upload-overlay app-upload-progress')).not.toBeNull();
    fixture.componentRef.setInput('delivery', MessageDelivery.Failed);
    fixture.detectChanges();
    expect(element.querySelector('app-message-status ion-icon')).toBeNull();
    expect(fixture.debugElement.query(By.css('.retry-button ion-icon')).componentInstance.icon).toBe(
      alertCircleOutline,
    );
    expect(element.querySelector('.upload-overlay app-upload-progress')).not.toBeNull();
    const retry = vi.fn();
    fixture.componentInstance.retry.subscribe(retry);
    element.querySelector<HTMLButtonElement>('.retry-button')!.click();
    expect(retry).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('delivery', MessageDelivery.Sending);
    fixture.detectChanges();
    expect(icon()).toBe(cloudUploadOutline);
    expect(element.querySelector('.retry-button')).toBeNull();
    upload.state.set({ status: UploadStatus.Ready, progress: 1, id: encodeId('9007199254741101') });
    await fixture.whenStable();
    expect(element.querySelector('.upload-overlay')).toBeNull();
    expect(fixture.componentInstance.delivery()).toBe(MessageDelivery.Sending);
    expect(icon()).toBe(timeOutline);
    fixture.componentRef.setInput('delivery', MessageDelivery.Sent);
    fixture.detectChanges();
    expect(icon()).toBe(checkmarkOutline);
  });
  it('waits for every upload and keeps confirmed and incoming messages from showing an upload status', async () => {
    const fixture = await render();
    const uploads = ['blob:first', 'blob:second'].map((url) => ({
      file: new File(['image'], '图片.jpg', { type: 'image/jpeg' }),
      url,
      purpose: AttachmentUploadPurpose.media,
      state: signal<ReturnType<AttachmentUpload['state']>>({ status: UploadStatus.Ready, progress: 1 }),
      retry: vi.fn<AttachmentUpload['retry']>(),
    }));
    uploads[1].state.set({ status: UploadStatus.Uploading, progress: 0.5 });
    fixture.componentRef.setInput('uploads', uploads);
    fixture.componentRef.setInput('own', true);
    fixture.componentRef.setInput('delivery', MessageDelivery.Sending);
    fixture.detectChanges();
    const icon = () => fixture.debugElement.query(By.css('app-message-status ion-icon'))?.componentInstance.icon;
    expect(icon()).toBe(cloudUploadOutline);
    uploads[1].state.set({ status: UploadStatus.Ready, progress: 1 });
    await fixture.whenStable();
    expect(icon()).toBe(timeOutline);
    uploads[0].state.set({ status: UploadStatus.Processing, progress: 0 });
    await fixture.whenStable();
    expect(icon()).toBe(cloudUploadOutline);
    fixture.componentRef.setInput('delivery', MessageDelivery.Sent);
    fixture.detectChanges();
    expect(icon()).toBe(checkmarkOutline);
    fixture.componentRef.setInput('delivery', undefined);
    fixture.detectChanges();
    expect(icon()).toBe(checkmarkOutline);
    fixture.componentRef.setInput('delivery', MessageDelivery.Sending);
    fixture.componentRef.setInput('own', false);
    fixture.detectChanges();
    expect(icon()).toBeUndefined();
  });
});
