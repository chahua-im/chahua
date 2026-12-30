import { provideHttpClient } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { By } from '@angular/platform-browser';
import { AlertController, IonPopover, getPlatforms, type AlertButton, type AlertOptions } from '@ionic/angular';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { vi } from 'vitest';
import { provideChahuaBaseUrl } from '../../../generated/endpoints/chahua.base-url';
import {
  AttachmentUploadPurpose,
  GroupRole,
  SpeakingMode,
  SystemMessageKind,
  MessageType,
  type AttachmentResponse,
  type MemberResponse,
  type MentionInfo,
  type SnowflakeID,
  type StickerSummary,
} from '../../../generated/models';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { RpcErrorCode } from '../../api/rpc-error';
import { decodeId, encodeId } from '../../api/snowflake-id';
import { testChat, testMessage, testUser, wireChat } from '../../api/testing';
import { SessionStore } from '../../session/session-store';
import type { MessageContent } from '../message/message';
import { MediaKind } from '../message-attachments/media-kind';
import { AttachmentUploads, AttachmentUpload, UploadStatus } from '../upload';
import { UploadErrorCode } from '../upload-error';
import { UploadProgress } from '../upload-progress/upload-progress';
import { VoiceRecorder } from '../voice-recorder/voice-recorder';
import { MessageComposer, type Composition } from './message-composer';

interface FakeAlert {
  header?: string;
  subHeader?: string;
  message?: string;
  buttons?: (AlertButton | string)[];
  present: () => Promise<void>;
  dismiss: (data?: unknown, role?: string) => Promise<boolean>;
  remove: () => void;
  onDidDismiss: () => Promise<{ role?: string }>;
}

function fakeAlert(options: AlertOptions): FakeAlert {
  let close!: (detail: { role?: string }) => void;
  const dismissed = new Promise<{ role?: string }>((resolve) => (close = resolve));
  return {
    header: options.header,
    subHeader: options.subHeader,
    message: options.message as string | undefined,
    buttons: options.buttons,
    present: vi.fn(async () => {}),
    dismiss: vi.fn(async (_data?: unknown, role?: string) => {
      close({ role });
      return true;
    }),
    remove: vi.fn(),
    onDidDismiss: () => dismissed,
  };
}

function mockAlerts() {
  const created: FakeAlert[] = [];
  vi.spyOn(TestBed.inject(AlertController), 'create').mockImplementation(async (options) => {
    const alert = fakeAlert(options!);
    created.push(alert);
    return alert as unknown as HTMLIonAlertElement;
  });
  return created;
}

class FakeUpload {
  static requests: FakeUpload[] = [];
  status = 200;
  upload = {
    onprogress: undefined as
      ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | undefined,
  };
  onload?: () => void;
  onabort?: () => void;
  onloadend?: () => void;
  open = vi.fn();
  setRequestHeader = vi.fn();
  send = vi.fn();
  abort = vi.fn(() => {
    this.onabort?.();
    this.onloadend?.();
  });
  constructor() {
    FakeUpload.requests.push(this);
  }
  finish(status = 200) {
    this.status = status;
    this.onload?.();
    this.onloadend?.();
  }
}

describe('Message composer upload ownership', () => {
  let fixture: ComponentFixture<MessageComposer>;
  let composer: MessageComposer;
  let peer: RpcTestPeer;
  let queueUploads: AttachmentUpload[];
  let submitted = vi.fn<(composition: Composition) => void>();
  const existing: AttachmentResponse = {
    id: encodeId('90'),
    fileName: 'existing.gif',
    kind: 'image/gif',
    size: 5,
    url: 'https://media.invalid/existing',
  };

  const pendingMessage: MessageContent = {
    chatId: testMessage.chatId,
    sender: testMessage.sender,
    createdAt: testMessage.createdAt,
    messageType: MessageType.text,
    message: '待发消息',
    attachments: [],
  };

  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    queueUploads = [];
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideChahuaBaseUrl('/_api'), provideRpcTesting()],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    FakeUpload.requests = [];
    vi.stubGlobal('XMLHttpRequest', FakeUpload);
    vi.stubGlobal('File', NodeFile);
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        naturalWidth = 640;
        naturalHeight = 480;
        removeAttribute = vi.fn();
        decode = vi.fn().mockResolvedValue(undefined);
      },
    );
    let nextUrl = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:mock-${++nextUrl}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    fixture = TestBed.createComponent(MessageComposer);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    composer = fixture.componentInstance;
    composer.stickersChange.subscribe((open) => fixture.componentRef.setInput('stickersOpen', open));
    submitted = vi.fn();
    composer.submitted.subscribe(submitted);
  });
  afterEach(() => {
    try {
      fixture.destroy();
      for (const upload of queueUploads) upload.dispose();
      for (const [composition] of submitted.mock.calls)
        for (const upload of composition.uploads ?? []) upload.dispose();
      for (const request of peer.match('attachments.getConfig')) request.error(RpcErrorCode.Unavailable);
      for (const request of peer.match('attachments.createUploadUrl')) request.error(RpcErrorCode.Unavailable);
      peer.verify();
    } finally {
      for (const alert of document.querySelectorAll('ion-alert')) alert.remove();
      TestBed.resetTestingModule();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  function add(purpose = AttachmentUploadPurpose.file) {
    const file =
      purpose === AttachmentUploadPurpose.media
        ? new File(['photo'], 'photo.gif', { type: 'image/gif' })
        : new File(['hello'], 'note.txt', { type: 'text/plain' });
    return composer['addFile'](file, purpose)!;
  }

  it('opens the size error from the failed file and deletes only that attachment', async () => {
    const upload = add();
    const other = composer['addFile'](new File([], 'empty.txt'), AttachmentUploadPurpose.file)!;
    const pending = upload.retry();
    peer.expect('attachments.getConfig').flush({ maxFileSizeBytes: 4 });
    await pending;
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('app-upload-failures')).toBeNull();
    expect(element.querySelectorAll('.upload-failure')).toHaveLength(2);
    expect(element.querySelector('.uploads')?.textContent).not.toContain('MiB');
    expect(composer['canSend']()).toBe(false);
    const created = mockAlerts();
    element.querySelector<HTMLButtonElement>('.upload-failure')!.click();
    await vi.waitFor(() => expect(created).toHaveLength(1));
    const dialog = created[0];
    expect(dialog.subHeader).toBe('note.txt');
    expect(dialog.message).toBe('文件过大。');
    expect(dialog.buttons).toEqual(expect.arrayContaining([expect.objectContaining({ text: '删除' })]));
    expect(dialog.buttons).not.toEqual(expect.arrayContaining([expect.objectContaining({ text: '重试' })]));
    await dialog.dismiss(undefined, 'destructive');
    await vi.waitFor(() => expect(composer['selectedUploads']()).toEqual([other]));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(upload.url);
  });

  it('retries the selected upload through its error dialog', async () => {
    const upload = add();
    const pending = upload.retry();
    peer.expect('attachments.getConfig').error(RpcErrorCode.Unavailable);
    await pending;
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const created = mockAlerts();
    element.querySelector<HTMLButtonElement>('.upload-failure')!.click();
    await vi.waitFor(() => expect(created).toHaveLength(1));
    const dialog = created[0];
    expect(dialog.message).toContain('将自动重试');
    expect(upload.state().error?.code).toBe(UploadErrorCode.Server);
    await dialog.dismiss(undefined, 'retry');
    await vi.waitFor(() => peer.expect('attachments.getConfig').flush({ maxFileSizeBytes: 1024 }));
    (
      await peer.expectAsync('attachments.createUploadUrl', {
        filename: 'note.txt',
        contentType: 'text/plain',
        size: 5,
        purpose: AttachmentUploadPurpose.file,
      })
    ).flush({
      attachmentId: '100',
      uploadUrl: 'https://storage.invalid/upload',
      uploadHeaders: {},
    });
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(1));
    FakeUpload.requests[0].finish();
    await vi.waitFor(() => expect(upload.state().status).toBe(UploadStatus.Ready));
    fixture.detectChanges();
    expect(element.querySelector('.upload-failure')).toBeNull();
  });

  it('keeps twenty failed files in the preview strip without inline error paragraphs', () => {
    for (let index = 0; index < 20; index++) {
      composer['addFile'](new File([], `empty-${index}.txt`), AttachmentUploadPurpose.file);
    }
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelectorAll('.upload')).toHaveLength(20);
    expect(element.querySelectorAll('.upload-failure')).toHaveLength(20);
    expect(element.querySelector('app-upload-failures, .send-error, .upload-action')).toBeNull();
    expect(element.textContent).not.toContain('文件为空');
  });

  it('submits empty forward comments and includes mentions in a written comment', () => {
    const forward = vi.fn();
    composer.forwardSubmitted.subscribe(forward);
    fixture.componentRef.setInput('forwarding', true);
    fixture.detectChanges();
    expect(composer['canSend']()).toBe(true);
    expect(composer['useVoice']()).toBe(false);
    expect(fixture.nativeElement.querySelector('.attach-button')).toBeNull();
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: {
        types: ['text/plain', 'Files'],
        getData: () => '附言',
        files: [new File(['image'], 'image.png', { type: 'image/png' })],
      },
    });
    fixture.nativeElement.querySelector('ion-textarea').dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(false);
    composer['submit']();
    expect(forward).toHaveBeenCalledExactlyOnceWith([]);
    const mention = { uid: 2, username: 'alice', gender: 0 };
    composer['mentionInfos'].set(new Map([[2, mention]]));
    composer.text.set('hello @[uid:2]');
    composer['submit']();
    expect(forward).toHaveBeenLastCalledWith([mention]);
    expect(submitted).not.toHaveBeenCalled();
  });
  function edit(message: MessageContent = testMessage, uploads: readonly AttachmentUpload[] = []) {
    fixture.componentRef.setInput('editing', message);
    fixture.componentRef.setInput('editingUploads', uploads);
    fixture.detectChanges();
  }
  function queuedUpload(name = 'queued.gif') {
    const upload = TestBed.inject(AttachmentUploads).create(
      new File(['queued'], name, { type: 'image/gif' }),
      AttachmentUploadPurpose.media,
    );
    queueUploads.push(upload);
    return upload;
  }
  async function startStorage(id: SnowflakeID = encodeId('100'), purpose = AttachmentUploadPurpose.media) {
    const index = FakeUpload.requests.length;
    if (!index) peer.expect('attachments.getConfig').flush({ maxFileSizeBytes: 1024 });
    else peer.expectNone('attachments.getConfig');
    (await peer.expectAsync('attachments.createUploadUrl', (params) => params['purpose'] === purpose)).flush({
      attachmentId: decodeId(id),
      uploadHeaders: {},
      uploadUrl: 'https://storage.invalid/upload',
    });
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(index + 1));
    return FakeUpload.requests[index];
  }

  it('requests a still frame from a visible draft video before upload completes without playing it', () => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe() {
          this.callback([{ isIntersecting: true }]);
        }
        disconnect() {}
      },
    );
    const upload = composer['addFile'](
      new File(['video'], 'clip.mp4', { type: 'video/mp4' }),
      AttachmentUploadPurpose.media,
    )!;
    fixture.detectChanges();
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('button.upload-preview');
    const video = button.querySelector('video')!;
    expect(button.disabled).toBe(true);
    expect(video.src).toBe(upload.url);
    expect(video.autoplay).toBe(false);
    const play = vi.spyOn(video, 'play');
    vi.spyOn(video, 'readyState', 'get').mockReturnValue(HTMLMediaElement.HAVE_METADATA);
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBeGreaterThan(0);
    expect(play).not.toHaveBeenCalled();
  });

  it('previews ready media together and ready files individually, keeping the draft in place', async () => {
    const ids = ['100', '101', '102', '103', '104'].map(encodeId);
    const complete = async (upload: AttachmentUpload, id: SnowflakeID) => {
      (await startStorage(id, upload.purpose)).finish();
      await upload.retry();
    };
    const first = add(AttachmentUploadPurpose.media);
    await complete(first, ids[0]);
    const pending = add(AttachmentUploadPurpose.media);
    await startStorage(ids[1], pending.purpose);
    const second = add(AttachmentUploadPurpose.media);
    await complete(second, ids[3]);
    composer.text.set('草稿内容');
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    const buttons = [...element.querySelectorAll<HTMLButtonElement>('button.upload-preview')];
    expect(element.querySelector('.attach-button ion-badge')?.textContent).toBe('3');
    expect(element.querySelector('.file-tile')).toBeNull();
    expect(buttons.map(({ disabled }) => disabled)).toEqual([false, true, false]);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    buttons[1].click();
    expect(navigate).not.toHaveBeenCalled();
    buttons[2].click();
    expect(navigate).toHaveBeenLastCalledWith(['/media'], { state: { media: { draftAttachmentId: ids[3] } } });
    const album = composer.draftAttachmentPreview(ids[3])!;
    expect(album.initial).toBe(1);
    expect(album.media.map(({ url }) => url)).toEqual([first.preview()!.url, second.preview()!.url]);
    expect(composer.draftAttachmentPreview(ids[1])).toBeUndefined();
    expect(submitted).not.toHaveBeenCalled();
    expect(composer.text()).toBe('草稿内容');
    composer['remove'](first);
    expect(album.available()).toBe(false);
    expect(composer.draftAttachmentPreview(ids[0])).toBeUndefined();
    composer['remove'](pending);
    composer['remove'](second);

    const asFile = composer['addFile'](
      new File(['jpg'], 'photo.jpg', { type: 'image/jpeg' }),
      AttachmentUploadPurpose.file,
    )!;
    await complete(asFile, ids[2]);
    const text = add();
    await complete(text, ids[4]);
    fixture.detectChanges();
    expect(element.querySelectorAll('button.upload-preview:enabled')).toHaveLength(2);
    expect(element.querySelector('.attach-button ion-badge')?.textContent).toBe('2');
    expect(element.querySelector('.file-tile strong')?.textContent).toBe('txt');
    expect(element.querySelector('.file-tile span')?.textContent).toBe('note.txt');
    expect(element.querySelectorAll('.upload-preview img')).toHaveLength(1);
    expect(composer.draftAttachmentPreview(ids[2])).toMatchObject({
      initial: 0,
      media: [{ url: asFile.preview()!.url, kind: MediaKind.Image }],
    });
    expect(composer.draftAttachmentPreview(ids[4])).toMatchObject({
      initial: 0,
      media: [{ url: text.preview()!.url, kind: MediaKind.Text }],
    });
    expect(composer.text()).toBe('草稿内容');
  });

  it('emits an unfinished file synchronously and detaches it before a receiver resets the composer', async () => {
    const upload = add();
    const pending = upload.retry();
    composer.text.set('单独发送的说明');
    composer.submitted.subscribe(() => {
      expect(composer['uploads']()).toEqual([]);
      composer.reset();
    });
    expect(composer['canSend']()).toBe(true);
    composer['submit']();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.file,
      attachmentIds: [],
      uploads: [upload],
    });
    peer.expect('attachments.getConfig').flush({ maxFileSizeBytes: 1024 });
    await vi.waitFor(() =>
      peer
        .expect('attachments.createUploadUrl', {
          filename: 'note.txt',
          contentType: 'text/plain',
          size: 5,
          purpose: AttachmentUploadPurpose.file,
        })
        .flush({
          attachmentId: '100',
          uploadHeaders: {},
          uploadUrl: 'https://storage.invalid/upload',
        }),
    );
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(1));
    const xhr = FakeUpload.requests[0];
    expect(xhr.open).toHaveBeenCalledWith('PUT', 'https://storage.invalid/upload');
    composer.reset();
    fixture.destroy();
    expect(xhr.abort).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(upload.url);
    xhr.finish();
    await expect(pending).resolves.toBe(encodeId('100'));
    await expect(upload.retry()).resolves.toBe(encodeId('100'));
    expect(FakeUpload.requests).toHaveLength(1);
    expect(composer.text()).toBe('单独发送的说明');
  });

  it('allows pure media submission while it is still processing', () => {
    const upload = add(AttachmentUploadPurpose.media);
    expect(upload.state().status).toBe(UploadStatus.Processing);
    expect(composer['canSend']()).toBe(true);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    button.click();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.text,
      attachmentIds: [],
      uploads: [upload],
      mentions: [],
    });
    expect(composer['uploads']()).toEqual([]);
    peer.expect('attachments.getConfig').error(RpcErrorCode.Unavailable);
  });

  it('renders progress from the task signal and permits sending during storage upload', async () => {
    const upload = add();
    fixture.detectChanges();
    const indicator = fixture.nativeElement.querySelector('app-upload-progress');
    expect(indicator.querySelector('ion-spinner')).not.toBeNull();
    const xhr = await startStorage(encodeId('100'), AttachmentUploadPurpose.file);
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 4 });
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(UploadProgress)).componentInstance.value()).toBe(0.75);
    expect(fixture.nativeElement.querySelector('app-upload-progress')).toBe(indicator);
    expect(indicator.querySelector('ion-spinner')).toBeNull();
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 4, total: 4 });
    fixture.detectChanges();
    expect(indicator.querySelector('.progress').getAttribute('stroke-dashoffset')).toBe('0');
    expect(indicator.querySelector('ion-spinner.inner')).not.toBeNull();
    expect(upload.state().status).toBe(UploadStatus.Uploading);
    composer['submit']();
    expect(submitted.mock.calls[0][0].uploads).toEqual([upload]);
    composer.reset();
    expect(xhr.abort).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(upload.url);
  });

  it('allows a pending caption edit while its locked attachment has failed', async () => {
    const upload = queuedUpload();
    const pending = upload.retry();
    (await startStorage()).finish(403);
    await pending;
    expect(upload.state().status).toBe(UploadStatus.Failed);
    fixture.componentRef.setInput('attachmentsLocked', true);
    edit(testMessage, [upload]);
    composer.text.set('edited caption');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.upload-failure, .attach-button, .upload-remove')).toBeNull();
    expect(composer['canSend']()).toBe(true);
    composer['remove'](upload);
    expect(add()).toBeUndefined();
    composer['submit']();
    expect(submitted.mock.calls[0][0].uploads).toEqual([upload]);
  });

  it('blocks failed attachments until retry starts', async () => {
    const upload = add();
    const pending = upload.retry();
    (await startStorage(encodeId('100'), AttachmentUploadPurpose.file)).finish(403);
    await pending;
    expect(upload.state().status).toBe(UploadStatus.Failed);
    expect(composer['canSend']()).toBe(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.send-button').disabled).toBe(true);
    composer['submit']();
    expect(submitted).not.toHaveBeenCalled();
    const retry = upload.retry();
    expect(composer['canSend']()).toBe(true);
    composer['submit']();
    expect(submitted.mock.calls[0][0].uploads).toEqual([upload]);
    composer.reset();
    (await startStorage(encodeId('101'), AttachmentUploadPurpose.file)).finish();
    await expect(retry).resolves.toBe(encodeId('101'));
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(upload.url);
  });

  it.each(['drop', 'paste'])('rejects a mixed %s before starting any upload', (type) => {
    const create = vi.spyOn(TestBed.inject(AttachmentUploads), 'create');
    const files = [
      new File(['pic'], 'a.jpg', { type: 'image/jpeg' }),
      new File(['pdf'], 'b.pdf', { type: 'application/pdf' }),
    ];
    composer.text.set('草稿');
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, type === 'drop' ? 'dataTransfer' : 'clipboardData', { value: { files } });
    fixture.nativeElement.querySelector('ion-textarea').dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(composer['mixedAttachments']()).toBe(true);
    expect(composer.text()).toBe('草稿');
    expect(create).not.toHaveBeenCalled();
    expect(composer['uploads']()).toEqual([]);
  });

  it('accepts photos and videos together and refuses a subsequent file drop without replacing them', () => {
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { files } });
      fixture.nativeElement.dispatchEvent(event);
    };
    const media = [
      new File(['photo'], 'a.gif', { type: 'image/gif' }),
      new File(['video'], 'b.mp4', { type: 'video/mp4' }),
    ];
    drop(media);
    expect(composer['uploads']().map((upload) => upload.file)).toEqual(media);
    expect(composer['mixedAttachments']()).toBe(false);
    const create = vi.spyOn(TestBed.inject(AttachmentUploads), 'create');
    drop([new File(['doc'], 'c.txt', { type: 'text/plain' })]);
    expect(create).not.toHaveBeenCalled();
    expect(composer['mixedAttachments']()).toBe(true);
    expect(composer['uploads']().map((upload) => upload.file)).toEqual(media);
  });

  it.each([AttachmentUploadPurpose.media, AttachmentUploadPurpose.file])(
    'locks the other picker while a %s upload is selected',
    (purpose) => {
      const media = purpose === AttachmentUploadPurpose.media;
      const upload = add(purpose);
      const disabled = () => {
        fixture.detectChanges();
        return fixture.debugElement
          .queryAll(By.css('.attachment-menu ion-item'))
          .map((item) => item.componentInstance.disabled);
      };
      expect(disabled()).toEqual([!media, media]);
      const create = vi.spyOn(TestBed.inject(AttachmentUploads), 'create');
      const conflict = media ? AttachmentUploadPurpose.file : AttachmentUploadPurpose.media;
      expect(add(conflict)).toBeUndefined();
      expect(create).not.toHaveBeenCalled();
      expect(composer['uploads']()).toEqual([upload]);
      composer['remove'](upload);
      expect(disabled()).toEqual([false, false]);
      expect(add(conflict).purpose).toBe(conflict);
    },
  );

  it('checks trimmed UTF-8 wire bytes at both inclusive boundaries', () => {
    composer.text.set('  ' + '文'.repeat(4096) + '\n');
    composer['submit']();
    expect(submitted).toHaveBeenCalledTimes(1);
    submitted.mockClear();
    for (const text of ['文'.repeat(4096) + 'a', 'a'.repeat(65532) + '😀']) {
      composer.text.set(text);
      composer['submit']();
      expect(composer['lengthPrompt']()).toEqual({ oversized: false, fileName: expect.stringMatching(/\.txt$/) });
      expect(submitted).not.toHaveBeenCalled();
      composer['resolveLengthPrompt']('send');
      expect(submitted).toHaveBeenCalledOnce();
      submitted.mockClear();
    }
    composer.text.set('a'.repeat(65533) + '😀');
    composer['submit']();
    expect(composer['lengthButtons']().map((b) => b.role)).toEqual(['cancel', 'file']);
    composer['resolveLengthPrompt']('send');
    expect(submitted).not.toHaveBeenCalled();
  });

  it.each([4097, 21846])(
    'converts %i Chinese characters into one plain text attachment with readable mentions',
    async (size) => {
      composer.mentionInfos.set(new Map([[17, { uid: 17, username: '小茶', gender: 0 }]]));
      const source = '  **标题** @[uid:17]\n    ' + '茶'.repeat(size) + '\n';
      composer.text.set(source);
      composer['submit']();
      fixture.detectChanges();
      const alert = fixture.nativeElement.querySelector('ion-alert:last-of-type') as HTMLIonAlertElement;
      expect(alert.message).toContain('标题 @小茶.txt');
      composer['resolveLengthPrompt']('file');
      const item = submitted.mock.calls[0][0];
      expect(item).toMatchObject({ convertedText: true, messageType: MessageType.file, attachmentIds: [] });
      expect(item.mentions).toBeUndefined();
      const [{ file, purpose }] = item.uploads!;
      expect(purpose).toBe(AttachmentUploadPurpose.file);
      expect(file.name).toBe('标题 @小茶.txt');
      expect(file.type).toBe('text/plain');
      expect(await file.text()).toBe(source.replace('@[uid:17]', '@小茶'));
    },
  );

  it.each(['edit', 'caption', 'forward'])('warns on a long %s without offering a file', (kind) => {
    if (kind === 'edit') fixture.componentRef.setInput('editing', pendingMessage);
    if (kind === 'forward') fixture.componentRef.setInput('forwarding', true);
    fixture.detectChanges();
    if (kind === 'caption') add(AttachmentUploadPurpose.media);
    const forward = vi.fn();
    composer.forwardSubmitted.subscribe(forward);
    for (const size of [65537, 12289]) {
      composer.text.set('x'.repeat(size));
      composer['submit']();
      expect(composer['lengthButtons']().map((b) => b.role)).toEqual(size > 65536 ? ['cancel'] : ['cancel', 'send']);
      composer['resolveLengthPrompt']('file');
      expect(submitted).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
    }
    composer['submit']();
    composer['resolveLengthPrompt']('send');
    expect(kind === 'forward' ? forward : submitted).toHaveBeenCalledOnce();
  });

  it('keeps the draft on dismissal and ignores a late confirmation for replaced text', () => {
    composer.text.set('x'.repeat(12289));
    composer['submit']();
    composer['resolveLengthPrompt']('cancel');
    expect(composer.text()).toHaveLength(12289);
    composer['submit']();
    composer.text.set('new draft');
    composer['resolveLengthPrompt']('file');
    expect(submitted).not.toHaveBeenCalled();
    expect(composer.text()).toBe('new draft');
  });

  it('sends files independently of the voice task and draft text', () => {
    const voice = add(AttachmentUploadPurpose.voice);
    const first = add();
    const second = add();
    composer.text.set('草稿');
    composer['submit']();
    expect(submitted.mock.calls[0][0]).toEqual({
      messageType: MessageType.file,
      attachmentIds: [],
      uploads: [first, second],
    });
    expect(composer['uploads']()).toEqual([voice]);
    composer['submit']();
    expect(submitted.mock.calls[1][0]).toEqual({
      messageType: MessageType.audio,
      attachmentIds: [],
      uploads: [voice],
    });
    expect(composer['uploads']()).toEqual([]);
    expect(composer.text()).toBe('草稿');
  });

  it.each([false, true])('sends stickers independently and preserves the draft (docked: %s)', (docked) => {
    fixture.componentRef.setInput('dockStickers', docked);
    fixture.componentRef.setInput('stickersOpen', true);
    const upload = add();
    composer.text.set('保留草稿');
    const sticker: StickerSummary = {
      id: encodeId('200'),
      createdAt: testMessage.createdAt,
      emoji: '🙂',
      name: '',
      isFavorited: false,
      media: { id: encodeId('201'), contentType: 'image/webp', size: 20, url: 'https://media.invalid/sticker' },
    };
    composer['sticker'](sticker);
    expect(submitted).toHaveBeenCalledExactlyOnceWith({ messageType: MessageType.sticker, attachmentIds: [], sticker });
    expect(composer['uploads']()).toEqual([upload]);
    expect(composer.text()).toBe('保留草稿');
    expect(composer.stickersVisible()).toBe(docked);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(upload.url);
  });

  it.each([false, true])(
    'only dismisses the inline picker on outside clicks and input focus (docked: %s)',
    (docked) => {
      fixture.componentRef.setInput('dockStickers', docked);
      fixture.detectChanges();
      fixture.componentRef.setInput('stickersOpen', true);
      composer['outside']({ target: document.body } as unknown as Event);
      expect(composer.stickersVisible()).toBe(docked);
      fixture.componentRef.setInput('stickersOpen', true);
      fixture.debugElement.query(By.css('ion-textarea')).triggerEventHandler('ionFocus');
      expect(composer.stickersVisible()).toBe(docked);
      composer.closeStickers();
      expect(composer.stickersVisible()).toBe(false);
    },
  );

  it('hands off voice immediately and resets the recorder UI without disposing its upload', () => {
    const recorder = fixture.debugElement.query(By.directive(VoiceRecorder)).componentInstance as VoiceRecorder;
    recorder.active.set(true);
    const reset = vi.spyOn(recorder, 'reset');
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    recorder.submitted.emit(file);
    expect(submitted).toHaveBeenCalledOnce();
    const composition = submitted.mock.calls[0][0];
    const upload = composition.uploads![0];
    expect(upload).toBeInstanceOf(AttachmentUpload);
    expect(upload.file).toBe(file);
    expect(upload.purpose).toBe(AttachmentUploadPurpose.voice);
    expect(composition).toEqual({
      messageType: MessageType.audio,
      attachmentIds: [],
      uploads: [upload],
    });
    expect(upload.state().status).toBe(UploadStatus.Uploading);
    expect(reset).toHaveBeenCalledOnce();
    expect(composer.voiceActive()).toBe(false);
    expect(composer['uploads']()).toEqual([]);
    composer.reset();
    fixture.destroy();
    peer.expect('attachments.getConfig').error(RpcErrorCode.Unavailable);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(upload.url);
  });

  it('sends a voice task even if another selected attachment is still processing', () => {
    const media = add(AttachmentUploadPurpose.media);
    composer.text.set('保留文字');
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    composer['sendVoice'](file);
    const composition = submitted.mock.calls[0][0];
    expect(composition.messageType).toBe(MessageType.audio);
    expect(composition.uploads?.[0].file).toBe(file);
    expect(composer['uploads']()).toEqual([media]);
    expect(composer.text()).toBe('保留文字');
  });

  it.each(['processing', 'uploading', 'ready'] as const)(
    'hands off %s edit uploads before the receiver immediately exits editing',
    async (phase) => {
      const removed = { ...existing, id: encodeId('91'), fileName: 'removed.gif' };
      const mentions = [{ uid: 42, gender: 1, username: '原消息名字' }];
      edit({ ...testMessage, attachments: [existing, removed], mentions });
      composer['removeExisting'](removed.id);
      composer.text.set('@[uid:42] 修改后的说明');
      const upload = add(AttachmentUploadPurpose.media);
      const dispose = vi.spyOn(upload, 'dispose');
      const pending = upload.retry();
      expect(upload.state().status).toBe(UploadStatus.Processing);
      let xhr: FakeUpload | undefined;
      if (phase !== 'processing') {
        xhr = await startStorage();
        expect(upload.state().status).toBe(UploadStatus.Uploading);
        if (phase !== 'uploading') {
          xhr.finish();
          await pending;
          expect(upload.state().status).toBe(UploadStatus.Ready);
        }
      }
      composer.submitted.subscribe(() => {
        expect(composer['uploads']()).toEqual([]);
        fixture.componentRef.setInput('editing', undefined);
        fixture.detectChanges();
        expect(composer['existing']()).toEqual([]);
      });
      expect(composer['canSend']()).toBe(true);
      fixture.detectChanges();
      const button = fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.querySelector('ion-spinner')).toBeNull();
      button.click();
      expect(submitted).toHaveBeenCalledExactlyOnceWith({
        messageType: MessageType.text,
        attachmentIds: [existing.id],
        uploads: [upload],
        mentions,
      });
      composer.reset();
      fixture.destroy();
      expect(dispose).not.toHaveBeenCalled();
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(upload.url);
      if (xhr) expect(xhr.abort).not.toHaveBeenCalled();
      const continuation = upload.retry();
      if (phase === 'processing') xhr = await startStorage();
      if (phase !== 'ready') xhr!.finish();
      await expect(continuation).resolves.toBe(encodeId('100'));
      expect(dispose).not.toHaveBeenCalled();
      expect(composer.text()).toBe('@[uid:42] 修改后的说明');
    },
  );

  it('offers masking from the media context menu while uploading and restores the draft after editing', () => {
    vi.spyOn(IonPopover.prototype, 'isOpen', 'set').mockImplementation(() => {});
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
    const upload = add(AttachmentUploadPurpose.media);
    fixture.detectChanges();
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    fixture.nativeElement.querySelector('.upload').dispatchEvent(event);
    fixture.detectChanges();
    expect(event.defaultPrevented).toBe(true);
    expect(composer['mediaMenu']()?.item).toBe(upload);
    expect(fixture.nativeElement.querySelector('ion-popover').event).toBe(event);
    const menu = fixture.debugElement.query(By.directive(IonPopover)).componentInstance as IonPopover;
    const content = menu.template.createEmbeddedView({});
    content.detectChanges();
    const action = (content.rootNodes[0] as HTMLElement).querySelector('ion-item')!;
    expect(action.textContent.trim()).toBe('遮挡内容');
    action.click();
    content.detectChanges();
    expect(action.textContent.trim()).toBe('取消遮挡');
    content.destroy();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.upload app-media-spoiler')).not.toBeNull();
    edit({ ...testMessage, attachments: [{ ...existing, spoilered: true }] });
    expect(composer.hasAttachmentEdits()).toBe(false);
    expect(composer.hasUnsavedAttachments()).toBe(false);
    expect(composer.hasUnsavedMedia()).toBe(true);
    composer['toggleSpoiler'](existing.id);
    expect(composer.hasAttachmentEdits()).toBe(true);
    composer['submit']();
    expect(submitted.mock.calls[0][0].spoilered).toEqual([]);
    fixture.componentRef.setInput('editing', undefined);
    fixture.detectChanges();
    composer['submit']();
    expect(submitted.mock.calls[1][0].spoilered).toEqual([upload]);
    expect(composer['spoilered']().size).toBe(0);
  });

  it('does not offer masking for file uploads', () => {
    add(AttachmentUploadPurpose.file);
    fixture.detectChanges();
    fixture.nativeElement.querySelector('.upload').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    expect(composer['mediaMenu']()).toBeUndefined();
  });

  it('saves existing attachment ids without requiring text or new uploads', () => {
    edit({ ...testMessage, attachments: [existing] });
    composer.text.set('  ');
    expect(composer['canSend']()).toBe(true);
    composer['submit']();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.text,
      attachmentIds: [existing.id],
      uploads: [],
      mentions: [],
    });
    peer.expectNone('attachments.getConfig');
  });

  it('allows an edit containing only unfinished new media', () => {
    edit();
    composer.text.set('  ');
    const upload = add(AttachmentUploadPurpose.media);
    expect(upload.state().status).toBe(UploadStatus.Processing);
    expect(composer['canSend']()).toBe(true);
    composer['submit']();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.text,
      attachmentIds: [],
      uploads: [upload],
      mentions: [],
    });
    expect(composer['uploads']()).toEqual([]);
    peer.expect('attachments.getConfig').error(RpcErrorCode.Unavailable);
  });

  it('only cancels the current draft when an earlier edit has handed off its upload', async () => {
    edit();
    const sent = add(AttachmentUploadPurpose.media);
    const sentRequest = await startStorage();
    composer['submit']();
    fixture.componentRef.setInput('editing', undefined);
    fixture.detectChanges();
    const retained = add(AttachmentUploadPurpose.media);
    peer.expectNone('attachments.getConfig');
    composer.reset();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(retained.url);
    expect(sentRequest.abort).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(sent.url);
  });

  it('edits a message without an id and hands off borrowed and new tasks before immediately exiting', async () => {
    const borrowed = queuedUpload();
    const borrowedPending = borrowed.retry();
    const borrowedRequest = await startStorage();
    const selection = Object.freeze([borrowed]);
    edit(
      {
        ...pendingMessage,
        attachments: [
          existing,
          { url: borrowed.url, kind: borrowed.file.type, fileName: borrowed.file.name, size: borrowed.file.size },
        ],
      },
      selection,
    );
    const owned = add(AttachmentUploadPurpose.media);
    const ownedPending = owned.retry();
    const dispose = vi.spyOn(owned, 'dispose');
    borrowedRequest.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 });
    fixture.detectChanges();
    expect(composer.editing()?.id).toBeUndefined();
    expect(composer['existing']()).toEqual([existing]);
    expect(composer['visualUploads']()).toEqual([borrowed, owned]);
    expect(fixture.nativeElement.querySelectorAll('.upload')).toHaveLength(3);
    expect(fixture.debugElement.query(By.directive(UploadProgress)).componentInstance.value()).toBe(0.25);
    composer.submitted.subscribe(() => {
      expect(composer['uploads']()).toEqual([]);
      expect(composer['borrowedUploads']()).toEqual([]);
      fixture.componentRef.setInput('editing', undefined);
      fixture.componentRef.setInput('editingUploads', []);
      fixture.detectChanges();
      composer.reset();
      fixture.destroy();
    });
    expect(composer['canSend']()).toBe(true);
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.text,
      attachmentIds: [existing.id],
      uploads: [borrowed, owned],
      mentions: [],
    });
    expect(selection).toEqual([borrowed]);
    expect(dispose).not.toHaveBeenCalled();
    expect(borrowedRequest.abort).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(borrowed.url);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(owned.url);
    borrowedRequest.finish();
    await expect(borrowedPending).resolves.toBe(encodeId('100'));
    (await startStorage(encodeId('101'))).finish();
    await expect(ownedPending).resolves.toBe(encodeId('101'));
  });

  it('deselects failed borrowed tasks without disposal and restores them when editing is reopened', async () => {
    const borrowed = queuedUpload();
    const pending = borrowed.retry();
    const request = await startStorage();
    request.finish(403);
    await pending;
    const dispose = vi.spyOn(borrowed, 'dispose');
    const selection = Object.freeze([borrowed]);
    edit(pendingMessage, selection);
    expect(composer['error']()).toBe(true);
    expect(composer['canSend']()).toBe(false);
    const owned = add(AttachmentUploadPurpose.media);
    peer.expectNone('attachments.getConfig');
    composer['remove'](borrowed);
    expect(composer['visualUploads']()).toEqual([owned]);
    expect(composer['error']()).toBe(false);
    expect(selection).toEqual([borrowed]);
    composer['remove'](owned);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(owned.url);
    expect(composer['canSend']()).toBe(false);
    composer['submit']();
    expect(submitted).not.toHaveBeenCalled();
    fixture.componentRef.setInput('editing', undefined);
    fixture.detectChanges();
    edit(pendingMessage, selection);
    expect(composer['visualUploads']()).toEqual([borrowed]);
    expect(dispose).not.toHaveBeenCalled();
    expect(request.abort).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(borrowed.url);
    const retry = borrowed.retry();
    (await startStorage(encodeId('101'))).finish();
    await expect(retry).resolves.toBe(encodeId('101'));
  });

  it.each(['cancel', 'reset', 'destroy'] as const)('only disposes newly created edit tasks on %s', async (action) => {
    const borrowed = queuedUpload();
    const pending = borrowed.retry();
    const borrowedRequest = await startStorage();
    edit(pendingMessage, [borrowed]);
    const owned = add(AttachmentUploadPurpose.media);
    const ownedRequest = await startStorage(encodeId('101'));
    if (action === 'cancel') {
      fixture.componentRef.setInput('editing', undefined);
      fixture.componentRef.setInput('editingUploads', []);
      fixture.detectChanges();
    } else if (action === 'reset') composer.reset();
    else fixture.destroy();
    expect(composer['selectedUploads']()).toEqual([]);
    expect(ownedRequest.abort).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(owned.url);
    expect(borrowedRequest.abort).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(borrowed.url);
    borrowedRequest.finish();
    await expect(pending).resolves.toBe(encodeId('100'));
  });

  it('replaces borrowed selection when the queue input changes while retaining newly created tasks', () => {
    const first = queuedUpload();
    edit(pendingMessage, [first]);
    const owned = add(AttachmentUploadPurpose.media);
    const next = queuedUpload('next.gif');
    fixture.componentRef.setInput('editingUploads', Object.freeze([next]));
    fixture.detectChanges();
    expect(composer['visualUploads']()).toEqual([next, owned]);
    expect(composer['uploads']()).toEqual([owned]);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    composer['submit']();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.text,
      attachmentIds: [],
      uploads: [next, owned],
      mentions: [],
    });
  });

  it('counts borrowed tasks toward the attachment limit and leaves deselected tasks to the queue on save', () => {
    const borrowed = queuedUpload();
    const request = peer.expect('attachments.getConfig');
    const attachments = Array.from({ length: 19 }, (_, index) => ({ ...existing, id: encodeId(String(index + 1)) }));
    edit({ ...pendingMessage, attachments }, [borrowed]);
    expect(add(AttachmentUploadPurpose.media)).toBeUndefined();
    expect(composer['tooMany']()).toBe(true);
    peer.expectNone('attachments.getConfig');
    composer['remove'](borrowed);
    const owned = add(AttachmentUploadPurpose.media);
    expect(owned).toBeInstanceOf(AttachmentUpload);
    composer['submit']();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.text,
      attachmentIds: attachments.map((attachment) => attachment.id),
      uploads: [owned],
      mentions: [],
    });
    composer.reset();
    fixture.destroy();
    request.error(RpcErrorCode.Unavailable);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(borrowed.url);
    peer.expectNone('attachments.getConfig');
  });

  it.each(['reset', 'destroy'] as const)('only cancels tasks still owned by the composer on %s', async (action) => {
    const sent = add();
    const sentRequest = await startStorage(encodeId('100'), AttachmentUploadPurpose.file);
    composer['submit']();
    const retained = add(AttachmentUploadPurpose.media);
    peer.expectNone('attachments.getConfig');
    expect(composer['uploads']()).toEqual([retained]);
    if (action === 'reset') composer.reset();
    else fixture.destroy();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(retained.url);
    expect(sentRequest.abort).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(sent.url);
  });

  const alice: MemberResponse = {
    uid: 42,
    username: 'Alice',
    gender: 0,
    role: GroupRole.member,
    speakingMode: SpeakingMode.unrestricted,
    joinedAt: testMessage.createdAt,
  };

  async function mentionRequest(q: string) {
    await vi.advanceTimersByTimeAsync(200);
    return peer.expect('groups.listMembers', { chatId: wireChat.id, q, mode: 'autocomplete', limit: 8 });
  }

  async function typeMention(query: string) {
    if (!vi.isFakeTimers()) vi.useFakeTimers();
    const input = await composer['textarea']()!.getInputElement();
    input.value = '@' + query;
    input.setSelectionRange(input.value.length, input.value.length);
    await composer['changed'](input.value);
    fixture.detectChanges();
  }

  async function searchMention(query: string, members: MemberResponse[]) {
    await typeMention(query);
    const request = await mentionRequest(query);
    request.flush({ members });
    fixture.detectChanges();
  }

  const from = (uid: number, name = 'User ' + uid) => ({ ...testMessage, sender: { uid, name, gender: 0 } });
  const suggestionIds = () => composer['candidates']().map((m) => (m === 'all' ? m : m.uid));

  it('shows eight recent speakers immediately without a lookup and keeps their order while open', async () => {
    vi.useFakeTimers();
    fixture.componentRef.setInput('allMentionEnabled', true);
    const messages = Array.from({ length: 10 }, (_, i) => from(10 + i));
    fixture.componentRef.setInput('mentionMessages', [...messages, from(10, 'Latest')]);
    fixture.detectChanges();
    await typeMention('');
    expect(suggestionIds()).toEqual(['all', 10, 19, 18, 17, 16, 15, 14, 13]);
    expect(fixture.nativeElement.querySelector('.mentions ion-item.selected')?.textContent).toContain('Latest');
    fixture.componentRef.setInput('mentionMessages', [...messages, from(20)]);
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(250);
    peer.expectNone('groups.listMembers');
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(composer.text()).toBe('@[uid:10] ');
    expect(composer.mentionSnapshot()[0].username).toBe('Latest');
    await typeMention('');
    expect(suggestionIds()[1]).toBe(20);
  });

  it('fills gaps after recent speakers and excludes self, reply author and known departures', async () => {
    TestBed.inject(SessionStore).user.set(testUser);
    fixture.componentRef.setInput('replySenderUid', 9);
    fixture.componentRef.setInput('mentionMessages', [
      from(2),
      from(3),
      from(4),
      from(5),
      from(9),
      from(testUser.uid),
      { ...from(6), isDeleted: true },
      { ...from(2), messageType: MessageType.system, systemKind: SystemMessageKind.member_left },
      {
        ...from(7),
        messageType: MessageType.system,
        systemKind: SystemMessageKind.member_removed,
        systemLinks: { uid: 3 },
      },
    ]);
    fixture.detectChanges();
    await typeMention('');
    expect(suggestionIds()).toEqual([5, 4]);
    const row = fixture.nativeElement.querySelector('.mentions ion-item.selected');
    composer['key'](new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    const request = await mentionRequest('');
    request.flush({ members: [testUser.uid, 2, 3, 4, 8, 9].map((uid) => ({ ...alice, uid })) });
    fixture.detectChanges();
    expect(suggestionIds()).toEqual([5, 4, 8]);
    expect(fixture.nativeElement.querySelector('.mentions ion-item')).toBe(row);
    expect(composer['selectedSuggestion']()).toMatchObject({ uid: 4, username: 'Alice' });
  });

  it('filters departed members from live, late and cached keyword results until they rejoin', async () => {
    const speaker = from(alice.uid, 'Alice');
    const left = { ...speaker, messageType: MessageType.system, systemKind: SystemMessageKind.member_left };
    const alan = { ...alice, uid: 7, username: 'Alan' };
    fixture.componentRef.setInput('mentionMessages', [speaker]);
    fixture.detectChanges();
    await typeMention('Al');
    const request = await mentionRequest('Al');
    expect(suggestionIds()).toEqual([alice.uid]);
    fixture.componentRef.setInput('mentionMessages', [speaker, left]);
    fixture.detectChanges();
    expect(suggestionIds()).toEqual([]);
    request.flush({ members: [alice, alan] });
    fixture.detectChanges();
    expect(suggestionIds()).toEqual([alan.uid]);
    composer['closeMentionSuggestions']();
    await typeMention('Al');
    expect(suggestionIds()).toEqual([alan.uid]);
    fixture.componentRef.setInput('mentionMessages', [
      speaker,
      left,
      { ...left, systemKind: SystemMessageKind.member_joined },
    ]);
    fixture.detectChanges();
    expect(suggestionIds()).toEqual([alice.uid, alan.uid]);
  });

  it('drops a local match on removal even when the keyword lookup fails', async () => {
    const speaker = from(alice.uid, 'Alice');
    fixture.componentRef.setInput('mentionMessages', [speaker]);
    fixture.detectChanges();
    await typeMention('Al');
    const request = await mentionRequest('Al');
    fixture.componentRef.setInput('mentionMessages', [
      speaker,
      {
        ...from(7),
        messageType: MessageType.system,
        systemKind: SystemMessageKind.member_removed,
        systemLinks: { uid: alice.uid },
      },
    ]);
    request.error(RpcErrorCode.Unavailable);
    fixture.detectChanges();
    expect(suggestionIds()).toEqual([]);
    expect(composer['selectedSuggestion']()).toBeUndefined();
  });

  it('removes a recalled local speaker without reordering the remaining suggestions', async () => {
    const messages = [from(11), from(12), from(13)];
    fixture.componentRef.setInput('mentionMessages', messages);
    fixture.detectChanges();
    await searchMention('', []);
    expect(suggestionIds()).toEqual([13, 12, 11]);
    fixture.componentRef.setInput('mentionMessages', [from(11), from(13), from(11)]);
    fixture.detectChanges();
    expect(suggestionIds()).toEqual([13, 11]);
  });

  it('matches local prefixes immediately and still searches the group including the reply author', async () => {
    fixture.componentRef.setInput('replySenderUid', alice.uid);
    fixture.componentRef.setInput('mentionMessages', [from(alice.uid, 'Alice'), from(2, 'Bob')]);
    fixture.detectChanges();
    await typeMention('AL');
    expect(suggestionIds()).toEqual([alice.uid]);
    const request = await mentionRequest('AL');
    request.flush({ members: [{ ...alice, uid: 7, username: 'Alan' }, alice] });
    fixture.detectChanges();
    expect(suggestionIds()).toEqual([alice.uid, 7]);
    fixture.nativeElement.querySelector('.mentions ion-item.selected').click();
    expect(composer.text()).toBe('@[uid:42] ');
  });

  it('uses only the last 100 messages and keeps local choices if the lookup fails', async () => {
    fixture.componentRef.setInput('mentionMessages', [from(3), ...Array(100).fill(from(4))]);
    fixture.detectChanges();
    await typeMention('');
    (await mentionRequest('')).error(RpcErrorCode.Unavailable);
    fixture.detectChanges();
    expect(suggestionIds()).toEqual([4]);
    expect(composer['selectedSuggestion']()).toMatchObject({ uid: 4 });
  });

  it('selects the new default member when a narrower search replaces the previous match', async () => {
    await searchMention('a', [alice]);
    await searchMention('ab', [{ ...alice, uid: 43, username: 'Abby' }]);
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(composer.text()).toBe('@[uid:43] ');
    expect(submitted).not.toHaveBeenCalled();
  });

  it.each([
    { query: '全体成员', matches: [], highlighted: 'all' },
    { query: '', matches: [alice, { ...alice, uid: 43, username: 'Bob' }], highlighted: alice },
  ])(
    'keeps older members visible but inactive while searching for "$query"',
    async ({ query, matches, highlighted }) => {
      const bob = { ...alice, uid: 43, username: 'Bob' };
      fixture.componentRef.setInput('allMentionEnabled', true);
      fixture.detectChanges();
      await searchMention('bo', [bob]);
      const input = await composer['textarea']()!.getInputElement();
      input.value = '@' + query;
      input.setSelectionRange(input.value.length, input.value.length);
      await composer['changed'](input.value);
      const request = await mentionRequest(query);
      fixture.detectChanges();
      expect(composer['candidates']()).toEqual(['all', bob]);
      expect(fixture.nativeElement.querySelector('.mentions ion-item.selected')).toBeNull();
      const olderMember = fixture.nativeElement.querySelector('ion-item[data-mention-uid="43"]');
      expect(olderMember.disabled).toBe(true);
      olderMember.click();
      composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
      expect(composer.text()).toBe('@' + query);
      expect(submitted).not.toHaveBeenCalled();
      if (highlighted === 'all') {
        composer['key'](new KeyboardEvent('keydown', { key: 'ArrowUp' }));
        expect(composer['selectedSuggestion']()).toBe('all');
      }

      request.flush({ members: matches });
      fixture.detectChanges();
      expect(composer['selectedSuggestion']() ?? null).toEqual(highlighted);
    },
  );

  it('scrolls keyboard selections into view within the mention list', async () => {
    fixture.componentRef.setInput('allMentionEnabled', true);
    fixture.detectChanges();
    await searchMention('', [alice, { ...alice, uid: 43, username: 'Bob' }]);
    const list = fixture.nativeElement.querySelector('.mentions') as HTMLElement;
    const rows = list.querySelectorAll('ion-item');
    vi.spyOn(list, 'clientHeight', 'get').mockReturnValue(88);
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 88));
    rows.forEach((row, index) =>
      vi
        .spyOn(row, 'getBoundingClientRect')
        .mockImplementation(() => new DOMRect(0, index * 44 - list.scrollTop, 200, 44)),
    );
    list.scrollTop = 44;

    composer['key'](new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    fixture.detectChanges();
    expect(rows[0].classList.contains('selected')).toBe(true);
    expect(list.scrollTop).toBe(0);

    list.scrollTop = 44;
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(list.scrollTop).toBe(0);
    expect(composer.text()).toBe('@');
    expect(submitted).not.toHaveBeenCalled();

    composer['key'](new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    fixture.detectChanges();
    expect(rows[2].classList.contains('selected')).toBe(true);
    expect(list.scrollTop).toBe(44);
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(composer.text()).toBe('@[uid:43] ');
  });

  it.each([true, false])('closes the picker when the caret leaves the query (selection event: %s)', async (notify) => {
    fixture.componentRef.setInput('allMentionEnabled', true);
    fixture.detectChanges();
    const input = await composer['textarea']()!.getInputElement();
    input.value = '草稿 @';
    input.setSelectionRange(input.value.length, input.value.length);
    await composer['changed'](input.value);
    fixture.detectChanges();
    composer['key'](new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    fixture.detectChanges();
    expect(composer['selectedSuggestion']()).toBe('all');

    input.setSelectionRange(0, 0);
    if (notify) input.dispatchEvent(new Event('selectionchange', { bubbles: true }));
    else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    fixture.detectChanges();

    expect(composer['candidates']()).toEqual([]);
    expect(composer.text()).toBe('草稿 @');
    expect(submitted).not.toHaveBeenCalled();
  });

  it('requires a new Enter press to send after confirming a mention', async () => {
    fixture.componentRef.setInput('allMentionEnabled', true);
    fixture.detectChanges();
    await searchMention('', [alice]);
    composer['key'](new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    fixture.detectChanges();
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter', repeat: true }));
    expect(composer.text()).toBe('@');

    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(composer.text()).toBe('@[all] ');
    expect(composer['candidates']()).toEqual([]);
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter', repeat: true }));
    expect(submitted).not.toHaveBeenCalled();
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(submitted).toHaveBeenCalledOnce();
  });

  it('returns Enter to sending only after the empty search closes the rendered picker', async () => {
    await searchMention('a', [alice]);
    const input = await composer['textarea']()!.getInputElement();
    input.value = '@az';
    input.setSelectionRange(3, 3);
    await composer['changed'](input.value);
    const request = await mentionRequest('az');
    fixture.detectChanges();
    const picker = fixture.nativeElement.querySelector('.mentions');
    expect(picker).not.toBeNull();
    request.flush({ members: [] });
    expect(composer['candidates']()).toEqual([]);
    expect(fixture.nativeElement.querySelector('.mentions')).toBe(picker);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(composer.text()).toBe('@az');
    expect(submitted).not.toHaveBeenCalled();

    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.mentions')).toBeNull();
    for (const init of [{ key: 'ArrowUp' }, { key: 'ArrowDown' }, { key: 'Enter', shiftKey: true }]) {
      const event = new KeyboardEvent('keydown', { ...init, cancelable: true });
      composer['key'](event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(submitted).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(submitted).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'preserves an explicit keyboard choice when the member search refreshes (member remains: %s)',
    async (remains) => {
      vi.useFakeTimers();
      fixture.componentRef.setInput('allMentionEnabled', true);
      fixture.detectChanges();
      const input = await composer['textarea']()!.getInputElement();
      const type = async (value: string) => {
        input.value = value;
        input.setSelectionRange(value.length, value.length);
        await composer['changed'](value);
      };
      const bob = { ...alice, uid: 43, username: 'Bob' };
      const results = (q: string) =>
        peer.expect('groups.listMembers', { chatId: wireChat.id, q, mode: 'autocomplete', limit: 8 });
      await type('@');
      await vi.advanceTimersByTimeAsync(200);
      results('').flush({ members: [alice] });
      await vi.advanceTimersByTimeAsync(30_000);
      await type('@');
      composer['key'](new KeyboardEvent('keydown', { key: 'ArrowUp' }));
      composer['key'](new KeyboardEvent('keydown', { key: 'ArrowDown' }));
      await vi.advanceTimersByTimeAsync(200);
      results('').flush({ members: remains ? [bob, alice] : [bob] });
      fixture.detectChanges();
      composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
      expect(composer.text()).toBe(remains ? '@[uid:42] ' : '@');
      vi.useRealTimers();
    },
  );

  it('keeps a highlighted member when the admin role arrives after the members', async () => {
    vi.useFakeTimers();
    const input = await composer['textarea']()!.getInputElement();
    input.value = '@';
    input.setSelectionRange(1, 1);
    await composer['changed']('@');
    const members = [
      { uid: 42, username: 'Alice', gender: 0, role: GroupRole.member, joinedAt: testMessage.createdAt },
    ];
    (await mentionRequest('')).flush({ members });
    fixture.detectChanges();
    expect(composer['selectedSuggestion']()).toEqual(members[0]);
    fixture.componentRef.setInput('allMentionEnabled', true);
    fixture.detectChanges();
    expect(composer['candidates']()[0]).toBe('all');
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(composer.text()).toBe('@[uid:42] ');
  });

  it('defaults to a member and requires deliberate keyboard selection of everyone', async () => {
    vi.useFakeTimers();
    fixture.componentRef.setInput('allMentionEnabled', true);
    fixture.detectChanges();
    const input = await composer['textarea']()!.getInputElement();
    input.value = '@';
    input.setSelectionRange(1, 1);
    await composer['changed']('@');
    fixture.detectChanges();
    expect(composer['candidates']()).toEqual(['all']);
    expect(fixture.nativeElement.querySelector('.mentions ion-item.selected')).toBeNull();
    const enter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    composer['key'](enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(composer.text()).toBe('@');
    expect(submitted).not.toHaveBeenCalled();
    const shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true });
    composer['key'](shiftEnter);
    expect(shiftEnter.defaultPrevented).toBe(false);

    (await mentionRequest('')).flush({ members: [alice] });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.mentions ion-item.selected')?.textContent).toContain('Alice');
    expect(
      fixture.nativeElement.querySelector('.mentions app-chat-avatar[slot="start"] .icon-avatar ion-icon'),
    ).not.toBeNull();
    composer['key'](new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    fixture.detectChanges();
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(composer.text()).toBe('@[all] ');
    expect(composer['display']().text).toBe('@全体成员 ');
    fixture.componentRef.setInput('allMentionEnabled', false);
    expect(composer['display']().text).toBe('@[all] ');
    expect(composer.text()).toBe('@[all] ');
    expect(composer.mentionSnapshot()).toEqual([]);
    expect(composer['candidates']()).toEqual([]);
  });

  it.each([
    { candidate: 0, expected: '@[all]' },
    { candidate: 1, expected: '@[uid:42]' },
  ])('replaces the previous everyone mention with a single $expected', async ({ candidate, expected }) => {
    fixture.componentRef.setInput('allMentionEnabled', true);
    composer.text.set('@[all] ');
    fixture.detectChanges();
    await searchMention('全体成员', [{ ...alice, username: '全体成员助手' }]);
    const choices = fixture.nativeElement.querySelectorAll('.mentions ion-item') as NodeListOf<HTMLElement>;
    choices[candidate].click();
    expect(composer.text()).toBe(expected + ' ');
  });

  it('debounces searches, cancels older requests and reuses a cached query after backspace', async () => {
    vi.useFakeTimers();
    const input = await composer['textarea']()!.getInputElement();
    const type = async (text: string) => {
      input.value = text;
      input.setSelectionRange(text.length, text.length);
      await composer['changed'](text);
    };
    for (const text of ['@', '@a', '@al', '@ali', '@alic', '@alice']) await type(text);
    expect(composer.text()).toBe('@alice');
    peer.expectNone('groups.listMembers');
    await vi.advanceTimersByTimeAsync(200);
    const first = peer.expect(
      'groups.listMembers',
      (params) => params['q'] === 'alice' && params['chatId'] === wireChat.id,
    );
    await type('@alic');
    first.flush({
      members: [{ uid: 1, username: 'stale', gender: 0, role: GroupRole.member, joinedAt: testMessage.createdAt }],
    });
    expect(composer['candidates']()).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    const member = { uid: 42, username: 'alice', gender: 0, role: GroupRole.member, joinedAt: testMessage.createdAt };
    peer
      .expect('groups.listMembers', (params) => params['q'] === 'alic' && params['chatId'] === wireChat.id)
      .flush({ members: [member] });
    await type('@alice');
    await type('@alic');
    await vi.advanceTimersByTimeAsync(200);
    peer.expectNone('groups.listMembers');
    expect(composer['candidates']()).toEqual([member]);
    await vi.advanceTimersByTimeAsync(30_000);
    await type('@alic');
    await vi.advanceTimersByTimeAsync(200);
    const expired = peer.expect(
      'groups.listMembers',
      (params) => params['q'] === 'alic' && params['chatId'] === wireChat.id,
    );
    composer.reset();
    expired.flush({ members: [{ ...member, username: 'late' }] });
    expect(composer['candidates']()).toEqual([]);
    vi.useRealTimers();
  });

  it('keeps the list while composing and lets the user pick a matching member before commit', async () => {
    await searchMention('', [alice]);
    const input = await composer['textarea']()!.getInputElement();
    const list = fixture.nativeElement.querySelector('.mentions');
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    for (const value of ['@a', '@al']) {
      input.value = value;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    }
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.mentions')).toBe(list);
    expect(composer['selectedSuggestion']()).toBeUndefined();
    const request = await mentionRequest('al');
    request.flush({ members: [alice] });
    fixture.detectChanges();
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', isComposing: true }));
    expect(composer.text()).toBe('@al');
    list.querySelector('ion-item.selected').click();
    expect(composer.text()).toBe('@[uid:42] ');
    expect(composer['candidates']()).toEqual([]);
    expect(submitted).not.toHaveBeenCalled();
  });

  it('uses the final caret on compositionend without requiring another input event', async () => {
    vi.useFakeTimers();
    const input = await composer['textarea']()!.getInputElement();
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.value = '@zhong';
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    const previous = await mentionRequest('zhong');
    input.value = '@中';
    input.setSelectionRange(1, 2);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    const current = await mentionRequest('中');
    const member = { ...alice, username: '中文' };
    current.flush({ members: [member] });
    previous.flush({ members: [alice] });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.mentions ion-item.selected')?.textContent).toContain('中文');
    expect(composer.text()).toBe('@中');
  });

  it('reuses a pending IME query on commit and cancels it when mentions are disabled', async () => {
    vi.useFakeTimers();
    const input = await composer['textarea']()!.getInputElement();
    input.value = '@中';
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    await vi.advanceTimersByTimeAsync(200);
    const query = peer.expect(
      'groups.listMembers',
      (params) => params['q'] === '中' && params['chatId'] === wireChat.id,
    );
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(200);
    peer.expectNone('groups.listMembers');
    fixture.componentRef.setInput('mentionsEnabled', false);
    fixture.detectChanges();
    query.flush({ members: [{ uid: 2, username: 'late', gender: 0, role: GroupRole.member, joinedAt: '' }] });
    expect(composer['candidates']()).toEqual([]);
    await composer['changed']('@中');
    await vi.advanceTimersByTimeAsync(200);
    peer.expectNone('groups.listMembers');
    vi.useRealTimers();
  });

  it('captures only the current mentions with their displayed names and member information', async () => {
    const member = {
      uid: 42,
      gender: 1,
      username: '当前昵称很长',
      role: GroupRole.member,
      speakingMode: SpeakingMode.unrestricted,
      joinedAt: testMessage.createdAt,
    };
    await searchMention('当', [member]);
    fixture.nativeElement.querySelector('.mentions ion-item').click();
    composer.text.set(composer.text() + '@[uid:42] @[uid:99]');
    composer['submit']();
    const mentions = submitted.mock.calls[0][0].mentions;
    expect(mentions).toEqual([
      { uid: 42, gender: 1, username: member.username, avatarUrl: undefined, userGroup: undefined },
      { uid: 99, gender: 0, username: 'User 99' },
    ] satisfies MentionInfo[]);
    composer.text.set('不再包含提及');
    composer['submit']();
    expect(submitted.mock.calls[1][0].mentions).toEqual([]);
    expect(mentions?.[0].username).toBe('当前昵称很长');
  });

  it('inserts avatar mentions at the selection while preserving existing mention identities', async () => {
    fixture.componentRef.setInput('mentionsEnabled', false);
    const sender = { uid: 42, name: 'Timeline User', gender: 1 };
    composer.text.set('hello replace tail');
    fixture.detectChanges();
    const input = await composer['textarea']()!.getInputElement();
    input.setSelectionRange(6, 13);
    await composer.insertMention(sender);
    fixture.detectChanges();
    expect(composer.text()).toBe('hello @[uid:42]  tail');
    expect(composer['display']().text).toBe('hello @Timeline User  tail');
    expect(input.selectionStart).toBe(21);

    input.setSelectionRange(0, 0);
    await composer.insertMention({ uid: 7, name: 'Other User', gender: 0 });
    expect(composer.text()).toBe('@[uid:7] hello @[uid:42]  tail');
    composer['submit']();
    expect(submitted.mock.calls[0][0].mentions).toEqual([
      { uid: 7, username: 'Other User', gender: 0 },
      { uid: 42, username: 'Timeline User', gender: 1 },
    ]);
  });

  it('preserves the draft when speaking restrictions prevent avatar mentions', async () => {
    fixture.componentRef.setInput('restriction', SpeakingMode.readOnly);
    composer.text.set('keep this draft');
    fixture.detectChanges();
    await composer.insertMention({ uid: 42, name: 'Timeline User', gender: 1 });
    expect(composer.text()).toBe('keep this draft');
  });

  it.each([
    ['deleteContentBackward', 14, 14, 'x @[uid:7] y'],
    ['deleteContentForward', 2, 2, 'x @[uid:7] y'],
    ['deleteContentBackward', 8, 8, 'x @[uid:7] y'],
    ['deleteContentForward', 8, 8, 'x @[uid:7] y'],
    ['deleteContentBackward', 8, 16, 'x  y'],
    ['deleteByCut', 8, 10, 'x @[uid:7] y'],
  ] as const)('deletes whole mention identities for %s at %i–%i', async (inputType, start, end, expected) => {
    edit({
      ...testMessage,
      mentions: [
        { uid: 42, username: 'Alice Smith', gender: 0 },
        { uid: 7, username: 'Bob', gender: 0 },
      ],
    });
    composer.text.set('x @[uid:42]@[uid:7] y');
    fixture.detectChanges();
    await fixture.whenStable();
    const input = await composer['textarea']()!.getInputElement();
    input.setSelectionRange(start, end);
    input.dispatchEvent(new InputEvent('beforeinput', { inputType, bubbles: true }));
    // jsdom has no native editing default; apply the browser's selected-range deletion.
    input.setRangeText('', input.selectionStart, input.selectionEnd, 'start');
    await composer['changed'](input.value, new InputEvent('input', { inputType }));
    expect(composer.text()).toBe(expected);
  });

  it('retains editing mention names in the emitted snapshot', () => {
    const mentions = [{ uid: 42, gender: 1, username: '原消息名字' }];
    edit({ ...testMessage, mentions });
    composer.text.set('@[uid:42]');
    composer['submit']();
    expect(submitted.mock.calls[0][0].mentions).toEqual(mentions);
  });

  it.each([false, true])('rejects empty or whitespace-only content when editing is %s', (editing) => {
    if (editing) {
      edit({ ...testMessage, attachments: [existing] });
      composer['removeExisting'](existing.id);
    }
    for (const text of ['', '  \n ']) {
      composer.text.set(text);
      expect(composer['canSend']()).toBe(false);
      composer['submit']();
    }
    expect(submitted).not.toHaveBeenCalled();
  });

  it('keeps text submission and attachment selection blocked during recording', () => {
    const recorder = fixture.debugElement.query(By.directive(VoiceRecorder)).componentInstance as VoiceRecorder;
    recorder.active.set(true);
    fixture.detectChanges();
    expect(composer.voiceActive()).toBe(true);
    expect(fixture.nativeElement.querySelector('.attach-button').disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('.input-wrapper').hidden).toBe(true);
    composer.text.set('录音中的文字');
    expect(composer['canSend']()).toBe(false);
    composer['submit']();
    expect(submitted).not.toHaveBeenCalled();
    composer.voiceActive.set(false);
    composer['submit']();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.text,
      attachmentIds: [],
      uploads: [],
      mentions: [],
    });
  });

  it('preserves image/video-only editing and hides voice and sticker controls', () => {
    edit();
    expect(composer['addFile'](new File(['file'], 'note.txt'), AttachmentUploadPurpose.file)).toBeUndefined();
    expect(composer['addFile'](new File(['voice'], 'voice.m4a'), AttachmentUploadPurpose.voice)).toBeUndefined();
    expect(composer['unsupported']()).toBe(true);
    composer['sendVoice'](new File(['voice'], 'voice.m4a'));
    expect(composer['useVoice']()).toBe(false);
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(VoiceRecorder))).toBeNull();
    expect(fixture.nativeElement.querySelector('.sticker-button')).toBeNull();
    expect(submitted).not.toHaveBeenCalled();
    peer.expectNone('attachments.getConfig');
    composer.text.set('修改');
    composer['submit']();
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      messageType: MessageType.text,
      attachmentIds: [],
      uploads: [],
      mentions: [],
    });
  });
  it('keeps text and attachment ownership when a blocked DM cannot send', () => {
    fixture.componentRef.setInput('relationship', { canDm: false, blocking: true });
    composer.text.set('稍后发送');
    composer['existing'].set([existing]);
    fixture.detectChanges();
    composer['submit']();
    expect(submitted).not.toHaveBeenCalled();
    expect(composer.text()).toBe('稍后发送');
    expect(composer['existing']()).toEqual([existing]);
    expect(composer['blocked']()).toBe(true);
    expect(composer['canSend']()).toBe(true);
    fixture.componentRef.setInput('relationship', { canDm: true });
    fixture.detectChanges();
    composer['submit']();
    expect(submitted).toHaveBeenCalledOnce();
  });
  it.each([
    [SpeakingMode.readOnly, '当前禁止发言'],
    [SpeakingMode.threadsOnly, '仅限话题内发言'],
    [SpeakingMode.repliesOnly, '仅可回复已有话题'],
  ])('disables composition and retains drafts and attachments under %s', (mode, reason) => {
    const textarea = fixture.nativeElement.querySelector('ion-textarea');
    const microphone = fixture.nativeElement.querySelector('.microphone');
    expect(microphone.disabled).toBe(false);
    fixture.componentRef.setInput('restriction', mode);
    fixture.detectChanges();
    expect(microphone.disabled).toBe(true);
    expect(textarea.disabled).toBe(true);
    expect(textarea.placeholder).toContain(reason);
    expect(fixture.nativeElement.querySelector('.restriction-placeholder').textContent).toBe(reason);
    expect(fixture.nativeElement.querySelector('.attach-button').disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('.sticker-button').disabled).toBe(true);
    fixture.componentRef.setInput('restriction', undefined);
    fixture.detectChanges();
    expect(microphone.disabled).toBe(false);
    composer.text.set('限制解除后发送');
    composer['existing'].set([existing]);
    fixture.componentRef.setInput('restriction', mode);
    fixture.detectChanges();
    composer['submit']();
    composer['files'](
      { target: { files: [new File(['x'], 'blocked.txt')], value: '' } } as unknown as Event,
      AttachmentUploadPurpose.file,
    );
    expect(submitted).not.toHaveBeenCalled();
    expect(composer.text()).toBe('限制解除后发送');
    expect(composer['existing']()).toEqual([existing]);
    expect(composer['selectedUploads']()).toHaveLength(0);
    expect(fixture.nativeElement.querySelector('ion-textarea')).toBe(textarea);
    expect(textarea.value).toBe('');
    expect(textarea.placeholder).toContain(reason);
    expect(fixture.nativeElement.querySelector('.restriction-placeholder').textContent).toBe(reason);
    expect(fixture.nativeElement.querySelector('.send-button').disabled).toBe(true);
    fixture.componentRef.setInput('restriction', undefined);
    fixture.detectChanges();
    expect(textarea.disabled).toBe(false);
    expect(textarea.value).toBe('限制解除后发送');
    expect(fixture.nativeElement.querySelector('.attach-button').disabled).toBe(false);
    expect(fixture.nativeElement.querySelector('.sticker-button').disabled).toBe(false);
    composer['submit']();
    expect(submitted).toHaveBeenCalledOnce();
  });
  it('replaces the composer placeholder with the user group restriction and restores the draft when lifted', () => {
    composer.text.set('保留草稿');
    fixture.detectChanges();
    const textarea = fixture.nativeElement.querySelector('ion-textarea');
    fixture.componentRef.setInput('groupChatWriteRestricted', true);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('ion-textarea')).toBe(textarea);
    expect(textarea.disabled).toBe(true);
    expect(textarea.value).toBe('');
    expect(textarea.placeholder).toBe('当前用户组禁止发言');
    expect(fixture.nativeElement.querySelector('.input-row .restriction-placeholder').textContent.trim()).toBe(
      '当前用户组禁止发言',
    );
    expect(fixture.nativeElement.querySelector('.attach-button').disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('.send-button').disabled).toBe(true);
    composer['submit']();
    expect(submitted).not.toHaveBeenCalled();
    expect(composer.text()).toBe('保留草稿');

    fixture.componentRef.setInput('groupChatWriteRestricted', false);
    fixture.detectChanges();
    expect(textarea.disabled).toBe(false);
    expect(textarea.placeholder).toBe('输入消息');
    expect(textarea.value).toBe('保留草稿');
    expect(fixture.nativeElement.querySelector('.restriction-placeholder')).toBeNull();
  });

  it('selects mention candidates before Enter can send and leaves IME composition alone', async () => {
    const first = {
      uid: 2,
      username: '甲',
      gender: 0,
      role: GroupRole.member,
      speakingMode: SpeakingMode.unrestricted,
      joinedAt: '',
    };
    const second = { ...first, uid: 3, username: '乙' };
    await searchMention('', [first, second]);
    composer['key'](new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    fixture.detectChanges();
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
    expect(composer.text()).toBe('@');
    expect(submitted).not.toHaveBeenCalled();
    document.body.append(fixture.nativeElement);
    fixture.nativeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(composer['candidates']()).toEqual([]);
    await searchMention('乙', [first, second]);
    composer['key'](new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    fixture.detectChanges();
    composer['key'](new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(composer.text()).toBe('@[uid:3] ');
    expect(submitted).not.toHaveBeenCalled();
  });
});

describe('Message composer keyboard', () => {
  let peer: RpcTestPeer;
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideChahuaBaseUrl('/_api'), provideRpcTesting()],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });
  describe('attachment menu', () => {
    let fixture: ComponentFixture<MessageComposer>;
    beforeEach(async () => {
      fixture = TestBed.createComponent(MessageComposer);
      fixture.componentRef.setInput('chatId', testChat.id);
      fixture.detectChanges();
      await fixture.whenStable();
    });
    afterEach(() => {
      fixture.destroy();
      vi.restoreAllMocks();
    });

    it('opens immediately without blurring the composer or focusing the menu', async () => {
      const input = document.createElement('textarea');
      fixture.nativeElement.append(input);
      input.focus();
      const blur = vi.spyOn(input, 'blur');
      vi.spyOn(fixture.componentInstance['textarea']()!, 'getInputElement').mockResolvedValue(input);
      const menu: HTMLDivElement = fixture.nativeElement.querySelector('.attachment-menu');
      const present = vi.fn();
      menu.showPopover = present;
      const button: HTMLButtonElement = fixture.nativeElement.querySelector('.attach-button');
      const down = new Event('pointerdown', { bubbles: true, cancelable: true });
      button.dispatchEvent(down);
      button.click();

      expect(down.defaultPrevented).toBe(true);
      expect(present).toHaveBeenCalledOnce();
      await fixture.whenStable();
      expect(blur).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
    });

    it.each([
      ['media', 0],
      ['files', 1],
    ] as const)('blurs before opening the %s picker and stays blurred on cancel', async (_kind, index) => {
      const input = document.createElement('textarea');
      fixture.nativeElement.append(input);
      input.focus();
      vi.spyOn(fixture.componentInstance['textarea']()!, 'getInputElement').mockResolvedValue(input);
      const menu: HTMLDivElement = fixture.nativeElement.querySelector('.attachment-menu');
      menu.hidePopover = vi.fn();
      const picker: HTMLInputElement = fixture.nativeElement.querySelectorAll('input[type="file"]')[index];
      const focusAtPickerOpen: boolean[] = [];
      const choose = vi.spyOn(picker, 'click').mockImplementation(() => {
        focusAtPickerOpen.push(document.activeElement === input);
      });
      const item = menu.querySelectorAll('ion-item')[index];
      item.click();

      // Native pickers can suspend the page before queued microtasks run.
      expect(choose).toHaveBeenCalledOnce();
      expect(focusAtPickerOpen).toEqual([false]);
      expect(fixture.componentInstance.hasUnsavedMedia()).toBe(true);
      expect(menu.hidePopover).toHaveBeenCalledOnce();
      await fixture.whenStable();
      expect(document.activeElement).not.toBe(input);
      picker.dispatchEvent(new Event('cancel', { bubbles: true }));
      await fixture.whenStable();
      expect(fixture.componentInstance.hasUnsavedMedia()).toBe(false);
      expect(document.activeElement).not.toBe(input);
    });

    describe('Android picker window', () => {
      let originalPlatforms: ReturnType<typeof getPlatforms>;
      let viewport: EventTarget;
      let picker: HTMLInputElement;
      let input: HTMLTextAreaElement;
      let choose: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        const platforms = getPlatforms();
        originalPlatforms = [...platforms];
        platforms.splice(0, platforms.length, 'android', 'mobile');
        viewport = new EventTarget();
        vi.stubGlobal('visualViewport', viewport);
        const menu: HTMLDivElement = fixture.nativeElement.querySelector('.attachment-menu');
        menu.hidePopover = vi.fn();
        picker = fixture.nativeElement.querySelector('input[type="file"]');
        choose = vi.spyOn(picker, 'click').mockImplementation(() => {});
        input = document.createElement('textarea');
        fixture.nativeElement.append(input);
        input.focus();
        vi.useFakeTimers();
      });
      afterEach(() => {
        fixture.destroy();
        const platforms = getPlatforms();
        platforms.splice(0, platforms.length, ...originalPlatforms);
        vi.useRealTimers();
        vi.unstubAllGlobals();
      });
      const pick = () => {
        const menu: HTMLDivElement = fixture.nativeElement.querySelector('.attachment-menu');
        fixture.componentInstance['pickAttachment'](menu, picker);
      };

      it('waits for keyboard dismissal and the final WebView resize before opening the picker', () => {
        pick();
        expect(document.activeElement).not.toBe(input);
        expect(choose).not.toHaveBeenCalled();
        for (let i = 0; i < 6; i++) {
          vi.advanceTimersByTime(100);
          // WebView may resize its native window, visual viewport, or pan it.
          [window, viewport, viewport][i % 3].dispatchEvent(new Event(i % 3 === 2 ? 'scroll' : 'resize'));
          expect(choose).not.toHaveBeenCalled();
        }
        vi.advanceTimersByTime(149);
        expect(choose).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(choose).toHaveBeenCalledOnce();
        viewport.dispatchEvent(new Event('resize'));
        vi.advanceTimersByTime(1000);
        expect(choose).toHaveBeenCalledOnce();
      });

      it('keeps a dismissal interval even when WebView reports its resize immediately', () => {
        pick();
        viewport.dispatchEvent(new Event('resize'));
        vi.advanceTimersByTime(399);
        expect(choose).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(choose).toHaveBeenCalledOnce();
      });

      it('opens within user activation when WebView emits no resize events', () => {
        pick();
        vi.advanceTimersByTime(400);
        expect(choose).toHaveBeenCalledOnce();
      });

      it('bounds the wait when viewport events keep arriving', () => {
        pick();
        for (let i = 0; i < 9; i++) {
          vi.advanceTimersByTime(100);
          viewport.dispatchEvent(new Event('resize'));
          expect(choose).not.toHaveBeenCalled();
        }
        vi.advanceTimersByTime(100);
        expect(choose).toHaveBeenCalledOnce();
      });

      it.each(['reset', 'destroy', 'focus', 'reopen'] as const)('cancels a pending picker on %s', (action) => {
        const remove = vi.spyOn(viewport, 'removeEventListener');
        pick();
        if (action === 'reset') fixture.componentInstance.reset();
        else if (action === 'destroy') fixture.destroy();
        else if (action === 'focus') input.focus();
        else {
          const menu: HTMLDivElement = fixture.nativeElement.querySelector('.attachment-menu');
          menu.showPopover = vi.fn();
          fixture.componentInstance['openAttachments'](menu, fixture.nativeElement.querySelector('.attach-button'));
        }
        expect(remove).toHaveBeenCalledWith('resize', expect.any(Function));
        vi.advanceTimersByTime(1000);
        expect(choose).not.toHaveBeenCalled();
      });

      it('opens immediately when the composer was already unfocused', () => {
        input.blur();
        pick();
        expect(choose).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(1000);
        expect(choose).toHaveBeenCalledOnce();
      });
    });

    it('dismisses the open attachment menu when the composer resets', () => {
      const menu: HTMLDivElement = fixture.nativeElement.querySelector('.attachment-menu');
      vi.spyOn(menu, 'matches').mockReturnValue(true);
      menu.hidePopover = vi.fn();
      fixture.componentInstance.reset();
      expect(menu.hidePopover).toHaveBeenCalledOnce();
    });

    it('prevents menu pointer interactions from moving focus before click', () => {
      const menu: HTMLElement = fixture.nativeElement.querySelector('.attachment-menu');
      const down = new Event('pointerdown', { bubbles: true, cancelable: true });
      menu.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    });
  });

  it.each([
    ['desktop', ['desktop'], true],
    ['iOS', ['ios', 'mobile'], false],
    ['iPadOS', ['ios', 'ipad'], false],
    ['Android', ['android', 'mobile'], false],
  ] as const)('uses the operating system on %s even when hover capability changes', (_name, system, sends) => {
    const platforms = getPlatforms();
    const original = [...platforms];
    platforms.splice(0, platforms.length, ...system);
    const fixture = TestBed.createComponent(MessageComposer);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    const composer = fixture.componentInstance;
    const submit = vi.spyOn(composer as unknown as { submit(): void }, 'submit').mockImplementation(() => {});
    try {
      for (const hover of [false, true]) {
        vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: hover }));
        const key = (options: KeyboardEventInit = {}) => {
          const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...options });
          composer['key'](event);
          return event.defaultPrevented;
        };
        expect(key({ shiftKey: true })).toBe(false);
        expect(key({ isComposing: true })).toBe(false);
        expect(key({ keyCode: 229 })).toBe(false);
        expect(key()).toBe(sends);
      }
      expect(submit).toHaveBeenCalledTimes(sends ? 2 : 0);
    } finally {
      fixture.destroy();
      platforms.splice(0, platforms.length, ...original);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});
