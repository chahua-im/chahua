import { AttachmentState } from '../../../generated/models';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { ChatAttachmentKindFilter } from '../../../generated/models';
import { vi } from 'vitest';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testChat, testMessage, wireChat, wireMessage } from '../../api/testing';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { MediaKind } from '../../messages/message-attachments/media-kind';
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
  sender: wireMessage.sender,
};
const video = {
  ...photo,
  id: '9007199254744002',
  kind: 'video/mp4',
  url: 'https://media.invalid/video.mp4',
  fileName: 'video.mp4',
  order: 1,
};
const second = { ...photo, id: '9007199254744003', url: 'https://media.invalid/second.jpg', order: 2 };

describe('ChatAttachments media viewer', () => {
  let peer: RpcTestPeer;
  const create = vi.fn().mockResolvedValue(true);
  beforeEach(() => {
    create.mockClear();
    TestBed.configureTestingModule({
      providers: [provideRpcTesting(), provideRouter([])],
    });
    vi.spyOn(TestBed.inject(Router), 'navigate').mockImplementation(create);
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => peer.verify());
  async function open() {
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    peer
      .expect('attachments.listForChat', { chatId: wireChat.id, kind: ChatAttachmentKindFilter.image, limit: 36 })
      .flush({ attachments: [{ ...second }, { ...photo, id: '9007199254744004', messageId: '9007199254741005' }] });
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }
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
    const operation = fixture.componentInstance['view'](fixture.componentInstance['items']()[0]);
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      ...wireMessage,
      attachments: [{ ...photo, state: AttachmentState.unavailable }, second],
    });
    await operation;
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
  it('offers a retry on the clicked tile if its message cannot be read', async () => {
    const fixture = await open();
    const item = fixture.componentInstance['items']()[0];
    const operation = fixture.componentInstance['view'](item);
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).error(1503);
    await operation;
    expect(create).not.toHaveBeenCalled();
    expect(fixture.componentInstance['openFailed']()).toBe(true);
    expect(fixture.componentInstance['opening']()).toBeUndefined();
    const retry = fixture.componentInstance['view'](item);
    peer
      .expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id })
      .flush({ ...wireMessage, attachments: [{ ...second }] });
    await retry;
    expect(create).toHaveBeenCalledOnce();
    expect(fixture.componentInstance['openFailed']()).toBe(false);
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

  it.each([wireMessage.id, '9007199254741001'])('locates an attachment directly inside thread %s', async (threadId) => {
    const navigate = vi.spyOn(TestBed.inject(ConversationNavigation), 'open').mockResolvedValue(true);
    const fixture = TestBed.createComponent(ChatAttachments);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('threadId', encodeId(threadId));
    fixture.componentRef.setInput('kind', ChatAttachmentKindFilter.video);
    fixture.detectChanges();
    peer
      .expect('attachments.listForChat', {
        chatId: wireChat.id,
        threadId,
        kind: ChatAttachmentKindFilter.video,
        limit: 36,
      })
      .flush({ attachments: [video] });
    await fixture.whenStable();
    const operation = fixture.componentInstance['locate'](fixture.componentInstance['items']()[0]);
    peer.expectNone('messages.get');
    await operation;
    expect(create).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(testChat.id, encodeId(threadId), testMessage.id);
  });

  it('does not navigate from a stale attachment after switching media tabs', async () => {
    const fixture = await open();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const operation = fixture.componentInstance['locate'](fixture.componentInstance['items']()[0]);
    const request = peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });
    fixture.componentRef.setInput('kind', ChatAttachmentKindFilter.video);
    fixture.detectChanges();
    peer
      .expect('attachments.listForChat', { chatId: wireChat.id, kind: ChatAttachmentKindFilter.video, limit: 36 })
      .flush({ attachments: [] });
    request.flush(structuredClone(wireMessage));
    await operation;
    expect(navigate).not.toHaveBeenCalled();
    expect(fixture.componentInstance['locateFailed']()).toBe(false);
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
