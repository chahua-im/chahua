import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { getPlatforms } from '@ionic/angular';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { vi } from 'vitest';
import { GroupKind } from '../../../generated/models';
import { encodeId } from '../../api/snowflake-id';
import { ChatStore } from '../../chats/chat-store';
import { SessionStore } from '../../session/session-store';
import { provideChahuaBaseUrl } from '../../../generated/endpoints/chahua.base-url';
import { AttachmentDownloads, AttachmentDownloadUrl, injectIOSDownloads } from './attachment-download';
import { MediaKind } from './media-kind';
import { DownloadBar } from './download-bar';

const video = { url: 'https://media.invalid/clip.mp4', fileName: '短片.mp4', kind: MediaKind.Video };
const response = () => new Response('clip', { headers: { 'Content-Type': 'video/mp4' } });

describe('AttachmentDownloads', () => {
  const user = signal<{ uid: number } | undefined>(undefined);
  const share = vi.fn<(data: ShareData) => Promise<void>>();
  const canShare = vi.fn();
  const fetchFile = vi.fn<typeof fetch>();
  const activation = { isActive: true };
  const platforms = getPlatforms();
  const original = [...platforms];
  let queue: AttachmentDownloads;

  beforeEach(() => {
    platforms.splice(0, platforms.length, 'ios', 'pwa');
    user.set({ uid: 1 });
    activation.isActive = true;
    share.mockReset().mockResolvedValue(undefined);
    canShare.mockReset().mockReturnValue(true);
    fetchFile.mockReset().mockImplementation(async () => response());
    // Response.blob() returns a Node Blob, which jsdom's File would stringify.
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('File', NodeFile);
    vi.stubGlobal('navigator', { share, canShare, userActivation: activation, userAgent: 'iPhone' });
    vi.stubGlobal('fetch', fetchFile);
    TestBed.configureTestingModule({
      providers: [
        { provide: SessionStore, useValue: { user } },
        { provide: ChatStore, useValue: { get: vi.fn() } },
      ],
    });
    queue = TestBed.inject(AttachmentDownloads);
    TestBed.tick();
  });

  afterEach(() => {
    platforms.splice(0, platforms.length, ...original);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const click = () => new MouseEvent('click', { cancelable: true });

  function stream() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (value) => {
        controller = value;
      },
    });
    fetchFile.mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'video/mp4' } }));
    const push = (size = 2) => controller.enqueue(new Uint8Array(size));
    return {
      push,
      fail: () => controller.error(new TypeError('offline')),
      finish: (size = 2) => {
        push(size);
        controller.close();
      },
    };
  }

  it.each([video, { ...video, url: '/local.mp4', kind: 'video/mp4' }])(
    'hands $url to the native sheet without navigating or creating a download URL',
    async (source) => {
      const link = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const event = new MouseEvent('click', { cancelable: true });
      expect(fetchFile).not.toHaveBeenCalled();
      await queue.start(event, source);
      expect(event.defaultPrevented).toBe(true);
      expect(fetchFile).toHaveBeenCalledExactlyOnceWith(source.url, {
        credentials: 'omit',
        signal: expect.any(AbortSignal),
      });
      const data = share.mock.calls[0][0];
      expect(data).toEqual({ files: [expect.objectContaining({ name: video.fileName, type: 'video/mp4' })] });
      expect(canShare).toHaveBeenCalledExactlyOnceWith(data);
      expect(link).not.toHaveBeenCalled();
      expect(queue.tasks()).toHaveLength(0);
    },
  );

  it('keeps progress after leaving the source and saves with a new tap without another request', async () => {
    const fixture = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = fixture.nativeElement;
    const { push, finish } = stream();
    vi.useFakeTimers();
    let current = true;
    const request = queue.start(click(), { ...video, size: 4 }, undefined, () => current);
    await queue.start(click(), video);
    push();
    expect(queue.tasks()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    fixture.detectChanges();
    expect(root.querySelector('.transfer .bytes')?.textContent?.trim()).toBe('2 B / 4 B');
    expect(root.textContent).toContain('50%');
    root.querySelector<HTMLButtonElement>('.fold')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.compact .percent')?.textContent).toBe('50%');
    expect(root.querySelector('.compact .bytes')?.textContent?.trim()).toBe('2 B / 4 B');
    expect(root.querySelector('.compact app-downloading-icon')).not.toBeNull();
    expect(root.querySelector('.transfer')).toBeNull();
    current = false;
    finish();
    await request;
    fixture.detectChanges();
    expect(share).not.toHaveBeenCalled();
    expect(root.textContent).toContain('视频已就绪');
    expect(root.querySelector('.bytes')).toBeNull();
    const save = root.querySelector<HTMLElement>('.transfer ion-button')!;
    expect(save.textContent).toContain('保存');
    save.click();
    save.click();
    expect(share).toHaveBeenCalledOnce();
    await fixture.whenStable();
    expect(queue.tasks()).toHaveLength(0);
    expect(fetchFile).toHaveBeenCalledOnce();
  });

  it('updates the downloaded size between percentage changes and drops an unreliable total', async () => {
    vi.useFakeTimers();
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    const body = stream();
    const request = queue.start(click(), { ...video, size: 2 * 1024 ** 2 });
    body.push(1024);
    await vi.advanceTimersByTimeAsync(2000);
    panel.detectChanges();
    const bytes = root.querySelector('.transfer .bytes')!;
    expect(bytes.textContent?.trim()).toBe('1.0 KB / 2.0 MB');
    expect(root.querySelector('.percent')?.textContent).toBe('0%');
    body.push(512);
    await vi.advanceTimersByTimeAsync(0);
    panel.detectChanges();
    expect(bytes.textContent?.trim()).toBe('1.5 KB / 2.0 MB');
    expect(root.querySelector('.percent')?.textContent).toBe('0%');
    body.push(1024 ** 2);
    await vi.advanceTimersByTimeAsync(0);
    panel.detectChanges();
    expect(bytes.textContent?.trim()).toBe('1.0 MB / 2.0 MB');
    expect(root.querySelector('.percent')?.textContent).toBe('50%');
    body.push(1024 ** 2);
    await vi.advanceTimersByTimeAsync(0);
    panel.detectChanges();
    expect(bytes.textContent?.trim()).toBe('已下载 2.0 MB');
    expect(root.querySelector('.percent, ion-progress-bar')).toBeNull();
    body.finish();
    await request;
  });

  it('waits for the next tap after activation expires and allows dismissing the file', async () => {
    activation.isActive = false;
    await queue.start(click(), video);
    const task = queue.tasks()[0];
    expect(task.file()?.name).toBe(video.fileName);
    expect(share).not.toHaveBeenCalled();
    queue.cancel(task);
    expect(task.file()).toBeUndefined();
    expect(queue.tasks()).toHaveLength(0);
  });

  it.each(['pointerdown', 'keydown', 'visibilitychange'])('does not reuse a new gesture after %s', async (event) => {
    const { finish } = stream();
    const request = queue.start(click(), video);
    if (event === 'visibilitychange') document.dispatchEvent(new Event(event));
    else {
      const toggle = document.createElement('button');
      toggle.addEventListener(event, (press) => press.stopPropagation());
      document.body.append(toggle);
      toggle.dispatchEvent(
        event === 'keydown'
          ? new KeyboardEvent(event, { key: 'Tab', bubbles: true })
          : new PointerEvent(event, { bubbles: true }),
      );
      toggle.remove();
    }
    finish();
    await request;
    expect(share).not.toHaveBeenCalled();
    expect(queue.tasks()[0].file()).toBeInstanceOf(File);
  });

  it('uses the browser for unsupported non-video files but never navigates to a video file card', async () => {
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:archive');
    canShare.mockReturnValue(false);
    await queue.start(click(), { url: '/archive.zip', kind: MediaKind.File, fileName: 'archive.zip' });
    expect(anchor.mock.instances[0]).toMatchObject({ download: 'archive.zip', href: 'blob:archive' });
    await queue.start(click(), { ...video, kind: MediaKind.File, previewKind: MediaKind.Video });
    expect(queue.notice()).toBe('messages.media.saveInSafari');
    expect(anchor).toHaveBeenCalledOnce();
    expect(queue.tasks()).toHaveLength(0);
    expect(share).not.toHaveBeenCalled();
  });

  it('shows the Safari hint without reading the video if sharing is unavailable', async () => {
    vi.stubGlobal('navigator', { userAgent: 'iPhone' });
    await queue.start(click(), video);
    expect(queue.notice()).toBe('messages.media.saveInSafari');
    expect(queue.tasks()).toHaveLength(0);
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it('retains the exact file on NotAllowedError and leaves silently on share cancellation', async () => {
    share
      .mockRejectedValueOnce(new DOMException('', 'NotAllowedError'))
      .mockRejectedValueOnce(new DOMException('', 'AbortError'));
    await queue.start(click(), video);
    const task = queue.tasks()[0];
    expect(task.file()).toBe(share.mock.calls[0][0].files![0]);
    const saving = queue.save(task);
    expect(share.mock.calls[1][0].files![0]).toBe(share.mock.calls[0][0].files![0]);
    await saving;
    expect(queue.tasks()).toHaveLength(0);
    expect(queue.notice()).toBeUndefined();
    expect(fetchFile).toHaveBeenCalledOnce();
  });

  it('retries saving the prepared file after a failed share without reading it again', async () => {
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    share.mockRejectedValueOnce(new DOMException('Transfer failed', 'DataError'));
    await queue.start(click(), video);
    panel.detectChanges();
    expect(root.textContent).toContain('保存失败');
    const retry = root.querySelector('ion-button')!;
    expect(retry.textContent).toContain('重试保存');
    retry.click();
    await panel.whenStable();
    expect(share).toHaveBeenCalledTimes(2);
    expect(share.mock.calls[1][0].files![0]).toBe(share.mock.calls[0][0].files![0]);
    expect(fetchFile).toHaveBeenCalledOnce();
    expect(queue.tasks()).toHaveLength(0);
  });

  it('shows the source of duplicate names only while both files are visible', async () => {
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    const chatId = encodeId('11');
    vi.mocked(TestBed.inject(ChatStore).get).mockImplementation((id) => ({
      kind: GroupKind.group,
      name: id === chatId ? '旅行群' : '摄影群',
    }));
    activation.isActive = false;
    const origin = { chatId, sender: '小周', createdAt: '2026-05-06T08:30:00Z' };
    await queue.start(click(), video, origin);
    await queue.start(click(), { ...video, url: '/second.mp4' }, { ...origin, chatId: encodeId('12') });
    panel.detectChanges();
    const labels = root.querySelectorAll('.source');
    expect(labels[0].textContent).toContain('旅行群 · 小周');
    expect(labels[1].textContent).toContain('摄影群 · 小周');
    queue.cancel(queue.tasks()[0]);
    panel.detectChanges();
    expect(root.querySelector('.source')).toBeNull();
  });

  it('moves the animation and source label to a forwarded copy only when it starts a retry', async () => {
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    const original = { messageId: encodeId('101'), sender: '小周', createdAt: '2026-05-06T08:30:00Z' };
    const copy = { ...original, messageId: encodeId('102'), sender: '苏禾' };
    activation.isActive = false;
    fetchFile.mockRejectedValueOnce(new TypeError('offline'));
    await queue.start(click(), video, original);
    await queue.start(click(), { ...video, url: '/second.mp4' });
    panel.detectChanges();
    expect(root.querySelector('.source')?.textContent).toContain('小周');

    const { fail } = stream();
    const request = queue.start(click(), video, copy);
    await queue.start(click(), video, original);
    panel.detectChanges();
    expect(queue.isPending(video.url, copy.messageId)).toBe(true);
    expect(queue.isPending(video.url, original.messageId)).toBe(false);
    expect(root.querySelector('.source')?.textContent).toContain('苏禾');
    expect(fetchFile).toHaveBeenCalledTimes(3);
    fail();
    await request;

    const retry = queue.retry(queue.tasks()[0]);
    expect(queue.isPending(video.url, copy.messageId)).toBe(true);
    await retry;
  });

  it('aborts just the cancelled transfer and ignores late data', async () => {
    vi.useFakeTimers();
    const { finish } = stream();
    const request = queue.start(click(), video);
    vi.advanceTimersByTime(2000);
    const first = queue.tasks()[0];
    const other = queue.start(click(), { ...video, url: '/another.mp4' });
    queue.cancel(first);
    expect(fetchFile.mock.calls[0][1]?.signal?.aborted).toBe(true);
    finish();
    await Promise.all([request, other]);
    expect(share).toHaveBeenCalledOnce();
    expect(queue.notice()).toBeUndefined();
    expect(queue.tasks()).toHaveLength(0);
  });

  it('releases ready files and cancels open requests across account changes', async () => {
    activation.isActive = false;
    await queue.start(click(), video);
    const ready = queue.tasks()[0];
    const { finish } = stream();
    const request = queue.start(click(), { ...video, url: '/another.mp4' });
    const other = stream();
    const second = queue.start(click(), { ...video, url: '/second.mp4' });
    const waiting = queue.start(click(), { ...video, url: '/waiting.mp4' });
    user.set({ uid: 2 });
    TestBed.tick();
    expect(queue.tasks()).toHaveLength(0);
    expect(ready.file()).toBeUndefined();
    expect(fetchFile.mock.calls[1][1]?.signal?.aborted).toBe(true);
    activation.isActive = true;
    finish();
    other.finish();
    await Promise.all([request, second, waiting]);
    expect(fetchFile).toHaveBeenCalledTimes(3);
    expect(share).not.toHaveBeenCalled();
  });

  it('starts two transfers, cancels a queued copy and fills the free slot in click order', async () => {
    vi.useFakeTimers();
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    const first = stream();
    const second = stream();
    const fourth = stream();
    const files = [1, 2, 3, 4].map((n) => ({ ...video, url: `/${n}.mp4`, size: 4 }));
    const requests = files.map((file) => queue.start(click(), file));
    await queue.start(click(), files[2]);
    expect(fetchFile.mock.calls.map(([url]) => url)).toEqual(['/1.mp4', '/2.mp4']);
    expect(queue.isPending('/3.mp4')).toBe(true);
    first.push();
    second.push();
    await vi.advanceTimersByTimeAsync(2000);
    panel.detectChanges();
    expect(root.querySelector('.compact .percent')?.textContent).toBe('25%');
    expect(root.querySelector('.compact .bytes')?.textContent?.trim()).toBe('4 B / 16 B');
    root.querySelector<HTMLButtonElement>('.heading')!.click();
    panel.detectChanges();
    const rows = root.querySelectorAll<HTMLElement>('.transfer');
    expect(rows[2].textContent).toContain('排队中');
    expect(rows[2].textContent).toContain('4 B');
    expect(rows[2].querySelector('app-downloading-icon, .percent, ion-progress-bar')).toBeNull();
    rows[2].querySelector('ion-button')!.click();
    await requests[2];
    expect(queue.isPending('/3.mp4')).toBe(false);
    expect(fetchFile).toHaveBeenCalledTimes(2);
    document.dispatchEvent(new Event('visibilitychange'));
    queue.cancel(queue.tasks()[0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchFile.mock.calls.map(([url]) => url)).toEqual(['/1.mp4', '/2.mp4', '/4.mp4']);
    panel.detectChanges();
    expect(root.textContent).not.toContain('排队中');
    first.finish();
    second.finish();
    fourth.finish(4);
    await Promise.all(requests);
    expect(share).not.toHaveBeenCalled();
    expect(queue.tasks().map((task) => task.file()?.size)).toEqual([4, 4]);
  });

  it('puts retries behind earlier requests and releases slots before the share sheet closes', async () => {
    vi.useFakeTimers();
    const first = stream();
    const second = stream();
    const third = stream();
    const fourth = stream();
    const retry = stream();
    const requests = [1, 2, 3, 4].map((n) => queue.start(click(), { ...video, url: `/${n}.mp4` }));
    first.fail();
    await requests[0];
    const failed = queue.tasks()[0];
    expect(failed.failed()).toBe(true);
    const last = queue.retry(failed);
    expect(failed.queued()).toBe(true);
    expect(fetchFile).toHaveBeenCalledTimes(3);
    let close!: () => void;
    share.mockImplementationOnce(() => new Promise<void>((resolve) => (close = resolve)));
    second.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(share).toHaveBeenCalledOnce();
    expect(fetchFile.mock.calls.map(([url]) => url)).toEqual(['/1.mp4', '/2.mp4', '/3.mp4', '/4.mp4']);
    third.finish();
    await requests[2];
    expect(fetchFile.mock.calls.at(-1)?.[0]).toBe('/1.mp4');
    fourth.finish();
    retry.finish();
    await Promise.all([requests[3], last]);
    close();
    await requests[1];
    expect(share).toHaveBeenCalledOnce();
    expect(queue.tasks()).toHaveLength(3);
  });

  it('allows retry on transfer failure and gives Safari instructions for an unsupported file', async () => {
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    fetchFile.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await queue.start(click(), video);
    expect(queue.tasks()[0].failed()).toBe(true);
    canShare.mockReturnValue(false);
    await queue.start(click(), video);
    expect(queue.notice()).toBe('messages.media.saveInSafari');
    expect(queue.tasks()).toHaveLength(0);
    expect(anchor).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  });

  it('summarizes concurrent transfers by bytes and keeps the last file visible after a cancellation', async () => {
    vi.useFakeTimers();
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    const first = stream();
    const second = stream();
    const one = queue.start(click(), { ...video, size: 4 });
    const two = queue.start(click(), { ...video, fileName: 'second.mp4', url: '/second.mp4', size: 12 });
    first.push();
    second.push();
    await vi.advanceTimersByTimeAsync(2000);
    panel.detectChanges();
    const heading = root.querySelector<HTMLButtonElement>('.heading')!;
    expect(heading.title).toBe('正在准备 2 个文件');
    expect(heading.querySelector('strong')?.textContent).toBe('2');
    expect(heading.querySelector('.percent')?.textContent).toBe('25%');
    expect(heading.querySelector('.bytes')?.textContent?.trim()).toBe('4 B / 16 B');
    expect(root.querySelector('.transfer')).toBeNull();
    heading.click();
    panel.detectChanges();
    expect(heading.textContent).toContain('文件任务 · 2');
    const rows = root.querySelectorAll<HTMLElement>('.transfer');
    expect(rows[0].textContent).toContain('50%');
    expect(rows[0].querySelector('.bytes')?.textContent?.trim()).toBe('2 B / 4 B');
    expect(rows[1].textContent).toContain('16%');
    expect(rows[1].querySelector('.bytes')?.textContent?.trim()).toBe('2 B / 12 B');
    rows[1].querySelector('ion-button')!.click();
    panel.detectChanges();
    expect(root.querySelector('.heading')).toBeNull();
    expect(root.querySelector('.transfer')?.textContent).toContain(video.fileName);
    first.finish();
    second.finish();
    await Promise.all([one, two]);
    panel.detectChanges();
    expect(root.querySelector('section')).toBeNull();
  });

  it('keeps completed bytes in the batch until the last transfer ends', async () => {
    vi.useFakeTimers();
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    const transfers = [99, 10, 10].map((received, index) => {
      const body = stream();
      const request = queue.start(click(), { ...video, url: `/${index}.mp4`, size: 100 });
      body.push(received);
      return { body, request };
    });
    await vi.advanceTimersByTimeAsync(2000);
    panel.detectChanges();
    expect(root.querySelector('.compact .percent')?.textContent).toBe('36%');
    const [first, second, third] = transfers;
    first.body.finish(1);
    await first.request;
    await vi.advanceTimersByTimeAsync(0);
    panel.detectChanges();
    expect(queue.tasks()).toHaveLength(2);
    expect(root.querySelector('.compact .percent')?.textContent).toBe('40%');
    expect(root.querySelector('.compact .bytes')?.textContent?.trim()).toBe('120 B / 300 B');
    expect(queue.tasks()[0].progress()?.percent).toBe(10);

    second.body.fail();
    await second.request;
    expect(queue.completedBytes()).toBe(100);
    queue.cancel(queue.tasks()[1]);
    third.body.finish(90);
    await third.request;
    expect(queue.completedBytes()).toBe(0);

    const retry = stream();
    const request = queue.retry(queue.tasks()[0]);
    retry.push(10);
    await vi.advanceTimersByTimeAsync(2000);
    panel.detectChanges();
    root.querySelector<HTMLButtonElement>('.fold')!.click();
    panel.detectChanges();
    expect(root.querySelector('.compact .percent')?.textContent).toBe('10%');
    retry.finish(90);
    await request;
  });

  it('counts a prepared file once across a failed save and a successful retry', async () => {
    vi.useFakeTimers();
    activation.isActive = false;
    const slow = stream();
    const transfer = queue.start(click(), { ...video, size: 4 });
    slow.push();
    await vi.advanceTimersByTimeAsync(2000);
    await queue.start(click(), { ...video, url: '/ready.mp4' });
    const ready = queue.tasks()[1];
    expect(queue.completedBytes()).toBe(4);
    share.mockRejectedValueOnce(new DOMException('Transfer failed', 'DataError'));
    await queue.save(ready);
    await queue.save(ready);
    expect(queue.completedBytes()).toBe(4);
    slow.finish();
    await transfer;
    expect(queue.tasks()[0].file()).toBeDefined();
    expect(queue.completedBytes()).toBe(0);
  });

  it('keeps unknown totals indeterminate and reveals a file that needs a fresh save tap', async () => {
    vi.useFakeTimers();
    activation.isActive = false;
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    const first = stream();
    const second = stream();
    const one = queue.start(click(), { ...video, size: 4 });
    const two = queue.start(click(), { ...video, url: '/second.mp4' });
    first.push();
    second.push(1024);
    await vi.advanceTimersByTimeAsync(2000);
    panel.detectChanges();
    expect(root.querySelector<HTMLIonProgressBarElement>('.heading ion-progress-bar')?.type).toBe('indeterminate');
    expect(root.querySelector('.compact .bytes')?.textContent?.trim()).toBe('已下载 1.0 KB');
    expect(root.querySelector('.percent')).toBeNull();
    first.finish();
    await one;
    panel.detectChanges();
    expect(root.querySelector('.transfer')?.textContent).toContain('保存');
    expect(root.querySelector('.transfer .bytes')?.textContent?.trim()).toBe('已下载 1.0 KB');
    expect(root.querySelectorAll('.transfer')).toHaveLength(2);
    second.finish();
    await two;
  });

  it('keeps save and retry available together and retries only the failed download', async () => {
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    activation.isActive = false;
    await queue.start(click(), video);
    const report = { url: '/report.pdf', fileName: 'report.pdf', kind: MediaKind.Pdf };
    fetchFile.mockRejectedValueOnce(new TypeError('offline'));
    await queue.start(click(), report);
    panel.detectChanges();
    const heading = root.querySelector<HTMLButtonElement>('.heading')!;
    heading.click();
    panel.detectChanges();
    expect(root.querySelector('.transfer')).toBeNull();
    expect(heading.title).toBe('文件任务');
    expect(heading.querySelector('app-downloading-icon')).toBeNull();
    expect(heading.querySelector('strong')?.textContent).toBe('2');
    expect(heading.querySelector('ion-icon[color="danger"]')).not.toBeNull();
    heading.click();
    panel.detectChanges();
    const [ready, failed] = root.querySelectorAll<HTMLElement>('.transfer');
    expect(ready.textContent).toContain('保存');
    expect(failed.querySelector('.failed')?.textContent).toBe('失败');
    const retry = failed.querySelector('ion-button')!;
    expect(retry.textContent).toContain('重试');
    fetchFile.mockResolvedValueOnce(new Response('pdf', { headers: { 'content-type': 'application/pdf' } }));
    retry.click();
    retry.click();
    expect(queue.isPending(report.url)).toBe(true);
    expect(queue.isPending(video.url)).toBe(false);
    await vi.waitFor(() => expect(queue.tasks()[1].file()?.type).toBe('application/pdf'));
    expect(fetchFile.mock.calls.map(([url]) => url)).toEqual([video.url, report.url, report.url]);
    expect(queue.tasks()[0].file()?.name).toBe(video.fileName);
    expect(queue.collapsed()).toBe(false);
    expect(share).not.toHaveBeenCalled();
  });

  it('scrolls to a reselected or newly actionable task without following unrelated changes', async () => {
    vi.useFakeTimers();
    activation.isActive = false;
    const panel = TestBed.createComponent(DownloadBar);
    const root: HTMLElement = panel.nativeElement;
    const transfers = Array.from({ length: 6 }, (_, i) => {
      const { finish } = stream();
      const request = queue.start(click(), { ...video, url: `/${i}.mp4`, fileName: `${i}.mp4` });
      return { finish, request };
    });
    await vi.advanceTimersByTimeAsync(2000);
    panel.detectChanges();
    root.querySelector<HTMLButtonElement>('.heading')!.click();
    panel.detectChanges();
    const list = root.querySelector('.list')!;
    Object.defineProperties(list, { clientHeight: { value: 192 }, scrollHeight: { value: 288 } });
    const last = root.querySelectorAll<HTMLElement>('.transfer')[5];
    last.scrollIntoView = vi.fn();
    void queue.start(click(), { ...video, url: '/5.mp4' });
    panel.detectChanges();
    expect(last.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' });
    expect(fetchFile).toHaveBeenCalledTimes(2);
    vi.mocked(last.scrollIntoView).mockClear();
    for (const transfer of transfers.slice(0, 4)) {
      transfer.finish();
      await transfer.request;
    }
    expect(fetchFile).toHaveBeenCalledTimes(6);
    transfers[5].finish();
    await transfers[5].request;
    panel.detectChanges();
    expect(last.textContent).toContain('保存');
    expect(last.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' });
    queue.cancel(queue.tasks()[0]);
    panel.detectChanges();
    expect(last.scrollIntoView).toHaveBeenCalledOnce();
    transfers[4].finish();
    await Promise.all(transfers.map(({ request }) => request));
  });

  it('defers the panel, shows an indeterminate transfer and aborts it when cancelled', async () => {
    vi.useFakeTimers();
    const { finish } = stream();
    const request = queue.start(click(), video);
    vi.advanceTimersByTime(1999);
    expect(queue.isPending(video.url)).toBe(true);
    expect(queue.tasks()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    const panel = TestBed.createComponent(DownloadBar);
    panel.detectChanges();
    const root: HTMLElement = panel.nativeElement;
    expect(root.querySelector('.transfer app-downloading-icon')).not.toBeNull();
    root.querySelector<HTMLElement>('.transfer ion-button')!.click();
    expect(queue.tasks()).toHaveLength(0);
    expect(queue.isPending(video.url)).toBe(false);
    finish();
    await request;
    expect(share).not.toHaveBeenCalled();
  });

  it('does not queue two share sheets or discard the second file when sharing is busy', async () => {
    let done!: () => void;
    share.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          done = resolve;
        }),
    );
    const first = queue.start(click(), video);
    await vi.waitFor(() => expect(share).toHaveBeenCalledOnce());
    await queue.start(click(), { ...video, url: '/other.mp4' });
    expect(share).toHaveBeenCalledOnce();
    done();
    await first;
    expect(queue.tasks()).toHaveLength(1);
    await queue.save(queue.tasks()[0]);
    expect(share).toHaveBeenCalledTimes(2);
    expect(queue.tasks()).toHaveLength(0);
  });
});

describe('browser attachment downloads', () => {
  const platforms = getPlatforms();
  const original = [...platforms];
  afterEach(() => platforms.splice(0, platforms.length, ...original));

  it.each<ReturnType<typeof getPlatforms>>([['desktop'], ['android', 'pwa'], ['desktop', 'pwa'], ['ios']])(
    'leaves downloads to the browser on %s without instantiating the download queue',
    (...platform) => {
      platforms.splice(0, platforms.length, ...platform);
      const createQueue = vi.fn();
      TestBed.configureTestingModule({
        providers: [
          provideChahuaBaseUrl('https://api.example/_api/'),
          { provide: AttachmentDownloads, useFactory: createQueue },
        ],
      });
      expect(TestBed.runInInjectionContext(injectIOSDownloads)).toBeUndefined();
      expect(createQueue).not.toHaveBeenCalled();
      const pipe = TestBed.runInInjectionContext(() => new AttachmentDownloadUrl());
      const id = encodeId('9223372036854775807');
      const url = 'https://media.example/旧照片 + %25.jpg?a=1&b=2';
      const link = new URL(pipe.transform({ id, url }));
      expect(link.origin + link.pathname).toBe('https://api.example/_api/attachments/9223372036854775807/download');
      expect(link.searchParams.get('url')).toBe(url);
      expect(pipe.transform({ id, url: 'blob:local' })).toBe('blob:local');
      expect(pipe.transform({ url: '/avatar.jpg' })).toBe('/avatar.jpg');
    },
  );
});
