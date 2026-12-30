import { AttachmentState, ServerWsMessageType } from '../../../generated/models';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { vi } from 'vitest';
import { AlertController, IonModal } from '@ionic/angular';
import type { AttachmentResponse, MessageResponse } from '../../../generated/models';
import { AttachmentUploadPurpose, MessageType } from '../../../generated/models';
import { Connection } from '../../api/connection';
import { encodeId } from '../../api/snowflake-id';
import { testMessage } from '../../api/testing';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { SessionStore } from '../../session/session-store';
import { type AttachmentUpload, UploadStatus } from '../upload';
import { UploadErrorCode, UploadStage } from '../upload-error';
import { stubWaveform } from '../voice-player/voice-player.testing';
import { VoicePlayer } from '../voice-player/voice-player';
import { VoicePlayback } from '../voice-player/voice-playback';
import { VoiceBar } from '../voice-player/voice-bar';
import { useInstalledIOS } from './attachment-download.testing';
import { MediaKind } from './media-kind';
import { MessageAttachments, type MessageAttachmentSource } from './message-attachments';

const image: AttachmentResponse = {
  id: encodeId('9007199254741101'),
  kind: 'image/jpeg',
  url: 'https://example.com/photo.jpg',
  width: 1200,
  height: 800,
  size: 2048,
  fileName: '照片.jpg',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe('MessageAttachments', () => {
  let resize: (width: number) => void;
  let resizePill: (width: number) => void;
  const disconnect = vi.fn();
  beforeEach(() => {
    stubWaveform();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    disconnect.mockClear();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: (entries: { target: Element; contentRect: { width: number } }[]) => void) {}
        observe(target: Element) {
          const notify = (width: number) => this.callback([{ target, contentRect: { width } }]);
          if (target.tagName === 'ION-BADGE') resizePill = notify;
          else resize = notify;
        }
        disconnect = disconnect;
      },
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  async function render(message: Partial<MessageResponse> | Partial<MessageAttachmentSource>) {
    await TestBed.configureTestingModule({ imports: [MessageAttachments] }).compileComponents();
    return mount(message);
  }
  function mount(message: Partial<MessageResponse> | Partial<MessageAttachmentSource>) {
    const fixture = TestBed.createComponent(MessageAttachments);
    fixture.componentRef.setInput('message', { ...testMessage, ...message });
    fixture.detectChanges();
    return fixture;
  }
  it.each(['image/jpeg', 'video/mp4', 'audio/ogg', 'application/pdf'])(
    'keeps unavailable %s metadata without requesting or opening resources',
    async (kind) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const fixture = await render({ attachments: [{ ...image, kind, state: AttachmentState.unavailable }] });
      const element: HTMLElement = fixture.nativeElement;
      expect(element.textContent).toContain('附件已不可用');
      expect(element.querySelector('img, video, audio, app-voice-player, a[href], .video-open')).toBeNull();
      expect(element.querySelector('.backdrop')).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      if (kind === 'application/pdf') {
        expect(element.textContent).toContain(image.fileName);
        expect(element.textContent).toContain('2.0 KB');
      }
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      await fixture.componentInstance['view'](image.id, new MouseEvent('click'));
      expect(navigate).not.toHaveBeenCalled();
      fixture.destroy();
    },
  );

  it('reveals one tile at a time without opening media, persists across remounts and always masks previews', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const user = signal({ uid: 1 });
    TestBed.overrideProvider(SessionStore, { useValue: { user } });
    const attachments = [
      { ...image, spoilered: true },
      { ...image, spoilered: true, id: encodeId('9007199254741102'), url: '/two.mp4', kind: 'video/mp4' },
    ];
    const fixture = await render({ attachments });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelectorAll('app-media-spoiler canvas')).toHaveLength(2);
    expect(root.querySelector('a, .video-open, video[autoplay], video[controls]')).toBeNull();
    root.querySelector<HTMLElement>('app-media-spoiler')!.click();
    fixture.detectChanges();
    expect(navigate).not.toHaveBeenCalled();
    expect(root.querySelectorAll('app-media-spoiler')).toHaveLength(1);
    root.querySelector('a')!.click();
    expect(navigate).toHaveBeenCalledWith(['/media'], {
      state: {
        initial: 0,
        media: [expect.objectContaining({ spoilered: true }), expect.objectContaining({ spoilered: true })],
      },
    });
    fixture.destroy();
    const again = mount({ attachments });
    expect(again.nativeElement.querySelectorAll('app-media-spoiler')).toHaveLength(1);
    again.componentRef.setInput('staticPreview', true);
    again.detectChanges();
    expect(again.nativeElement.querySelectorAll('app-media-spoiler')).toHaveLength(2);
    again.nativeElement.querySelectorAll('app-media-spoiler')[1].click();
    again.componentRef.setInput('staticPreview', false);
    again.detectChanges();
    expect(again.nativeElement.querySelectorAll('app-media-spoiler')).toHaveLength(1);
    again.nativeElement.querySelector('app-media-spoiler').click();
    again.detectChanges();
    expect(again.nativeElement.querySelector('.video-open')).not.toBeNull();
    user.set({ uid: 2 });
    again.detectChanges();
    expect(again.nativeElement.querySelectorAll('app-media-spoiler')).toHaveLength(2);
    again.nativeElement.querySelector('app-media-spoiler').click();
    again.detectChanges();
    expect(again.nativeElement.querySelectorAll('app-media-spoiler')).toHaveLength(1);
    again.componentRef.setInput('message', { ...testMessage, id: encodeId('555'), attachments });
    again.detectChanges();
    expect(again.nativeElement.querySelectorAll('app-media-spoiler')).toHaveLength(2);
  });
  it('preserves mixed album slots and maps a visible available tile to its viewer index', async () => {
    const available = { ...image, id: encodeId('9007199254741102'), url: '/available.jpg' };
    const fixture = await render({ attachments: [{ ...image, state: AttachmentState.unavailable }, available] });
    const element: HTMLElement = fixture.nativeElement;
    const frames = element.querySelectorAll<HTMLElement>('.media-frame');
    expect(frames).toHaveLength(2);
    expect(frames[0].querySelector('img, video, a')).toBeNull();
    expect(frames[1].querySelector('img')?.getAttribute('src')).toBe(available.url);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    frames[1].querySelector('a')!.click();
    await fixture.whenStable();
    expect(navigate).toHaveBeenCalledWith(['/media'], {
      state: {
        media: [
          expect.objectContaining({ url: image.url, state: AttachmentState.unavailable }),
          expect.objectContaining({ url: available.url }),
        ],
        initial: 1,
      },
    });
    fixture.destroy();
  });
  it('opens available media from an overflow badge whose own album tile is unavailable', async () => {
    const attachments = Array.from({ length: 10 }, (_, index) => ({
      ...image,
      id: encodeId(String(100 + index)),
      url: `/album-${index}.jpg`,
      state: index === 8 ? AttachmentState.unavailable : AttachmentState.available,
    }));
    const fixture = await render({ attachments });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture.nativeElement.querySelector('.album-more').click();
    await fixture.whenStable();
    expect(navigate).toHaveBeenCalledWith(['/media'], {
      state: {
        media: attachments.map((attachment) =>
          expect.objectContaining({ url: attachment.url, state: attachment.state }),
        ),
        initial: 0,
      },
    });
    fixture.destroy();
  });

  it('keeps album height stable on viewport resize and scales it with the media width', async () => {
    vi.stubGlobal('innerWidth', 360);
    vi.stubGlobal('innerHeight', 640);
    vi.stubGlobal('devicePixelRatio', 1);
    const fixture = await render({
      attachments: [image, { ...image, id: encodeId('9007199254741102'), url: '/second.jpg' }],
    });
    await fixture.whenStable();
    const gallery: HTMLElement = fixture.nativeElement.querySelector('.attachments');
    const width = gallery.style.width;
    const height = parseFloat(gallery.style.height);
    vi.stubGlobal('innerHeight', 960);
    window.dispatchEvent(new Event('resize'));
    await fixture.whenStable();
    expect(parseFloat(gallery.style.height)).toBe(height);
    expect(gallery.style.width).toBe(width);
    resize(280);
    await fixture.whenStable();
    expect(gallery.style.width).toBe('280px');
    expect(parseFloat(gallery.style.height)).toBe(286);
    fixture.destroy();
  });

  it('reserves an album before loading, resizes it without replacing media, and releases observation', async () => {
    const fixture = await render({
      attachments: [
        image,
        {
          ...image,
          id: encodeId('9007199254741103'),
          kind: 'video/mp4',
          url: 'https://example.com/video.mp4',
          width: 1080,
          height: 1920,
        },
      ],
    });
    const element: HTMLElement = fixture.nativeElement;
    const frames = element.querySelectorAll<HTMLElement>('.media-frame');
    expect(element.classList.contains('album')).toBe(true);
    expect(frames[0].style.top).toBe('0px');
    expect(frames[1].style.top).toBe('0px');
    expect(parseFloat(frames[0].style.width)).toBeGreaterThan(parseFloat(frames[1].style.width));
    expect(element.querySelector('img')?.getAttribute('loading')).toBe('lazy');
    const video = element.querySelector('video')!;
    expect(video.controls).toBe(false);
    expect(video.autoplay).toBe(false);
    const before = frames[1].getAttribute('style');
    video.dispatchEvent(new Event('loadedmetadata'));
    fixture.detectChanges();
    expect(frames[1].getAttribute('style')).toBe(before);
    await fixture.whenStable();
    resize(282.5);
    await fixture.whenStable();
    expect(element.querySelector<HTMLElement>('.attachments')!.style.width).toBe('282.5px');
    expect(element.querySelector('video')).toBe(video);
    resize(0);
    await fixture.whenStable();
    expect(element.querySelector<HTMLElement>('.attachments')!.style.width).toBe('282.5px');
    fixture.destroy();
    expect(disconnect).toHaveBeenCalled();
  });

  it('sizes a three-screenshot host to the album and fills it without resize feedback', async () => {
    const fixture = await render({
      attachments: Array.from({ length: 3 }, (_, i) => ({
        ...image,
        id: encodeId(String(9200 + i)),
        width: 1080,
        height: 2400,
      })),
    });
    fixture.componentRef.setInput('overlayTime', true);
    await fixture.whenStable();
    const element: HTMLElement = fixture.nativeElement;
    const intrinsicWidth = parseFloat(element.style.width);
    expect(intrinsicWidth).toBeGreaterThan(0);
    expect(intrinsicWidth).toBeLessThan(420);
    const gallery = element.querySelector<HTMLElement>('.attachments')!;
    expect(parseFloat(gallery.style.width)).toBe(intrinsicWidth);
    for (const width of [intrinsicWidth, intrinsicWidth, 240, 390, intrinsicWidth]) {
      resize(width);
      await fixture.whenStable();
      expect(parseFloat(element.style.width)).toBe(intrinsicWidth);
      expect(parseFloat(gallery.style.width)).toBe(width);
      const frames = [...element.querySelectorAll<HTMLElement>('.media-frame')];
      expect(Math.max(...frames.map((frame) => parseFloat(frame.style.left) + parseFloat(frame.style.width)))).toBe(
        width,
      );
      expect(frames[2].querySelector('.media-time')).toBeTruthy();
      expect(element.querySelectorAll('.media-time')).toHaveLength(1);
    }
  });

  it('fills six screenshots, rounds toward the outgoing edge and opens the original dimensions', async () => {
    const attachments = Array.from({ length: 6 }, (_, i) => ({
      ...image,
      id: encodeId(String(9000 + i)),
      url: `https://example.com/screenshot-${i}.jpg`,
      width: 1080,
      height: 2400,
    }));
    const fixture = await render({ attachments });
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelectorAll('.media-frame.cover')).toHaveLength(6);
    const frames = element.querySelectorAll<HTMLElement>('.media-frame');
    const incomingWidths = [...frames].map((frame) => parseFloat(frame.style.width));
    fixture.componentRef.setInput('outgoing', true);
    await fixture.whenStable();
    expect(parseFloat(frames[0].style.width)).toBeGreaterThan(incomingWidths[0]);
    expect(parseFloat(frames[2].style.width)).toBeLessThan(incomingWidths[2]);

    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    element.querySelectorAll<HTMLAnchorElement>('.media-frame a')[2].click();
    await fixture.whenStable();
    const state = navigate.mock.calls[0][1]!.state!;
    expect(state['initial']).toBe(2);
    expect(state['media']).toHaveLength(6);
    expect(state['media'][2]).toMatchObject({ width: 1080, height: 2400, url: attachments[2].url });
    navigate.mockRestore();
  });

  it('preserves the frame on image failure and offers the original file', async () => {
    const fixture = await render({ attachments: [image] });
    const element: HTMLElement = fixture.nativeElement;
    const frame = element.querySelector('.media-frame')!;
    const before = frame.getAttribute('style');
    element.querySelector('img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(frame.getAttribute('style')).toBe(before);
    expect(frame.querySelector('.backdrop')).toBeNull();
    expect(element.querySelector('.media-error')?.textContent).toContain('图片加载失败');
    expect(element.querySelector('.media-error a')?.getAttribute('href')).toBe(image.url);
  });

  async function failedVideoPreview() {
    const video = { ...image, id: encodeId('1101'), width: 1920, height: 1080, kind: 'video/mp4', url: 'blob:clip' };
    const fixture = await render({
      attachments: [{ ...image, url: 'blob:photo', width: 800, height: 800 }, video],
      message: '',
    });
    fixture.componentRef.setInput('overlayTime', true);
    resize(200);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const last = element.querySelector<HTMLElement>('.media-frame:last-child')!;
    const time = last.querySelector('.media-time');
    const before = last.getAttribute('style');
    expect(last.querySelector('.video-open')).toBeTruthy();
    expect(last.querySelector('.backdrop')).toBeNull();
    last.querySelector('video')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    const link = last.querySelector<HTMLAnchorElement>('.media-error a')!;
    return { fixture, element, last, time, before, link, video };
  }

  it('keeps the album tile, original link and timestamp when a video preview fails', async () => {
    const { fixture, element, last, time, before, link, video } = await failedVideoPreview();
    expect(time?.querySelector('time')?.getAttribute('datetime')).toBe(testMessage.createdAt);
    expect(element.querySelectorAll('time')).toHaveLength(1);
    expect(last.querySelector('.video-open')).toBeNull();
    expect(last.getAttribute('style')).toBe(before);
    expect(last.querySelector('.media-time')).toBe(time);
    expect(link.getAttribute('href')).toBe(video.url);
    expect(link.querySelector('span:first-child')?.textContent).toBe('打开原文件');
    expect(link.querySelector('.short-label')?.textContent).toBe('打开');
    resize(420);
    fixture.detectChanges();
    expect(element.querySelector('.media-frame:last-child .media-error a')).toBe(link);
  });

  it.runIf(document.documentElement.clientWidth > 0)(
    'fits the video fallback link above the timestamp and expands its label in wide tiles',
    async () => {
      const { fixture, time, link } = await failedVideoPreview();
      const fullLabel = link.querySelector<HTMLElement>('span:first-child')!;
      const shortLabel = link.querySelector<HTMLElement>('.short-label')!;
      expect(fullLabel.offsetWidth).toBe(0);
      expect(shortLabel.offsetWidth).toBeGreaterThan(0);
      expect(link.getBoundingClientRect().bottom).toBeLessThanOrEqual(time!.getBoundingClientRect().top);
      resize(420);
      fixture.detectChanges();
      expect(shortLabel.offsetWidth).toBe(0);
      expect(fullLabel.offsetWidth).toBeGreaterThan(0);
    },
  );

  it.runIf(document.documentElement.clientWidth > 0)(
    'keeps the image and timestamp in place when the viewer returns to the image link',
    async () => {
      const url = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
      const fixture = await render({ attachments: [{ ...image, url, width: 1260, height: 330 }] });
      fixture.componentRef.setInput('overlayTime', true);
      fixture.detectChanges();
      const element: HTMLElement = fixture.nativeElement;
      const frame = element.querySelector<HTMLElement>('.media-frame')!;
      const photo = frame.querySelector('img')!;
      const time = frame.querySelector('.media-time')!;
      const timeInset = () => frame.getBoundingClientRect().bottom - time.getBoundingClientRect().bottom;
      const before = timeInset();
      expect(frame.clientHeight).toBeGreaterThan(0);

      frame.querySelector('a')!.scrollIntoView({ block: 'center', behavior: 'instant' });
      expect(photo.getBoundingClientRect().top).toBe(frame.getBoundingClientRect().top);
      expect(timeInset()).toBe(before);
    },
  );

  it.each([
    [1080, 2400],
    [600, 6000],
    [6000, 600],
    [40, 40],
  ])('fits a %i × %i single image without cropping and opens the original', async (width, height) => {
    const fixture = await render({ attachments: [{ ...image, width, height }] });
    const element: HTMLElement = fixture.nativeElement;
    const frame = element.querySelector<HTMLElement>('.media-frame.fill')!;
    expect(frame.classList.contains('cover')).toBe(false);
    expect(frame.querySelector('.backdrop')).toBeTruthy();
    expect(element.style.getPropertyValue('--media-width')).toBe(width + 'px');
    expect(element.style.getPropertyValue('--media-height')).toBe(height + 'px');
    expect(element.style.getPropertyValue('--media-ratio')).toBe(String(width / height));
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    frame.querySelector('a')!.click();
    await fixture.whenStable();
    expect(navigate.mock.calls[0][1]!.state!['media'][0]).toMatchObject({ width, height, url: image.url });
  });

  it('fits tall single videos without requesting a separate image', async () => {
    const fixture = await render({ attachments: [{ ...image, kind: 'video/mp4', width: 600, height: 6000 }] });
    const element: HTMLElement = fixture.nativeElement;
    expect(element.style.getPropertyValue('--media-ratio')).toBe('0.1');
    expect(element.querySelector('.media-frame.fill video')).toBeTruthy();
    expect(element.querySelector('.cover, div.backdrop')).toBeNull();
    expect(element.querySelector<HTMLCanvasElement>('canvas.backdrop')!.width).toBe(0);
  });

  it.each(['image/png', 'video/mp4'])('reserves the measured timestamp height for tiny %s previews', async (kind) => {
    const fixture = await render({ message: '', attachments: [{ ...image, kind, width: 32, height: 12 }] });
    fixture.componentRef.setInput('overlayTime', true);
    fixture.detectChanges();
    await fixture.whenStable();
    const element: HTMLElement = fixture.nativeElement;
    const frame = element.querySelector<HTMLElement>('.media-frame')!;
    const pill = frame.querySelector<HTMLElement>('ion-badge.media-time')!;
    for (const height of [21, 26]) {
      pill.getBoundingClientRect = () => ({ width: 52, height }) as DOMRect;
      resizePill(52);
      fixture.detectChanges();
      expect(frame.style.getPropertyValue('--time-pill-height')).toBe(height + 'px');
      expect(element.style.getPropertyValue('--media-width')).toBe('32px');
      expect(element.style.getPropertyValue('--time-min-width')).toBe('104px');
    }
    fixture.componentRef.setInput('overlayTime', false);
    fixture.detectChanges();
    expect(frame.style.getPropertyValue('--time-pill-height')).toBe('');
    expect(element.style.getPropertyValue('--time-min-width')).toBe('');
  });

  it('keeps a narrow sticker unstretched', async () => {
    const fixture = await render({
      messageType: MessageType.sticker,
      sticker: {
        id: encodeId('9007199254741199'),
        emoji: '🐱',
        name: '猫',
        media: { ...image, contentType: 'image/png', width: 100, height: 800 },
      },
    });
    const element: HTMLElement = fixture.nativeElement;
    expect(element.classList.contains('fill')).toBe(false);
    expect(element.querySelector('.media-frame.fill')).toBeNull();
    expect(element.querySelector<HTMLElement>('.sticker')!.style.width).toBe('20px');
    expect(element.querySelector('.media-frame.cover')).toBeNull();
  });

  it('covers every album frame until its own media paints', async () => {
    const fixture = await render({
      attachments: [image, { ...image, id: encodeId('9007199254741102'), url: '/second.jpg' }],
    });
    const frames: NodeListOf<HTMLElement> = fixture.nativeElement.querySelectorAll('.media-frame');
    const media: NodeListOf<HTMLElement> = fixture.nativeElement.querySelectorAll('.media-frame img');
    expect(frames).toHaveLength(2);
    expect(frames[0].querySelector('.media-skeleton')).not.toBeNull();
    expect(frames[1].querySelector('.media-skeleton')).not.toBeNull();
    media[0].dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(media[0].classList.contains('loaded')).toBe(true);
    expect(media[1].classList.contains('loaded')).toBe(false);
  });

  it.each(['loadeddata', 'seeked'])(
    'paints a single video backdrop once when %s supplies a decoded frame',
    async (event) => {
      const fixture = await render({
        attachments: [{ ...image, kind: 'video/mp4', url: '/clip.mp4', fileName: 'clip.mp4' }],
      });
      const element: HTMLElement = fixture.nativeElement;
      const video = element.querySelector('video')!;
      const canvas = element.querySelector('canvas')!;
      const ready = vi.spyOn(video, 'readyState', 'get').mockReturnValue(HTMLMediaElement.HAVE_METADATA);
      vi.spyOn(video, 'videoWidth', 'get').mockReturnValue(1080);
      vi.spyOn(video, 'videoHeight', 'get').mockReturnValue(1920);
      const drawImage = vi.fn();
      vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
      video.dispatchEvent(new Event('loadedmetadata'));
      video.dispatchEvent(new Event('seeked'));
      fixture.detectChanges();
      expect(video.classList.contains('loaded')).toBe(false);
      expect(drawImage).not.toHaveBeenCalled();

      ready.mockReturnValue(HTMLMediaElement.HAVE_CURRENT_DATA);
      video.dispatchEvent(new Event(event));
      fixture.detectChanges();
      expect(video.classList.contains('loaded')).toBe(true);
      expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 72, 128);
      video.dispatchEvent(new Event('seeked'));
      expect(drawImage).toHaveBeenCalledTimes(1);

      video.dispatchEvent(new Event('emptied'));
      expect(canvas.width).toBe(0);
      video.dispatchEvent(new Event('loadeddata'));
      expect(drawImage).toHaveBeenCalledTimes(2);
      video.dispatchEvent(new Event('error'));
      fixture.detectChanges();
      expect(element.querySelector('.backdrop')).toBeNull();
    },
  );

  it('covers a sticker until its media paints', async () => {
    const fixture = await render({
      messageType: MessageType.sticker,
      sticker: {
        id: encodeId('9007199254741201'),
        emoji: '🍵',
        name: '茶',
        media: { ...image, contentType: 'image/png' },
      },
    });
    const frame: HTMLElement = fixture.nativeElement.querySelector('.media-frame');
    const media = frame.querySelector('img')!;
    expect(frame.querySelector('.media-skeleton')).not.toBeNull();
    expect(media.classList.contains('loaded')).toBe(false);
    media.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(media.classList.contains('loaded')).toBe(true);
  });

  it('keeps multi-kind attachments unstretched', async () => {
    const fixture = await render({
      attachments: [
        image,
        {
          id: encodeId('9007199254741104'),
          kind: 'application/pdf',
          url: 'https://example.com/doc.pdf',
          size: 1,
          fileName: 'doc.pdf',
        },
      ],
    });
    const element: HTMLElement = fixture.nativeElement;
    expect(element.classList.contains('album')).toBe(false);
    expect(element.classList.contains('fill')).toBe(false);
    expect(element.querySelector('.media-frame.fill')).toBeNull();
  });

  it('limits album previews to nine items while the viewer retains all media and the selected index', async () => {
    const attachments = Array.from({ length: 12 }, (_, index) => ({
      ...image,
      id: encodeId(String(100 + index)),
      url: `https://example.com/${index}.jpg`,
    }));
    const fixture = await render({ attachments });
    fixture.componentRef.setInput('overlayTime', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.media-frame')).toHaveLength(9);
    expect(fixture.nativeElement.querySelectorAll('time')).toHaveLength(1);
    const more: HTMLButtonElement = fixture.nativeElement.querySelector('.album-more');
    expect(more.textContent?.trim()).toBe('+3');
    const create = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    more.click();
    await fixture.whenStable();
    const props = create.mock.calls[0][1]!.state!;
    expect(props['media']).toHaveLength(12);
    expect(props['initial']).toBe(8);
    create.mockRestore();
  });

  it('keeps unknown album dimensions fixed when upload metadata arrives', async () => {
    const uploads = [upload('blob:a'), upload('blob:b')];
    const fixture = await render({
      attachments: uploads.map(({ url }) => ({ kind: 'image/jpeg', url, fileName: '图片', size: 1 })),
    });
    fixture.componentRef.setInput('uploads', uploads);
    await fixture.whenStable();
    const element: HTMLElement = fixture.nativeElement;
    const before = [...element.querySelectorAll('.attachments, .media-frame')].map((node) =>
      node.getAttribute('style'),
    );
    expect(element.querySelectorAll('.media-frame.cover')).toHaveLength(2);
    uploads[0].state.set({ status: UploadStatus.Uploading, progress: 0.5, width: 800, height: 2000 });
    await fixture.whenStable();
    expect(
      [...element.querySelectorAll('.attachments, .media-frame')].map((node) => node.getAttribute('style')),
    ).toEqual(before);
    expect(element.querySelectorAll('.media-frame.cover')).toHaveLength(2);
  });

  it('plays video stickers silently in a loop and gives missing dimensions a stable square', async () => {
    const fixture = await render({
      messageType: MessageType.sticker,
      sticker: {
        id: encodeId('9007199254741105'),
        emoji: '🙂',
        name: '',
        isFavorited: false,
        createdAt: testMessage.createdAt,
        media: {
          id: encodeId('9007199254741107'),
          contentType: 'video/webm',
          url: 'https://example.com/sticker.webm?v=1',
          size: 123,
        },
      },
    });
    const element: HTMLElement = fixture.nativeElement;
    const frame = element.querySelector<HTMLElement>('.sticker')!;
    expect(frame.style.width).toBe('160px');
    expect(frame.style.getPropertyValue('--preview-ratio')).toBe('240 / 240');
    const video = element.querySelector('video')!;
    expect(video.controls).toBe(false);
    expect(video.autoplay && video.loop && video.muted).toBe(true);
    expect(video.hasAttribute('appVideoPreview')).toBe(false);
    expect(frame.querySelector('.backdrop')).toBeNull();
    fixture.componentRef.setInput('staticPreview', true);
    fixture.detectChanges();
    expect(element.querySelector('video')).toBe(video);
    expect(video.autoplay && video.loop && video.muted).toBe(true);
    expect(element.querySelector('.video-open')).toBeNull();
  });

  it.each([
    ['image/jpeg', MediaKind.Image],
    ['video/mp4', MediaKind.Video],
  ])('previews %s files on click without loading media in the file card', async (kind, previewKind) => {
    const getFile = vi.fn();
    vi.stubGlobal('fetch', getFile);
    const attachment = { ...image, kind };
    const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('img, video')).toBeNull();
    const link = element.querySelector<HTMLAnchorElement>('.file-open')!;
    expect(link.href).toBe(image.url);
    expect(link.hasAttribute('download')).toBe(false);
    expect(link.textContent).toContain('2.0 KB');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const bubbled = vi.fn();
    element.addEventListener('click', bubbled);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    await fixture.whenStable();
    expect(click.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/media'], {
      state: {
        media: [
          {
            id: image.id,
            url: image.url,
            kind: previewKind,
            origin: {
              chatId: testMessage.chatId,
              messageId: testMessage.id,
              sender: testMessage.sender.name,
              createdAt: testMessage.createdAt,
            },
            fileName: image.fileName,
            width: image.width,
            height: image.height,
            size: image.size,
          },
        ],
        initial: 0,
      },
    });

    navigate.mockClear();
    const download = element.querySelector<HTMLAnchorElement>('.file-download')!;
    expect(download.getAttribute('href')).toBe(
      '/attachments/9007199254741101/download?url=https%3A%2F%2Fexample.com%2Fphoto.jpg',
    );
    expect(download.download).toBe(image.fileName);
    const downloadClick = new MouseEvent('click', { bubbles: true, cancelable: true });
    // Exercise the Angular handler without jsdom performing a real link navigation.
    fixture.debugElement.query(By.css('.file-download')).triggerEventHandler('click', downloadClick);
    expect(downloadClick.defaultPrevented).toBe(false);
    expect(getFile).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps the iOS download on the same message after a reaction update without marking forwarded copies', async () => {
    useInstalledIOS();
    TestBed.overrideProvider(SessionStore, { useValue: { user: () => ({ uid: 1 }) } });
    const fetchFile = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchFile);
    const message = { ...testMessage, messageType: MessageType.file, attachments: [image] };
    const fixture = await render(message);
    const root: HTMLElement = fixture.nativeElement;
    root.querySelector<HTMLAnchorElement>('.file-download')!.click();
    fixture.componentRef.setInput('message', { ...message, reactions: [{ emoji: '👍', count: 1 }] });
    fixture.detectChanges();
    expect(root.querySelector('.file-download app-downloading-icon')).not.toBeNull();
    const forwarded = mount({ ...message, id: encodeId('9007199254741005') });
    expect(forwarded.nativeElement.querySelector('.file-download app-downloading-icon')).toBeNull();
    expect(fetchFile).toHaveBeenCalledOnce();
  });

  it.each(['audio/ogg', 'application/octet-stream'])('keeps %s files downloadable from the card', async (kind) => {
    const getFile = vi.fn();
    vi.stubGlobal('fetch', getFile);
    const fixture = await render({ messageType: MessageType.file, attachments: [{ ...image, kind }] });
    const link = fixture.debugElement.query(By.css('.file-open'));
    expect((link.nativeElement as HTMLAnchorElement).download).toBe(image.fileName);
    expect(link.nativeElement.getAttribute('href')).toBe(
      '/attachments/9007199254741101/download?url=https%3A%2F%2Fexample.com%2Fphoto.jpg',
    );
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.triggerEventHandler('click', click);
    expect(click.defaultPrevented).toBe(false);
    expect(getFile).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  function mockFileAudio() {
    const createAudio = vi.fn(function () {
      return document.createElement('audio');
    });
    vi.stubGlobal('Audio', createAudio);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLAudioElement) {
      this.dispatchEvent(new Event('playing'));
      return Promise.resolve();
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLAudioElement) {
      this.dispatchEvent(new Event('pause'));
    });
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    return { createAudio, play, pause };
  }

  it('plays audio files on click, pauses other audio and keeps the original download', async () => {
    const { createAudio, play, pause } = mockFileAudio();
    play.mockResolvedValueOnce(undefined);
    const voice = document.createElement('audio');
    const attachment = { ...image, url: '/audio.mp3', kind: 'audio/mpeg', fileName: 'audio.mp3' };
    const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
    TestBed.inject(VoicePlayback).claim(voice);
    const element: HTMLElement = fixture.nativeElement;
    expect(createAudio).not.toHaveBeenCalled();
    expect(element.querySelector('app-voice-player')).toBeNull();
    const slider = element.querySelector<HTMLInputElement>('app-file-audio input[type="range"]')!;
    expect(slider.disabled).toBe(true);

    const button = element.querySelector<HTMLElement>('app-file-audio ion-button')!;
    expect(button.querySelector('ion-icon[slot="icon-only"]')).not.toBeNull();
    button.click();
    fixture.detectChanges();
    expect(button.querySelector('ion-spinner[slot="icon-only"]')).not.toBeNull();
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    audio.dispatchEvent(new Event('playing'));
    expect(audio.getAttribute('src')).toBe(attachment.url);
    expect(pause.mock.contexts).toContain(voice);
    vi.spyOn(audio, 'duration', 'get').mockReturnValue(90);
    audio.currentTime = 15;
    audio.dispatchEvent(new Event('durationchange'));
    audio.dispatchEvent(new Event('timeupdate'));
    await fixture.whenStable();
    expect(slider.disabled).toBe(false);
    expect(slider.max).toBe('90');
    expect(slider.valueAsNumber).toBe(15);
    expect(element.querySelector('app-file-audio')?.textContent).toContain('00:15 / 01:30');
    expect(element.querySelector<HTMLAnchorElement>('.file-download')?.download).toBe(attachment.fileName);
    button.click();
    expect(pause.mock.contexts.at(-1)).toBe(audio);
    TestBed.inject(VoicePlayback).active()?.dismiss();
    fixture.destroy();
  });

  it('keeps live file audio progress after non-primary pointers are released outside', async () => {
    const { play } = mockFileAudio();
    const attachment = { ...image, url: '/audio.mp3', kind: 'audio/mpeg' };
    const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
    const element: HTMLElement = fixture.nativeElement;
    element.querySelector<HTMLElement>('app-file-audio ion-button')!.click();
    const slider = element.querySelector<HTMLInputElement>('input[type="range"]')!;
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    vi.spyOn(audio, 'duration', 'get').mockReturnValue(90);
    audio.dispatchEvent(new Event('durationchange'));
    fixture.detectChanges();

    const pointers = [
      { pointerType: 'mouse', button: 1, isPrimary: true },
      { pointerType: 'mouse', button: 2, isPrimary: true },
      { pointerType: 'touch', button: 0, isPrimary: false },
    ];
    for (const [index, pointer] of pointers.entries()) {
      slider.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, bubbles: true }));
      element.dispatchEvent(new PointerEvent('pointerup', { ...pointer, bubbles: true }));
      audio.currentTime = 15 + index;
      audio.dispatchEvent(new Event('timeupdate'));
      fixture.detectChanges();
      expect(slider.valueAsNumber).toBe(15 + index);
      expect(element.textContent).toContain(`00:${15 + index} / 01:30`);
    }
    TestBed.inject(VoicePlayback).active()?.dismiss();
  });

  it('resumes live progress when dragging back to the start produces no change event', async () => {
    const { play } = mockFileAudio();
    const attachment = { ...image, url: '/audio.mp3', kind: 'audio/mpeg' };
    const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
    const element: HTMLElement = fixture.nativeElement;
    element.querySelector<HTMLElement>('app-file-audio ion-button')!.click();
    const slider = element.querySelector<HTMLInputElement>('input[type="range"]')!;
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    vi.spyOn(audio, 'duration', 'get').mockReturnValue(100);
    audio.dispatchEvent(new Event('durationchange'));
    audio.currentTime = 50;
    audio.dispatchEvent(new Event('timeupdate'));
    fixture.detectChanges();
    const seek = vi.spyOn(audio, 'currentTime', 'set');
    slider.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true }));
    for (const seconds of [72, 50]) {
      slider.valueAsNumber = seconds;
      slider.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    }
    slider.dispatchEvent(new Event('pointerup'));
    expect(seek).not.toHaveBeenCalled();
    audio.currentTime = 60;
    audio.dispatchEvent(new Event('timeupdate'));
    fixture.detectChanges();
    expect(slider.valueAsNumber).toBe(60);
    expect(element.textContent).toContain('01:00 / 01:40');
    TestBed.inject(VoicePlayback).active()?.dismiss();
  });

  it('previews a drag locally, seeks once on release and keeps a paused file paused', async () => {
    const { play, pause } = mockFileAudio();
    const attachment = { ...image, url: '/audio.mp3', kind: 'audio/mpeg' };
    const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
    const element: HTMLElement = fixture.nativeElement;
    const button = element.querySelector<HTMLElement>('app-file-audio ion-button')!;
    const slider = element.querySelector<HTMLInputElement>('app-file-audio input[type="range"]')!;
    button.click();
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    vi.spyOn(audio, 'duration', 'get').mockReturnValue(90);
    audio.dispatchEvent(new Event('durationchange'));
    fixture.detectChanges();
    const track = TestBed.inject(VoicePlayback).active()!;
    const seek = vi.spyOn(audio, 'currentTime', 'set');
    const down = vi.fn();
    element.addEventListener('pointerdown', down);
    slider.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true }));
    expect(down).not.toHaveBeenCalled();
    for (const seconds of [20, 45.5]) {
      slider.valueAsNumber = seconds;
      slider.dispatchEvent(new Event('input'));
    }
    audio.dispatchEvent(new Event('timeupdate'));
    fixture.detectChanges();
    expect(slider.valueAsNumber).toBe(45.5);
    expect(element.textContent).toContain('00:45 / 01:30');
    expect(seek).not.toHaveBeenCalled();
    expect(track.elapsed()).toBe(0);
    slider.dispatchEvent(new Event('pointerup'));
    slider.dispatchEvent(new Event('change'));
    expect(seek).toHaveBeenCalledExactlyOnceWith(45.5);
    expect(track.elapsed()).toBe(45.5);
    expect(track.playing()).toBe(true);
    expect(pause).not.toHaveBeenCalled();

    button.click();
    slider.valueAsNumber = 0;
    slider.dispatchEvent(new Event('input'));
    slider.dispatchEvent(new Event('change'));
    expect(audio.currentTime).toBe(0);
    expect(track.playing()).toBe(false);
    expect(play).toHaveBeenCalledOnce();
    track.dismiss();
  });

  it.each([false, true])('releases unavailable file audio (already left: %s)', async (left) => {
    const { play, pause } = mockFileAudio();
    const attachment = { ...image, url: '/audio.mp3', kind: 'audio/mpeg', fileName: 'audio.mp3' };
    const message = { ...testMessage, messageType: MessageType.file, attachments: [attachment] };
    let fixture = await render(message);
    fixture.nativeElement.querySelector('app-file-audio ion-button').click();
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    const unavailable = { ...message, attachments: [{ ...attachment, state: AttachmentState.unavailable }] };
    if (left) {
      fixture.destroy();
      expect(pause).not.toHaveBeenCalled();
      fixture = mount(unavailable);
    } else {
      fixture.componentRef.setInput('message', unavailable);
      fixture.detectChanges();
    }
    expect(fixture.nativeElement.querySelector('app-file-audio')).toBeNull();
    expect(pause.mock.contexts).toContain(audio);
    expect(audio.getAttribute('src')).toBeNull();
    expect(TestBed.inject(VoicePlayback).active()).toBeUndefined();
  });

  it('releases a recalled audio file after leaving the chat', async () => {
    const { play, pause } = mockFileAudio();
    const attachment = { ...image, url: '/audio.mp3', kind: 'audio/mpeg', fileName: 'audio.mp3' };
    const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
    fixture.nativeElement.querySelector('app-file-audio ion-button').click();
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    fixture.destroy();

    const connection = TestBed.inject(Connection);
    connection.acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, id: encodeId('100') },
    });
    expect(pause).not.toHaveBeenCalled();
    connection.acceptChange({ type: ServerWsMessageType.messageDeleted, payload: testMessage });
    expect(pause.mock.contexts).toContain(audio);
    expect(audio.getAttribute('src')).toBeNull();
    expect(TestBed.inject(VoicePlayback).active()).toBeUndefined();
  });

  it('docks an audio attachment, locates its thread and keeps the same playback across remounts', async () => {
    const { createAudio, play, pause } = mockFileAudio();
    const attachment = { ...image, url: '/audio.mp3', kind: 'audio/mpeg', fileName: 'audio.mp3' };
    const message = { messageType: MessageType.file, attachments: [attachment], replyRootId: encodeId('100') };
    const fixture = await render(message);
    const barFixture = TestBed.createComponent(VoiceBar);
    const playback = TestBed.inject(VoicePlayback);
    const open = vi.spyOn(TestBed.inject(ConversationNavigation), 'open').mockResolvedValue(true);
    barFixture.detectChanges();
    expect(barFixture.nativeElement.querySelector('.voice-bar')).toBeNull();

    fixture.nativeElement.querySelector('app-file-audio ion-button').click();
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    vi.spyOn(audio, 'duration', 'get').mockReturnValue(90);
    audio.dispatchEvent(new Event('durationchange'));
    audio.currentTime = 15;
    audio.dispatchEvent(new Event('timeupdate'));
    barFixture.detectChanges();
    const bar: HTMLElement = barFixture.nativeElement.querySelector('.voice-bar');
    expect(bar.querySelector('.voice-name')?.textContent).toBe(attachment.fileName);
    expect(bar.querySelector('.voice-time')?.textContent).toBe('00:15');
    bar.querySelector<HTMLButtonElement>('.voice-label')!.click();
    expect(open).toHaveBeenCalledWith(testMessage.chatId, message.replyRootId, testMessage.id);
    bar.querySelector<HTMLButtonElement>('.voice-speed')!.click();
    expect(audio.playbackRate).toBe(1.5);

    fixture.destroy();
    expect(pause).not.toHaveBeenCalled();
    const adopted = playback.active();
    const copy = mount({ ...message, id: encodeId('101') });
    expect(playback.active()).toBe(adopted);
    expect(copy.nativeElement.querySelector('app-file-audio input').valueAsNumber).toBe(0);
    copy.destroy();
    barFixture.detectChanges();
    expect(barFixture.nativeElement.querySelector('.voice-bar')).toBe(bar);
    const toggle = bar.querySelector<HTMLButtonElement>('.voice-button')!;
    toggle.click();
    expect(playback.active()?.playing()).toBe(false);
    toggle.click();
    expect(play.mock.contexts.at(-1)).toBe(audio);

    const returned = mount(message);
    expect(createAudio).toHaveBeenCalledOnce();
    const slider = returned.nativeElement.querySelector('app-file-audio input') as HTMLInputElement;
    expect(slider.valueAsNumber).toBe(15);
    slider.valueAsNumber = 63;
    slider.dispatchEvent(new Event('input'));
    slider.dispatchEvent(new Event('change'));
    barFixture.detectChanges();
    expect(bar.querySelector('.voice-time')?.textContent).toBe('01:03');
    expect(audio.playbackRate).toBe(1.5);
    expect(playback.active()?.playing()).toBe(true);
    audio.dispatchEvent(new Event('ended'));
    barFixture.detectChanges();
    expect(barFixture.nativeElement.querySelector('.voice-bar')).toBeNull();
    returned.destroy();
  });

  it('opens a plain text file by itself and keeps the original download', async () => {
    const attachment = { ...image, url: '/notes.txt', kind: 'text/plain; charset=utf-8', fileName: 'notes.txt' };
    const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
    const element: HTMLElement = fixture.nativeElement;
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    element.querySelector<HTMLAnchorElement>('.file-open')!.click();
    expect(navigate).toHaveBeenCalledWith(['/media'], {
      state: {
        media: [expect.objectContaining({ url: attachment.url, kind: MediaKind.Text, fileName: attachment.fileName })],
        initial: 0,
      },
    });
    const download = element.querySelector<HTMLAnchorElement>('.file-download')!;
    expect(download.getAttribute('href')).toBe(
      '/attachments/9007199254741101/download?url=' + encodeURIComponent(attachment.url),
    );
    expect(download.download).toBe(attachment.fileName);
  });

  function mockPdfStream() {
    const halfway = deferred<ReadableStreamDefaultController<Uint8Array>>();
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => controller.enqueue(new TextEncoder().encode('%PDF-1.4')),
        pull: halfway.resolve,
      },
      // Request the second chunk only once the reader has consumed the first.
      { highWaterMark: 0 },
    );
    return { body, halfway: halfway.promise };
  }

  function mockPdfTab() {
    const finished = deferred<void>();
    const tab = {
      closed: false,
      document: document.implementation.createHTMLDocument(),
      location: { replace: vi.fn(() => finished.resolve()) },
      close: vi.fn(finished.resolve),
    };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    return { tab, open, finished: finished.promise };
  }

  it.each([
    { source: 'attachment size', size: 16, length: 14, encoding: 'gzip', halfway: '50%', complete: '100%' },
    { source: 'response length', size: 0, length: 16, halfway: '50%', complete: '100%' },
    { source: 'unknown size', size: 0, halfway: '', complete: '' },
    { source: 'encoded response', size: 0, length: 14, encoding: 'gzip', halfway: '', complete: '' },
    { source: 'mismatched length', size: 0, length: 10, halfway: '80%', complete: '' },
  ])('shows PDF progress in the new tab and opens the same tab ($source)', async (test) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { tab, open, finished } = mockPdfTab();
      const { body, halfway } = mockPdfStream();
      const headers = new Headers({ 'Content-Disposition': 'attachment' });
      if (test.length != null) headers.set('Content-Length', String(test.length));
      if (test.encoding) headers.set('Content-Encoding', test.encoding);
      const fetch = vi.fn().mockResolvedValue(new Response(body, { headers }));
      vi.stubGlobal('fetch', fetch);
      const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pdf');
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const attachment = {
        ...image,
        url: '/document.pdf',
        kind: 'application/pdf',
        fileName: 'document.pdf',
        size: test.size,
      };
      const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
      const element: HTMLElement = fixture.nativeElement;
      expect(fetch).not.toHaveBeenCalled();
      element.querySelector<HTMLAnchorElement>('.file-open')!.click();
      expect(open).toHaveBeenCalledWith('', '_blank');
      const progress = tab.document.querySelector('progress')!;
      const percentage = tab.document.querySelector('span')!;
      expect(progress).not.toBeNull();
      expect(progress.hasAttribute('value')).toBe(false);
      const controller = await halfway;
      expect(percentage.textContent).toBe(test.halfway);
      expect(progress.hasAttribute('value')).toBe(!!test.halfway);
      expect(tab.location.replace).not.toHaveBeenCalled();
      controller.enqueue(new TextEncoder().encode('\n%%EOF\n\n'));
      controller.close();
      await finished;
      expect(tab.location.replace).toHaveBeenCalledWith('blob:pdf');
      expect(percentage.textContent).toBe(test.complete);
      expect(progress.hasAttribute('value')).toBe(!!test.complete);
      expect(fetch).toHaveBeenCalledWith(attachment.url, expect.objectContaining({ credentials: 'omit' }));
      expect(fetch).toHaveBeenCalledOnce();
      expect(createUrl.mock.calls[0][0]).toMatchObject({ type: 'application/pdf' });
      const download = element.querySelector<HTMLAnchorElement>('.file-download')!;
      expect(download.getAttribute('href')).toBe(
        '/attachments/9007199254741101/download?url=' + encodeURIComponent(attachment.url),
      );
      expect(download.download).toBe(attachment.fileName);
      tab.closed = true;
      vi.advanceTimersByTime(1000);
      expect(revokeUrl).toHaveBeenCalledWith('blob:pdf');
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a streamed PDF download when its tab closes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { tab, finished } = mockPdfTab();
      const { body, halfway } = mockPdfStream();
      const fetch = vi.fn().mockResolvedValue(new Response(body));
      vi.stubGlobal('fetch', fetch);
      const attachment = {
        ...image,
        url: '/document.pdf',
        kind: 'application/pdf',
        fileName: 'document.pdf',
        size: 16,
      };
      const fixture = await render({ messageType: MessageType.file, attachments: [attachment] });
      fixture.nativeElement.querySelector('.file-open').click();
      const controller = await halfway;
      expect(tab.document.querySelector('progress')?.value).toBe(50);
      const signal: AbortSignal = fetch.mock.calls[0][1].signal;
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      tab.closed = true;
      vi.advanceTimersByTime(1000);
      expect(signal.aborted).toBe(true);
      await finished;
      expect(tab.close).toHaveBeenCalledOnce();
      expect(tab.location.replace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses detected MIME for local file preview and passes only serializable media to the viewer', async () => {
    const local = upload('blob:detected-file', 'application/octet-stream');
    const fixture = await render({
      messageType: MessageType.file,
      attachments: [
        { kind: 'application/pdf', url: '/doc.pdf', fileName: 'doc.pdf', size: 5 },
        { kind: 'image/png', url: '/photo.png', fileName: 'photo.png', size: 5 },
        { kind: local.file.type, url: local.url, fileName: local.file.name, size: local.file.size },
      ],
    });
    fixture.componentRef.setInput('uploads', [local]);
    fixture.detectChanges();
    const link = fixture.nativeElement.querySelectorAll('.file-open')[2] as HTMLAnchorElement;
    expect(link.hasAttribute('download')).toBe(true);
    local.state.set({ status: UploadStatus.Uploading, progress: 0, contentType: 'video/mp4' });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.file-open')[2]).toBe(link);
    expect(link.hasAttribute('download')).toBe(false);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    link.click();
    await fixture.whenStable();
    const state = navigate.mock.calls[0][1]!.state!;
    const origin = {
      chatId: testMessage.chatId,
      messageId: testMessage.id,
      sender: testMessage.sender.name,
      createdAt: testMessage.createdAt,
    };
    expect(state).toEqual({
      media: [
        { url: '/photo.png', fileName: 'photo.png', kind: MediaKind.Image, width: 240, height: 240, size: 5, origin },
        {
          url: local.url,
          fileName: local.file.name,
          origin,
          kind: MediaKind.Video,
          width: 240,
          height: 240,
          size: local.file.size,
        },
      ],
      initial: 1,
    });
    expect(() => structuredClone(state)).not.toThrow();
  });

  it('renders voice attachments with the waveform player inside a fixed container', async () => {
    const fixture = await render({
      messageType: MessageType.audio,
      attachments: [{ ...image, kind: 'audio/ogg', url: 'https://example.com/voice.ogg' }],
    });
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('audio')).toBeNull();
    const audio = fixture.debugElement.query(By.directive(VoicePlayer)).componentInstance as VoicePlayer;
    expect(audio.src()).toBe('https://example.com/voice.ogg');
    fixture.componentRef.setInput('staticPreview', true);
    fixture.detectChanges();
    expect(element.querySelector('app-voice-player')).toBeNull();
    expect(element.querySelector('.voice-preview')?.textContent?.trim()).toBe('[语音]');
  });

  function upload(url: string, kind = 'image/jpeg') {
    return {
      file: new File(['local'], '附件', { type: kind }),
      url,
      purpose: AttachmentUploadPurpose.media,
      state: signal<ReturnType<AttachmentUpload['state']>>({ status: UploadStatus.Processing }),
      retry: vi.fn<AttachmentUpload['retry']>(),
    } satisfies Pick<AttachmentUpload, 'file' | 'url' | 'purpose' | 'state' | 'retry'>;
  }

  it.each([
    [MessageType.text, 'image/jpeg'],
    [MessageType.text, 'video/mp4'],
    [MessageType.audio, 'audio/ogg'],
    [MessageType.file, 'application/pdf'],
    [MessageType.file, 'image/jpeg'],
    [MessageType.file, 'video/mp4'],
  ])('opens the upload error instead of previewing or downloading failed %s / %s', async (messageType, kind) => {
    const local = upload('blob:failed', kind);
    local.state.set({
      status: UploadStatus.Failed,
      progress: 0,
      error: {
        code: UploadErrorCode.TooLarge,
        stage: UploadStage.Signing,
        canRetry: false,
        autoRetry: false,
        maxSizeMiB: 50,
      },
    });
    const fixture = await render({
      messageType,
      attachments: [{ kind, url: local.url, fileName: local.file.name, size: 5 }],
    });
    fixture.componentRef.setInput('uploads', [local]);
    fixture.detectChanges();
    const removed = deferred<AttachmentUpload>();
    const remove = vi.fn(removed.resolve);
    fixture.componentInstance.removeUpload.subscribe(remove);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const click = vi.fn();
    const presented = deferred<void>();
    const dismissed = deferred<{ role: string }>();
    const create = vi.spyOn(TestBed.inject(AlertController), 'create').mockResolvedValue({
      present: presented.resolve,
      onDidDismiss: () => dismissed.promise,
    } as unknown as HTMLIonAlertElement);
    fixture.nativeElement.addEventListener('click', click);
    fixture.nativeElement.querySelector('.upload-failure').click();
    await presented.promise;
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: '文件过大。' }));
    expect(click).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    dismissed.resolve({ role: 'destructive' });
    await removed.promise;
    expect(remove).toHaveBeenCalledExactlyOnceWith(local);
    fixture.destroy();
  });

  it('folds files after three, keeps expansion on refresh and resets it for a different message', async () => {
    const attachments = Array.from({ length: 5 }, (_, i) => ({
      ...image,
      id: encodeId(String(200 + i)),
      url: '/' + i + '.jpg',
      fileName: i + '.jpg',
    }));
    const message = { ...testMessage, messageType: MessageType.file, attachments };
    const fixture = await render(message);
    const element: HTMLElement = fixture.nativeElement;
    const names = () =>
      Array.from(element.querySelectorAll('.file-frame:not([hidden]) .file-name'), (node) => node.textContent);
    const toggle = () => {
      element.querySelector<HTMLButtonElement>('.file-toggle')!.click();
      fixture.detectChanges();
    };
    const first = element.querySelector('.file-frame');
    expect(element.querySelectorAll('.file-frame')).toHaveLength(3);
    expect(names()).toEqual(['0.jpg', '1.jpg', '2.jpg']);
    expect(element.textContent).toContain('展开其余 2 个文件');
    toggle();
    fixture.componentRef.setInput('message', { ...message, attachments: [...attachments] });
    fixture.detectChanges();
    expect(names()).toEqual(attachments.map((item) => item.fileName));
    expect(element.textContent).toContain('收起文件');
    toggle();
    expect(names()).toHaveLength(3);
    expect(element.querySelector('.file-frame')).toBe(first);
    toggle();
    fixture.componentRef.setInput('message', { ...message, id: encodeId('123456'), clientGeneratedId: 'different' });
    fixture.detectChanges();
    expect(names()).toHaveLength(3);
    fixture.componentRef.setInput('staticPreview', true);
    fixture.detectChanges();
    expect(names()).toHaveLength(5);
    expect(element.querySelector('.file-toggle')).toBeNull();
    fixture.componentRef.setInput('staticPreview', false);
    fixture.componentRef.setInput('message', { ...message, attachments: attachments.slice(0, 3) });
    fixture.detectChanges();
    expect(element.querySelector('.file-toggle')).toBeNull();
  });

  it('keeps a loading PDF and undocked audio alive across folds until their message is removed', async () => {
    const { play, pause } = mockFileAudio();
    const { tab, finished } = mockPdfTab();
    const fetch = vi.fn(
      (_url: string, { signal }: RequestInit) =>
        new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))),
    );
    vi.stubGlobal('fetch', fetch);
    const attachments = ['text/plain', 'text/plain', 'text/plain', 'application/pdf', 'audio/mpeg'].map((kind, i) => ({
      ...image,
      id: encodeId(String(300 + i)),
      url: '/files/' + i,
      kind,
    }));
    const fixture = await render({ messageType: MessageType.file, attachments });
    fixture.componentRef.setInput('dockEnabled', false);
    const element: HTMLElement = fixture.nativeElement;
    const toggle = () => {
      element.querySelector<HTMLButtonElement>('.file-toggle')!.click();
      fixture.detectChanges();
    };
    toggle();
    element.querySelectorAll<HTMLElement>('.file-open')[3].click();
    const player = element.querySelector<HTMLElement>('app-file-audio')!;
    player.querySelector<HTMLElement>('ion-button')!.click();
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    const signal = fetch.mock.calls[0][1].signal!;
    toggle();
    await fixture.whenStable();
    expect(element.querySelectorAll('.file-frame[hidden]')).toHaveLength(2);
    expect(signal.aborted).toBe(false);
    expect(tab.close).not.toHaveBeenCalled();
    expect(pause.mock.contexts).not.toContain(audio);
    toggle();
    expect(element.querySelector('app-file-audio')).toBe(player);
    expect(fetch).toHaveBeenCalledOnce();
    fixture.destroy();
    expect(signal.aborted).toBe(true);
    expect(pause.mock.contexts).toContain(audio);
    await finished;
    expect(tab.close).toHaveBeenCalledOnce();
  });

  it('keeps files expanded when the server confirms the same local message', async () => {
    const attachments = Array.from({ length: 5 }, (_, i) => ({
      kind: 'text/plain',
      url: 'blob:' + i,
      fileName: i + '.txt',
      size: 5,
    }));
    const fixture = await render({
      id: undefined,
      clientGeneratedId: testMessage.clientGeneratedId,
      messageType: MessageType.file,
      attachments,
    });
    const element: HTMLElement = fixture.nativeElement;
    element.querySelector<HTMLButtonElement>('.file-toggle')!.click();
    fixture.detectChanges();
    expect(element.querySelectorAll('.file-frame')).toHaveLength(5);
    fixture.componentRef.setInput('message', {
      ...testMessage,
      messageType: MessageType.file,
      attachments: attachments.map((item, i) => ({ ...item, url: '/files/' + i, id: encodeId(String(i + 5)) })),
    });
    fixture.detectChanges();
    expect(element.querySelectorAll('.file-frame')).toHaveLength(5);
  });

  it('shows pending and failed uploads on the file toggle until the failed item is visible', async () => {
    const local = upload('blob:last', 'application/pdf');
    const fixture = await render({
      messageType: MessageType.file,
      attachments: Array.from({ length: 4 }, (_, i) => ({
        kind: 'application/pdf',
        url: i === 3 ? local.url : 'blob:' + i,
        fileName: i + '.pdf',
        size: 10,
      })),
    });
    fixture.componentRef.setInput('uploads', [local]);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const toggle = element.querySelector<HTMLButtonElement>('.file-toggle')!;
    expect(toggle.querySelector('ion-spinner')).not.toBeNull();
    local.state.set({
      status: UploadStatus.Failed,
      progress: 0,
      error: {
        code: UploadErrorCode.TooLarge,
        stage: UploadStage.Signing,
        canRetry: false,
        autoRetry: false,
        maxSizeMiB: 50,
      },
    });
    fixture.detectChanges();
    expect(toggle.querySelector('ion-spinner')).toBeNull();
    expect(toggle.querySelector('ion-icon[color="danger"]')).not.toBeNull();
    toggle.click();
    fixture.detectChanges();
    expect(toggle.querySelector('ion-icon[color="danger"]')).toBeNull();
    expect(element.querySelector('.file-frame .upload-failure')).not.toBeNull();
    toggle.click();
    fixture.detectChanges();
    expect(toggle.querySelector('ion-icon[color="danger"]')).not.toBeNull();
  });

  it('provides an attachment picker for failures beyond the nine visible album tiles', async () => {
    const open = vi.spyOn(IonModal.prototype, 'isOpen', 'set').mockImplementation(() => {});
    const uploads = Array.from({ length: 12 }, (_, index) => upload(`blob:photo-${index}`));
    uploads[11].state.set({
      status: UploadStatus.Failed,
      progress: 0,
      error: {
        code: UploadErrorCode.TooLarge,
        stage: UploadStage.Signing,
        canRetry: false,
        autoRetry: false,
        maxSizeMiB: 50,
      },
    });
    const fixture = await render({
      attachments: uploads.map((local) => ({ kind: 'image/jpeg', url: local.url, fileName: local.file.name, size: 5 })),
    });
    fixture.componentRef.setInput('uploads', uploads);
    fixture.detectChanges();
    const more = fixture.nativeElement.querySelector('.album-more');
    expect(more.querySelector('ion-icon')).not.toBeNull();
    more.click();
    fixture.detectChanges();
    expect(open).toHaveBeenCalledWith(true);
    expect(fixture.componentInstance['items']()).toHaveLength(12);
    fixture.destroy();
  });

  it.each([
    [MessageType.text, 'image/jpeg', '.media-frame', 'img'],
    [MessageType.text, 'video/mp4', '.media-frame', 'video'],
    [MessageType.audio, 'audio/ogg', '.audio-frame', 'app-voice-player'],
    [MessageType.file, 'application/pdf', '.file', 'a'],
  ])(
    'reacts to upload signals on each %s / %s attachment and preserves its blob preview',
    async (type, kind, frame, media) => {
      const local = upload('blob:local-preview', kind);
      const fixture = await render({
        messageType: type,
        attachments: [{ kind, url: local.url, fileName: local.file.name, size: local.file.size }],
      });
      fixture.componentRef.setInput('uploads', [local]);
      fixture.detectChanges();
      const element: HTMLElement = fixture.nativeElement;
      const node = element.querySelector(media)!;
      const attribute = media === 'a' ? 'href' : 'src';
      expect(
        media === 'app-voice-player'
          ? (fixture.debugElement.query(By.directive(VoicePlayer)).componentInstance as VoicePlayer).src()
          : node.getAttribute(attribute),
      ).toBe(local.url);
      expect(element.querySelectorAll(`${frame} app-upload-progress`)).toHaveLength(1);
      const ring = element.querySelector(`${frame} app-upload-progress`)!;
      expect(ring.querySelector('ion-spinner')).not.toBeNull();
      expect(ring.querySelector('.progress')).toBeNull();
      expect(element.textContent).not.toMatch(/加载中|上传中|处理中/);
      let processingIcon: string | undefined;
      if (kind === 'video/mp4') {
        local.state.set({ status: UploadStatus.Processing, progress: 0.6 });
        await fixture.whenStable();
        expect(element.querySelector(`${frame} app-upload-progress`)).toBe(ring);
        expect(ring.querySelector('.progress')?.getAttribute('stroke-dashoffset')).toBe('40');
        processingIcon = ring.querySelector('ion-icon')?.icon as string;
        expect(processingIcon).toBeTruthy();
        local.state.set({ status: UploadStatus.Uploading });
        await fixture.whenStable();
        expect(ring.querySelector('.progress')).toBeNull();
        expect(ring.querySelector('ion-spinner')).not.toBeNull();
      }
      local.state.set({ status: UploadStatus.Uploading, progress: 0.4, width: 600, height: 1200 });
      await fixture.whenStable();
      expect(element.querySelector(`${frame} app-upload-progress`)).toBe(ring);
      expect(ring.querySelector('.progress')?.getAttribute('stroke-dashoffset')).toBe('60');
      if (processingIcon) expect(ring.querySelector('ion-icon')?.icon).not.toBe(processingIcon);
      expect(element.querySelector(media)).toBe(node);
      if (frame === '.media-frame') {
        expect(element.style.getPropertyValue('--media-ratio')).toBe('0.5');
      }
      local.state.set({ status: UploadStatus.Uploading, progress: 1 });
      await fixture.whenStable();
      expect(element.querySelector(`${frame} app-upload-progress`)).toBe(ring);
      expect(ring.querySelector('ion-spinner.inner')).not.toBeNull();
      local.state.set({ status: UploadStatus.Failed, progress: 1 });
      await fixture.whenStable();
      expect(element.querySelector('app-upload-progress')).toBeNull();
      expect(
        media === 'app-voice-player'
          ? (fixture.debugElement.query(By.directive(VoicePlayer)).componentInstance as VoicePlayer).src()
          : node.getAttribute(attribute),
      ).toBe(local.url);
      local.state.set({ status: UploadStatus.Uploading, progress: 0 });
      await fixture.whenStable();
      expect(element.querySelector(`${frame} app-upload-progress`)).not.toBeNull();
      local.state.set({ status: UploadStatus.Ready, progress: 1, id: image.id });
      await fixture.whenStable();
      expect(element.querySelector('app-upload-progress')).toBeNull();
      expect(
        media === 'app-voice-player'
          ? (fixture.debugElement.query(By.directive(VoicePlayer)).componentInstance as VoicePlayer).src()
          : node.getAttribute(attribute),
      ).toBe(local.url);
      expect(local.retry).not.toHaveBeenCalled();
    },
  );

  it('matches multiple ID-less uploads by URL and does not clear media errors on progress', async () => {
    const first = upload('blob:first');
    const second = upload('blob:second');
    const fixture = await render({
      attachments: [first, second].map((item) => ({
        kind: item.file.type,
        url: item.url,
        fileName: item.file.name,
        size: item.file.size,
      })),
    });
    fixture.componentRef.setInput('uploads', [second, first]);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const frames = element.querySelectorAll('.media-frame');
    frames[0].querySelector('img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    first.state.set({ status: UploadStatus.Ready, progress: 1, id: image.id });
    second.state.set({ status: UploadStatus.Uploading, progress: 0.6 });
    await fixture.whenStable();
    expect(frames[0].querySelector('app-upload-progress')).toBeNull();
    expect(frames[0].querySelector('.media-error')).not.toBeNull();
    expect(frames[0].querySelector('.media-error a')?.getAttribute('href')).toBe(first.url);
    expect(frames[1].querySelector('app-upload-progress')).not.toBeNull();
    expect(frames[1].querySelector('img')?.getAttribute('src')).toBe(second.url);
  });

  it('opens the selected local image in an ID-less album using its URL', async () => {
    const fixture = await render({
      attachments: ['blob:first', 'blob:second'].map((url) => ({ kind: 'image/jpeg', url, fileName: '图片', size: 5 })),
    });
    const create = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const links = fixture.nativeElement.querySelectorAll('.media-frame a') as NodeListOf<HTMLAnchorElement>;
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    links[1].dispatchEvent(event);
    await fixture.whenStable();
    expect(event.defaultPrevented).toBe(true);
    expect(create).toHaveBeenCalledWith(
      ['/media'],
      expect.objectContaining({
        state: expect.objectContaining({
          media: [expect.objectContaining({ url: 'blob:first' }), expect.objectContaining({ url: 'blob:second' })],
          initial: 1,
        }),
      }),
    );
    create.mockRestore();
  });

  it('opens a video with all images and videos from its message, excluding files', async () => {
    const fixture = await render({
      attachments: [
        image,
        { ...image, id: encodeId('9007199254741103'), url: 'https://example.com/clip.mp4', kind: 'video/mp4' },
        { ...image, id: encodeId('9007199254741105'), kind: 'application/pdf' },
      ],
    });
    const create = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture.nativeElement.querySelector('.video-open').click();
    await fixture.whenStable();
    expect(create).toHaveBeenCalledWith(
      ['/media'],
      expect.objectContaining({
        state: expect.objectContaining({
          media: [
            expect.objectContaining({ kind: MediaKind.Image }),
            expect.objectContaining({ kind: MediaKind.Video }),
          ],
          initial: 1,
        }),
      }),
    );
    create.mockRestore();
  });

  it.each([
    [MessageType.text, 'image/jpeg', 'img'],
    [MessageType.text, 'video/mp4', 'video'],
  ])('offers the original blob URL when a local %s / %s preview fails', async (type, kind, media) => {
    const fixture = await render({
      messageType: type,
      attachments: [{ kind, url: 'blob:failed-preview', fileName: '附件', size: 5 }],
    });
    const element: HTMLElement = fixture.nativeElement;
    element.querySelector(media)!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    const link = element.querySelector<HTMLAnchorElement>('.media-error a')!;
    expect(link.getAttribute('href')).toBe('blob:failed-preview');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener');
  });
});
