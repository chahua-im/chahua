import { AttachmentState } from '../../../generated/models';
import { TestBed } from '@angular/core/testing';
import { LinkPreviewStatus, MessageType, type SavedMessageResponse } from '../../../generated/models';
import { encodeId } from '../../api/snowflake-id';
import { SavedMessageDetail } from './saved-message-detail';

const snapshot: SavedMessageResponse = {
  id: encodeId('500'),
  originalChatId: encodeId('100'),
  originalMessageId: encodeId('200'),
  originalCreatedAt: '2026-08-01T12:00:00Z',
  originalSenderUid: 1,
  savedAt: '2026-09-07T12:00:00Z',
  canLocateContext: false,
  chat: { id: encodeId('100'), name: '保存时的群名' },
  sender: { uid: 1, name: '保存时的作者', gender: 0 },
  message: '收藏快照内容',
  messageType: MessageType.text,
  attachments: [],
  mentions: [],
};

describe('SavedMessageDetail', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  async function render(message: SavedMessageResponse) {
    await TestBed.configureTestingModule({ imports: [SavedMessageDetail] }).compileComponents();
    const fixture = TestBed.createComponent(SavedMessageDetail);
    fixture.componentRef.setInput('item', message);
    fixture.detectChanges();
    return fixture;
  }
  it('renders saved attachment tombstones without resource elements or download links', async () => {
    const fixture = await render({
      ...snapshot,
      message: undefined,
      attachments: [
        {
          id: encodeId('300'),
          kind: 'image/jpeg',
          url: '/unavailable-saved.jpg',
          fileName: 'saved.jpg',
          size: 100,
          width: 1200,
          height: 800,
          state: AttachmentState.unavailable,
        },
      ],
    });
    const attachments: HTMLElement = fixture.nativeElement.querySelector('app-message-attachments');
    expect(attachments.textContent).toContain('附件已不可用');
    expect(attachments.querySelector('img, video, audio, a[href]')).toBeNull();
    expect(attachments.querySelector('.media-frame')).not.toBeNull();
    fixture.destroy();
  });

  it('opens saved link previews without consulting the original message', async () => {
    const metadata = {
      linkPreviews: [{ url: 'https://example.com/', status: LinkPreviewStatus.ready, title: 'Saved title' }],
    };
    const fixture = await render({ ...snapshot, metadata });
    const link: HTMLAnchorElement = fixture.nativeElement.querySelector('app-message-link-previews a');
    expect(link.href).toBe('https://example.com/');
    expect(link.textContent).toContain('Saved title');
  });

  it('renders snapshot metadata and original attachment downloads without a live message', async () => {
    const fixture = await render({
      ...snapshot,
      messageType: MessageType.file,
      attachments: [
        {
          id: encodeId('300'),
          fileName: '记录.pdf',
          kind: 'application/pdf',
          size: 2048,
          url: 'https://example.com/saved-file.pdf',
        },
      ],
    });
    const element: HTMLElement = fixture.nativeElement;
    expect(element.textContent).toContain('保存时的作者');
    expect(element.textContent).toContain('收藏快照内容');
    expect(element.querySelector('time')?.getAttribute('datetime')).toBe(snapshot.originalCreatedAt);
    const open = element.querySelector<HTMLAnchorElement>('.file-open')!;
    expect(open.href).toBe('https://example.com/saved-file.pdf');
    expect(open.hasAttribute('download')).toBe(false);
    expect(open.textContent).toContain('2.0 KB');
    const download = element.querySelector<HTMLAnchorElement>('.file-download')!;
    expect(download.getAttribute('href')).toBe(
      '/attachments/300/download?url=https%3A%2F%2Fexample.com%2Fsaved-file.pdf',
    );
    expect(download.download).toBe('记录.pdf');
    expect(element.querySelector('.reply-button')).toBeNull();
    expect(element.querySelector('.bubble')).toBeNull();
  });

  it('plays a saved sticker using only the media fields available in its snapshot', async () => {
    const fixture = await render({
      ...snapshot,
      messageType: MessageType.sticker,
      message: undefined,
      sticker: {
        id: encodeId('300'),
        emoji: '🙂',
        name: '',
        mediaUrl: 'https://example.com/saved.webm',
        mediaContentType: 'video/webm',
      },
    });
    const video = fixture.nativeElement.querySelector('video') as HTMLVideoElement;
    expect(video.src).toBe('https://example.com/saved.webm');
    expect(video.autoplay && video.loop && video.muted).toBe(true);
    expect(video.controls).toBe(false);
  });
});
