import { LinkPreviewInputStatus } from '../../../generated/models';
import { AccountStorage } from '../../storage/account-storage';
import { Location } from '@angular/common';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router } from '@angular/router';
import {
  IonActionSheet,
  IonPopover,
  IonRouterOutlet,
  IonTextarea,
  iosTransitionAnimation,
  NavController,
  ToastController,
} from '@ionic/angular';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { timeOutline } from 'ionicons/icons';
import { RpcTestPeer } from '../../api/rpc-testing';
import { RpcConnectionFailure } from '../../api/rpc-transport';
import { RpcErrorCode } from '../../api/rpc-error';
import { StickerPicker } from '../../messages/sticker-picker/sticker-picker';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { DiscardChanges, DiscardReason } from '../../navigation/discard-changes';
import {
  AttachmentUploadPurpose,
  GroupKind,
  GroupRole,
  MessageType,
  NotificationType,
  ServerWsMessageType,
  SpeakingMode,
  type MessageResponse,
  type ServerWsMessage,
} from '../../../generated/models';
import { Connection } from '../../api/connection';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage } from '../../api/testing';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatChangeKind, ChatStore } from '../../chats/chat-store';
import { ForwardPicker } from '../../messages/forward-picker/forward-picker';
import { forwardSourceMessage } from '../../messages/forwarding';
import { MessageDelivery } from '../../messages/message-delivery';
import { MessageAction } from '../../messages/message-menu/message-menu';
import { MessageOutbox } from '../../messages/message-outbox';
import { Message, type MessageContent } from '../../messages/message/message';
import { UploadStatus, type AttachmentUpload } from '../../messages/upload';
import { SessionStore } from '../../session/session-store';
import { OutboxStorage, type OutboxRecord } from '../../storage/outbox-storage';
import { ConversationTargetKind, MessageNavigation } from '../conversation-navigation';
import { ConversationError, PageDirection } from '../conversation-store';
import { DraftStore } from '../draft-store';
import { ConversationPage } from './conversation.page';
import { setupConversationPage, otherSender, deferred } from './page.testing';

describe('ConversationPage', () => {
  let component: ConversationPage;
  let fixture: ComponentFixture<ConversationPage>;
  let peer: RpcTestPeer;
  let incoming: Subject<MessageResponse>;
  let events: Subject<ServerWsMessage>;
  let realtime: ReturnType<typeof mockRealtime>;
  let scroll: HTMLElement;
  const {
    current,
    avatars,
    dmDetails,
    flushRead,
    threadRead,
    settleMetadata,
    otherConversationId,
    otherConversationMessage,
    renderHistory,
    createPage,
    enterThread,
    reenter,
  } = setupConversationPage();
  beforeEach(() => {
    ({ component, fixture, peer, incoming, events, realtime, scroll } = current());
  });

  it('folds blocked runs, keeps thread links and anchors, and leaves arrivals folded after expansion', async () => {
    const blocks = TestBed.inject(BlockedGroupMessages);
    blocks.setEnabled(true);
    fixture.detectChanges();
    peer.expect('blocks.list').flush({ blocks: [2, 3].map((uid) => ({ user: { uid, gender: 0 }, since: '' })) });
    const send = (index: number, uid: number, root = false) => {
      const id = encodeId(String(9007199254741003n + BigInt(index)));
      incoming.next({
        ...testMessage,
        id,
        clientGeneratedId: 'blocked-' + index,
        sender: { ...otherSender, uid },
        message: '隐藏正文' + index,
        reactions: [{ emoji: '👍', count: 1, reactors: [{ uid: 2 }] }],
        threadInfo: root ? { replyCount: 12 } : undefined,
      });
      return id;
    };
    const first = send(1, 2);
    const second = send(2, 3);
    const root = send(3, 2, true);
    send(4, 2);
    const buttons = () => Array.from(fixture.nativeElement.querySelectorAll('.blocked-toggle')) as HTMLButtonElement[];
    await renderHistory();
    expect(buttons()).toHaveLength(3);
    expect(buttons()[0].textContent).toContain('2 条被屏蔽用户的消息');
    expect(fixture.nativeElement.textContent).not.toContain('隐藏正文');
    expect(component['timeline'].messageElement(first)).toBe(component['timeline'].messageElement(second));
    expect(component['selection']['selectionCandidates']().indices.has(second)).toBe(false);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    component['timeline']
      .messageElement(root)!
      .querySelector('button.thread-entry')!
      .dispatchEvent(new MouseEvent('click'));
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', decodeId(root)]);
    buttons()[0].click();
    buttons()[2].click();
    await renderHistory();
    expect(fixture.nativeElement.textContent).toContain('隐藏正文2');
    expect(fixture.nativeElement.textContent).not.toContain('隐藏正文3');
    expect(component['selection']['selectionCandidates']().indices.has(second)).toBe(true);
    expect(fixture.nativeElement.querySelector('app-message-reactions')).toBeNull();
    send(5, 3);
    await renderHistory();
    expect(fixture.nativeElement.textContent).toContain('隐藏正文4');
    expect(fixture.nativeElement.textContent).not.toContain('隐藏正文5');
    buttons()[0].click();
    await renderHistory();
    expect(fixture.nativeElement.textContent).not.toContain('隐藏正文2');
    blocks.setBlocked(2, false);
    await renderHistory();
    expect(fixture.nativeElement.textContent).toContain('隐藏正文3');
    expect(fixture.nativeElement.textContent).not.toContain('隐藏正文2');
    blocks.setEnabled(false);
    await renderHistory();
    expect(buttons()).toHaveLength(0);
    expect(fixture.nativeElement.textContent).toContain('隐藏正文5');
  });

  it('filters blocked reactors and known jump targets locally without losing mixed or unsampled reactions', async () => {
    const blocks = TestBed.inject(BlockedGroupMessages);
    blocks.setEnabled(true);
    fixture.detectChanges();
    const reactors = [2, 3, 4, 5, 6].map((uid) => ({ uid }));
    peer.expect('blocks.list').flush({ blocks: reactors.map(({ uid }) => ({ user: { uid, gender: 0 }, since: '' })) });
    const hidden = encodeId('9007199254741004');
    const mixed = encodeId('9007199254741005');
    const onlyBlocked = { emoji: '❤️', count: 5, reactors };
    incoming.next({
      ...testMessage,
      id: hidden,
      clientGeneratedId: 'hidden',
      sender: { ...otherSender, uid: 2 },
      reactions: [onlyBlocked],
    });
    incoming.next({
      ...testMessage,
      id: mixed,
      clientGeneratedId: 'mixed',
      sender: { ...otherSender, uid: 7 },
      reactions: [
        onlyBlocked,
        { emoji: '👍', count: 2, reactors: [{ uid: 2 }, { uid: 1 }], reactedByMe: true },
        { emoji: '🎉', count: 7, reactors },
      ],
    });
    await renderHistory();
    const reactions = () => component['timeline'].messageElement(mixed)!.querySelectorAll('.reaction');
    expect(reactions()).toHaveLength(2);
    expect(reactions()[0].classList.contains('reacted')).toBe(true);
    expect(reactions()[0].querySelectorAll('.reactor')).toHaveLength(1);
    expect(reactions()[1].querySelector('.overflow')?.textContent).toBe('+2');
    for (const notificationType of [NotificationType.mention, NotificationType.reply, NotificationType.reaction])
      events.next({
        type: ServerWsMessageType.notification,
        payload: { notificationType, chatId: testChat.id, actorUid: 2, messageId: hidden },
      });
    component['attention']['mentionJumpIds'].set([mixed, hidden]);
    component['attention']['applyReactionSnapshot']([mixed, hidden]);
    expect(component['attention'].mentionRemaining()).toBe(1);
    expect(component['attention'].reactionRemaining()).toBe(1);
    blocks.setEnabled(false);
    expect(component['attention'].mentionRemaining()).toBe(2);
    expect(component['attention'].reactionRemaining()).toBe(2);
    await renderHistory();
    expect(reactions()).toHaveLength(3);
    peer.expectNone('reactions.list');
  });

  it('preserves explicit link-preview choices when editing a recovered message', async () => {
    realtime.connected.set(false);
    const url = 'https://example.com/';
    const body = {
      clientGeneratedId: crypto.randomUUID(),
      messageType: MessageType.text,
      attachmentIds: [],
      message: url,
      metadata: { linkPreviews: [{ url, status: LinkPreviewInputStatus.disabled }] },
    };
    const expiresAt = Date.now() + 3600000;
    const record = {
      expiresAt,
      save: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../../storage/outbox-storage').OutboxRecord;
    const outbox = TestBed.inject(MessageOutbox);
    outbox['restore'](record, {
      chatId: testChat.id,
      expiresAt,
      body,
      revision: 0,
      failed: false,
      retryable: true,
      cancelled: false,
    });
    const row = outbox.items().find((item) => item.clientGeneratedId === body.clientGeneratedId)!;
    expect(row.body.metadata?.linkPreviews).toEqual([{ url, status: LinkPreviewInputStatus.disabled }]);
    component['editor'].startEdit(row);
    expect(component['editor']['hasEditChanges']()).toBe(false);
    component['editor'].updateDraft(url + ' edited');
    await component['editor'].sendMessage();
    expect(row.body.metadata?.linkPreviews).toEqual([{ url, status: LinkPreviewInputStatus.disabled }]);
    component['editor'].startEdit(row);
    component['editor'].setLinkChoices([]);
    expect(component['editor']['hasEditChanges']()).toBe(true);
    await component['editor'].sendMessage();
    expect(row.body.metadata?.linkPreviews).toEqual([{ url, status: LinkPreviewInputStatus.enabled }]);
  });
  async function openStickers() {
    fixture.nativeElement.querySelector('.sticker-button').click();
    fixture.detectChanges();
    peer.expect('stickers.listFavorites').flush({ stickers: [] });
    peer.expect('stickers.listSubscribedPacks').flush({ packs: [] });
    peer.expect('stickers.listOwnedPacks').flush({ packs: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.debugElement.query(By.directive(StickerPicker));
  }

  it.each([false, true])(
    'settles an edit and refused recall in either order (recall first: %s)',
    async (recallFirst) => {
      const present = vi.fn();
      vi.spyOn(TestBed.inject(ToastController), 'create').mockResolvedValue({
        present,
      } as unknown as HTMLIonToastElement);
      const outbox = component['outbox'];
      const composition = { messageType: MessageType.text, attachmentIds: [] };
      const item = outbox.enqueueEdit(testMessage, undefined, '已确认的编辑', composition);
      const patch = peer.expect('messages.edit');
      outbox.edit(item, '尚未发出的下一版', composition);
      await component['editor'].startEdit(item);
      expect(component['editor'].editing()).toBeDefined();
      const recall = outbox.cancel(item);
      const deletion = peer.expect('messages.delete');
      fixture.detectChanges();
      expect(component['editor'].editing()).toBeUndefined();
      const row = () => fixture.nativeElement.querySelector(`[data-message-id="${wireMessage.id}"]`);
      expect(row()).toBeNull();
      if (recallFirst) {
        deletion.error(RpcErrorCode.Forbidden);
        await recall;
        fixture.detectChanges();
        expect(row()?.textContent).toContain(testMessage.message);
        expect(outbox.hasUnfinishedChanges()).toBe(true);
      }
      patch.flush({ ...wireMessage, message: '已确认的编辑', isEdited: true });
      await item.operation;
      if (!recallFirst) {
        fixture.detectChanges();
        expect(row()).toBeNull();
        deletion.error(RpcErrorCode.Forbidden);
        await recall;
      }
      fixture.detectChanges();
      expect(row()?.textContent).toContain('已确认的编辑');
      expect(present).toHaveBeenCalledOnce();
      expect(outbox.hasUnfinishedChanges()).toBe(false);
      peer.expectNone('messages.edit');
      peer.expectNone('messages.delete');
    },
  );

  it('shows a stopped connection as text and keeps the pending message retry disabled', async () => {
    realtime.connected.set(false);
    realtime.failure.set(RpcConnectionFailure.HandshakeRejected);
    component['editor'].startEdit(testMessage);
    component['editor'].updateDraft('本地编辑');
    await component['editor'].sendMessage();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const retry = root.querySelector<HTMLButtonElement>('.retry-button')!;
    expect(retry.disabled).toBe(true);
    retry.click();
    const status = root.querySelector('.conversation-heading .connection-status')!;
    expect(status.textContent.trim()).toBe('无法建立连接');
    expect(status.querySelector('button')).toBeNull();
    expect(root.querySelector('app-message')?.textContent).toContain('本地编辑');
    expect(component['outbox'].hasUnfinishedChanges()).toBe(true);
    peer.expectNone('messages.edit');
  });

  it('uses the presence line for disconnection and slow catch-up without remounting the presence or messages', async () => {
    const header = fixture.nativeElement.querySelector('.conversation-heading') as HTMLElement;
    const presence = header.querySelector('app-group-presence')!;
    const first = fixture.nativeElement.querySelector('app-message');
    realtime.connected.set(false);
    fixture.detectChanges();
    expect(header.querySelector('.connection-status')?.textContent?.trim()).toBe('正在重新连接…');
    expect(presence.classList.contains('status-hidden')).toBe(true);

    realtime.connected.set(true);
    const restored = component['conversation'].reconnect();
    const read = peer.expect('messages.list', { chatId: wireChat.id, after: wireMessage.id, max: 50 });
    vi.useFakeTimers();
    try {
      fixture.detectChanges();
      expect(header.querySelector('.connection-status')).toBeNull();
      vi.advanceTimersByTime(500);
      fixture.detectChanges();
      expect(header.querySelector('.connection-status')?.textContent?.trim()).toBe('正在同步消息…');
    } finally {
      vi.useRealTimers();
    }
    read.flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await restored;
    fixture.detectChanges();
    expect(header.querySelector('.connection-status')).toBeNull();
    expect(header.querySelector('app-group-presence')).toBe(presence);
    expect(presence.classList.contains('status-hidden')).toBe(false);
    expect(fixture.nativeElement.querySelector('app-message')).toBe(first);
  });

  it('keeps the sticker picker and conversation DOM and restores scrolling across the three-column breakpoint', async () => {
    const picker = await openStickers();
    const grid = picker.nativeElement.querySelector('.sticker-grid');
    const libraryScroll = picker.nativeElement.querySelector('.sticker-library') as HTMLElement;
    const message = fixture.nativeElement.querySelector('app-message');
    const composer = component['composer']();
    component['editor'].updateDraft('保留草稿');
    libraryScroll.scrollTop = 120;
    libraryScroll.dispatchEvent(new Event('scroll'));
    const wide = component['header']['wide'];
    for (const matches of [true, false, true]) {
      Object.assign(wide, { matches });
      wide.dispatchEvent(new Event('change'));
      // JSDOM has no layout; simulate scrollTop being clamped during the layout change.
      libraryScroll.scrollTop = 0;
      fixture.detectChanges();
      expect(fixture.nativeElement.classList.contains('details-open')).toBe(matches);
      expect(fixture.nativeElement.querySelector('.sticker-panel').classList.contains('docked')).toBe(matches);
      expect(fixture.debugElement.query(By.directive(StickerPicker)).componentInstance).toBe(picker.componentInstance);
      expect(fixture.nativeElement.querySelector('.sticker-grid')).toBe(grid);
      expect(fixture.nativeElement.querySelector('.sticker-library')).toBe(libraryScroll);
      expect(libraryScroll.scrollTop).toBe(120);
      expect(fixture.nativeElement.querySelector('app-message')).toBe(message);
      expect(component['composer']()).toBe(composer);
      expect(component['editor'].draft()).toBe('保留草稿');
    }
    peer.expectNone('stickers.listFavorites');
    fixture.nativeElement.querySelector('.sticker-panel ion-toolbar app-modal-button button').click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-sticker-picker')).toBeNull();
    expect(fixture.nativeElement.classList.contains('details-open')).toBe(false);
  });

  it('shares the right column with the information panel, including history navigation', async () => {
    component['header'].largeScreen.set(true);
    const panels = TestBed.inject(PanelNavigation);
    const paths = signal([`/chats/chat/${wireChat.id}/info`]);
    Object.defineProperty(panels, 'paths', { value: paths });
    panels.largeScreen.set(true);
    const close = vi.spyOn(panels, 'close').mockImplementation(async () => {
      paths.set([]);
      return true;
    });
    fixture.detectChanges();
    await openStickers();
    expect(close).toHaveBeenCalledOnce();
    expect(component['composer']()!.stickersVisible()).toBe(true);
    paths.set([`/chats/chat/${wireChat.id}/info`]);
    fixture.detectChanges();
    expect(component['composer']()!.stickersVisible()).toBe(false);
    expect(fixture.nativeElement.querySelector('app-sticker-picker')).toBeNull();
  });

  it('applies live restrictions without replacing the composer or draft, and resumes after restoration', async () => {
    component['editor'].updateDraft('保留草稿');
    fixture.detectChanges();
    const composer = fixture.nativeElement.querySelector('app-message-composer');
    const row = fixture.nativeElement.querySelector('app-message');
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        speakingMode: SpeakingMode.readOnly,
      },
    });
    fixture.detectChanges();
    expect(component['composer']()!.restriction()).toBe(SpeakingMode.readOnly);
    expect(fixture.nativeElement.querySelector('app-message-composer')).toBe(composer);
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(component['editor'].draft()).toBe('保留草稿');
    await component['editor'].sendMessage();
    peer.expectNone('messages.send');
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        speakingMode: SpeakingMode.unrestricted,
      },
    });
    expect(component['editor'].speakingRestriction()).toBeUndefined();
    expect(component['editor'].draft()).toBe('保留草稿');
  });

  it('uses list-cached DM information without fetching group permissions, but still loads group details', async () => {
    const store = TestBed.inject(ChatStore);
    store.invalidate();
    store.remember([{ ...testChat, kind: GroupKind.dm }]);
    await component['loadChatInfo']();
    peer.expectNone('groups.get');
    store.remember([testChat]);
    const loading = component['loadChatInfo']();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, speakingMode: SpeakingMode.readOnly });
    await loading;
    expect(component['thread'].canSendMessage()).toBe(false);
  });

  it('retains draft and message nodes while selecting, enforces 100 items, and freezes the submitted selection', () => {
    component['editor'].draft.set('unfinished draft');
    const node = fixture.nativeElement.querySelector('app-message');
    component['selection'].beginSelection(testMessage);
    for (let index = 0; index < 105; index++)
      component['selection'].toggleSelection({ ...testMessage, id: encodeId(String(100 + index)) });
    expect(component['selection'].selectedMessages().size).toBe(100);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBe(node);
    expect(fixture.nativeElement.querySelector('app-message-composer').hidden).toBe(true);
    component['selection'].forwardSelection();
    expect(component['selection'].forwardSources()).toHaveLength(100);
    component['selection'].toggleSelection(testMessage);
    expect(component['selection'].forwardSources()).toHaveLength(100);
    component['selection'].forwardSources.set([]);
    component['selection'].cancelSelection();
    fixture.detectChanges();
    expect(component['editor'].draft()).toBe('unfinished draft');
    expect(fixture.nativeElement.querySelector('app-message')).toBe(node);
  });

  function selectionMessages(first: number, last: number) {
    return Array.from({ length: last - first + 1 }, (_, index) => {
      const id = String(first + index);
      return { ...wireMessage, id, clientGeneratedId: `selection-${id}` };
    });
  }

  async function openSelectionMessages(
    messages: (typeof wireMessage)[],
    { newerCursor, height = 170 }: { newerCursor?: string; height?: number } = {},
  ) {
    const loading = component['conversation'].open(encodeId(messages[0].id));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: messages[0].id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages,
      newerCursor,
    });
    await loading;
    await fixture.whenStable();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    component['scope'].entered = true;
    component['positioning'].clearPosition();
    Object.defineProperties(scroll, {
      clientHeight: { value: height },
      scrollHeight: { value: 1200, configurable: true },
    });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, height));
    measureSelectionMessages();
  }

  function measureSelectionMessages() {
    fixture.detectChanges();
    for (const row of (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
      'app-message[data-message-id]',
    )) {
      const top = (Number(row.dataset['messageId']) - 100) * 100;
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top - scroll.scrollTop, 300, 100));
    }
  }

  it('extends selection in both directions through offscreen and paginated messages', async () => {
    const messages = selectionMessages(100, 109);
    messages[8].messageType = MessageType.system;
    await openSelectionMessages(messages, { newerCursor: '109' });
    const items = component['conversation'].items();
    component['selection'].beginSelection(items[6]);
    component['selection'].toggleSelection(items[4]);
    scroll.scrollTop = 450;
    await component['scroll'].trackScroll();
    fixture.detectChanges();
    const control: HTMLElement = fixture.nativeElement.querySelector('app-selection-range-button');
    const button = control.querySelector<HTMLElement>('ion-button')!;
    expect(control.classList.contains('ion-display-none')).toBe(true);

    scroll.scrollTop = 750;
    fixture.nativeElement.querySelector('ion-content').dispatchEvent(new CustomEvent('ionScroll'));
    await fixture.whenStable();
    component['positioning'].scrolling.scrollEnd();
    fixture.detectChanges();
    expect(control.classList.contains('ion-display-none')).toBe(false);
    expect(control.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.querySelector('ion-icon[slot="start"]')).not.toBeNull();
    expect(button.textContent?.trim()).toBe('选择到这里 +2');

    const pagination = vi.spyOn(component['conversation'], 'load');
    scroll.scrollTop = 790;
    await component['history'].onScroll();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: '109' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: selectionMessages(110, 115),
    });
    await pagination.mock.results[0].value;
    Object.defineProperty(scroll, 'scrollHeight', { value: 1600 });
    measureSelectionMessages();

    // The latest row has just entered the viewport, before the next scroll event.
    scroll.scrollTop = 965;
    button.click();
    await fixture.whenStable();
    fixture.detectChanges();
    const selectedIds = () =>
      [...component['selection'].selectedMessages().values()]
        .map((source) => decodeId(forwardSourceMessage(source)!.id))
        .sort();
    expect(selectedIds()).toEqual(['104', '106', '107', '109', '110', '111']);
    expect(control.classList.contains('ion-display-none')).toBe(true);

    scroll.scrollTop = 135;
    await component['history'].onScroll();
    fixture.detectChanges();
    expect(control.classList.contains('selection-range-top')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +3');
    button.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(selectedIds()).toEqual(['101', '102', '103', '104', '106', '107', '109', '110', '111']);
    expect(control.classList.contains('ion-display-none')).toBe(true);
  });

  it('keeps the current range button on a small reversal and moves it when a farther opposite endpoint appears', async () => {
    await openSelectionMessages(selectionMessages(100, 109), { height: 240 });
    component['selection'].beginSelection(component['conversation'].items()[4]);
    scroll.scrollTop = 250;
    await component['scroll'].trackScroll();
    const button: HTMLElement = fixture.nativeElement.querySelector('app-selection-range-button');

    scroll.scrollTop = 360;
    await component['history'].onScroll();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +1');

    scroll.scrollTop = 340;
    await component['history'].onScroll();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +1');

    scroll.scrollTop = 295;
    await component['history'].onScroll();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-top')).toBe(true);
    expect(button.classList.contains('selection-range-bottom')).toBe(false);
    expect(button.textContent?.trim()).toBe('选择到这里 +2');
    expect(fixture.nativeElement.querySelectorAll('app-selection-range-button')).toHaveLength(1);
  });

  it('offers the newer range on reaching the bottom with an already-visible latest message', async () => {
    await openSelectionMessages(selectionMessages(100, 109), { height: 360 });
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000 });
    component['selection'].beginSelection(component['conversation'].items()[8]);
    scroll.scrollTop = 640;
    await component['scroll'].trackScroll();
    const button: HTMLElement = fixture.nativeElement.querySelector('app-selection-range-button');

    scroll.scrollTop = 570;
    await component['history'].onScroll();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-top')).toBe(true);

    scroll.scrollTop = 600;
    await component['history'].onScroll();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-top')).toBe(true);

    scroll.scrollTop = 640;
    await component['history'].onScroll();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +1');
  });

  it('shows the newer range when a layout read precedes the scroll event', async () => {
    await openSelectionMessages(selectionMessages(100, 109));
    component['selection'].beginSelection(component['conversation'].items()[3]);
    scroll.scrollTop = 275;
    await component['scroll'].trackScroll();
    const content: HTMLElement = fixture.nativeElement.querySelector('ion-content');
    const button: HTMLElement = fixture.nativeElement.querySelector('app-selection-range-button');

    scroll.scrollTop = 440;
    content.dispatchEvent(new CustomEvent('ionScrollStart'));
    await component['scroll'].trackScroll();
    expect(button.classList.contains('ion-display-none')).toBe(true);

    content.dispatchEvent(new CustomEvent('ionScroll'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +3');
  });

  it('shows remaining slots and only allows selecting a complete range within the limit', async () => {
    await openSelectionMessages(selectionMessages(100, 109));
    component['selection'].beginSelection(component['conversation'].items()[0]);
    for (let id = 1; id <= 98; id++)
      component['selection'].toggleSelection({ ...testMessage, id: encodeId(String(id)) });
    const selected = component['selection'].selectedMessages();
    expect(selected.size).toBe(99);
    scroll.scrollTop = 0;
    await component['scroll'].trackScroll();
    scroll.scrollTop = 240;
    await component['history'].onScroll();
    fixture.detectChanges();
    const control = fixture.debugElement.query(By.css('app-selection-range-button'));
    const button = control.query(By.css('ion-button'));
    expect(button.componentInstance.disabled).toBe(true);
    expect(button.nativeElement.textContent.trim()).toBe('还可选 1 条');
    button.nativeElement.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['selection'].selectedMessages()).toBe(selected);

    scroll.scrollTop = 20;
    await component['history'].onScroll();
    fixture.detectChanges();
    expect(button.componentInstance.disabled).toBe(false);
    expect(button.nativeElement.textContent.trim()).toBe('选择到这里 +1');

    // The viewport can change between the rendered count and the click.
    scroll.scrollTop = 120;
    button.nativeElement.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['selection'].selectedMessages()).toBe(selected);
    expect(button.componentInstance.disabled).toBe(true);

    scroll.scrollTop = 20;
    await component['history'].onScroll();
    fixture.detectChanges();
    button.nativeElement.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['selection'].selectedMessages().size).toBe(100);
    expect(component['selection'].isSelected(encodeId('101'), 'selection-101')).toBe(true);
    expect(control.nativeElement.classList.contains('ion-display-none')).toBe(true);
  });

  it('Escape leaves multi-selection without reaching the page-level navigation shortcut', async () => {
    component['selection'].beginSelection(testMessage);
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    fixture.nativeElement.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(component['selection'].selecting()).toBe(false));
    expect(component['selection'].selectedMessages().size).toBe(0);
  });

  it('clears only mention targets as scrolling advances the read cursor', () => {
    component['attention']['mentionJumpIds'].set([encodeId('201'), encodeId('202')]);
    component['attention']['applyReactionSnapshot']([encodeId('302'), encodeId('301')]);
    const changes = TestBed.inject(ChatStore) as unknown as {
      changes: { next: (change: object) => void };
    };
    changes.changes.next({
      kind: ChatChangeKind.Read,
      chatId: testChat.id,
      readThrough: encodeId('201'),
    });
    expect(component['attention']['mentionJumpIds']()).toEqual([encodeId('202')]);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('302'), encodeId('301')]);
    changes.changes.next({
      kind: ChatChangeKind.Read,
      chatId: testChat.id,
      readThrough: encodeId('301'),
    });
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('302'), encodeId('301')]);
  });

  it('keeps a one-item multi-selection eligible for forwarding and removes recalled selections', () => {
    component['selection'].beginSelection(testMessage);
    component['selection'].forwardSelection();
    expect(component['selection'].forwardSources()).toEqual([testMessage]);
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    expect(component['selection'].selectedMessages().size).toBe(0);
    expect(component['selection'].forwardSources()).toEqual([testMessage]);
    component['selection'].forwardSources.set([]);
    component['selection'].cancelSelection();
  });

  it('allows a selected invite to be forwarded only as part of a merge', () => {
    const invite = { ...testMessage, id: encodeId('902'), messageType: MessageType.invite };
    component['selection'].beginSelection(invite);
    component['selection'].forwardSelection();
    expect(component['selection'].forwardSources()).toEqual([]);
    expect(component['selection'].selectedMessages().get(invite.id)).toBe(invite);

    component['selection'].toggleSelection(testMessage);
    component['selection'].forwardSelection();
    expect(component['selection'].forwardSources()).toEqual([invite, testMessage]);
    expect(component['selection'].forwardError()).toBeUndefined();
  });

  it('recalls multiple selected messages in one request and applies the response without a WebSocket echo', async () => {
    const second = { ...testMessage, id: encodeId('902'), clientGeneratedId: 'second' };
    component['selection'].beginSelection(testMessage);
    component['selection'].toggleSelection(second);
    component['selection'].recallSelection();
    const recall = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    const request = peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    expect(request.params).toEqual({ chatId: wireChat.id, messageIds: [wireMessage.id, '902'] });
    peer.expectNone('messages.delete');
    request.flush({ chatId: wireChat.id, messageIds: [wireMessage.id, '902'], complete: true, threadRootIds: [] });
    await recall;
    expect(component['selection'].recallResult()).toEqual({ succeeded: 2, failed: 0 });
    expect(component['selection'].selecting()).toBe(false);
    expect(component['timeline'].rows().some((row) => row.message.id === testMessage.id)).toBe(false);
  });

  it('preserves the entire selection when a batch is rejected', async () => {
    component['selection'].beginSelection(testMessage);
    component['selection'].toggleSelection({ ...testMessage, id: encodeId('902'), clientGeneratedId: 'second' });
    component['selection'].recallSelection();
    const recall = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id).error(RpcErrorCode.Forbidden);
    await recall;
    expect(component['selection'].recallResult()).toEqual({ succeeded: 0, failed: 2 });
    expect(component['selection'].selectedMessages().size).toBe(2);
  });

  it('does not let a late batch response change a new selection', async () => {
    component['selection'].beginSelection(testMessage);
    component['selection'].recallSelection();
    const recall = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    const request = peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    component['selection'].cancelSelection();
    const second = { ...testMessage, id: encodeId('902'), clientGeneratedId: 'second' };
    component['selection'].beginSelection(second);
    request.flush({ chatId: wireChat.id, messageIds: [wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect([...component['selection'].selectedMessages().values()]).toEqual([second]);
    expect(component['selection'].recallResult()).toBeUndefined();
    expect(component['selection'].recalling()).toBe(false);
  });

  async function acknowledgedSelection(messageType = MessageType.text) {
    const item = TestBed.inject(MessageOutbox).enqueue(testChat.id, undefined, 'queued', {
      messageType,
      attachmentIds: [],
    });
    const response = { ...wireMessage, id: '901', messageType, clientGeneratedId: item.clientGeneratedId };
    peer.expect('messages.send', (params) => params['chatId'] === wireChat.id).flush(response);
    await item.operation;
    component['selection'].beginSelection(item);
    return { item, response };
  }

  it('keeps a rejected queued recall selected and reports success only after a successful retry', async () => {
    const { item } = await acknowledgedSelection();
    component['selection'].recallSelection();
    const recall = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    await Promise.resolve();
    peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id).error(RpcErrorCode.Forbidden);
    await recall;
    expect(component['selection'].recallResult()).toEqual({ succeeded: 0, failed: 1 });
    expect(component['selection'].selectedMessages().size).toBe(1);
    expect(component['selection'].canRecallSelection()).toBe(true);
    expect(item.cancelled()).toBe(false);
    component['selection'].recallSelection();
    const retry = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    await Promise.resolve();
    peer
      .expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id)
      .flush({ chatId: wireChat.id, messageIds: ['901'], complete: true, threadRootIds: [] });
    await retry;
    expect(component['selection'].recallResult()).toEqual({ succeeded: 1, failed: 0 });
    expect(component['selection'].selecting()).toBe(false);
  });

  it('waits for selected audio publication and then confirms its server deletion', async () => {
    const { item } = await acknowledgedSelection(MessageType.audio);
    component['selection'].recallSelection();
    const recall = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    await Promise.resolve();
    expect(component['selection'].recalling()).toBe(true);
    expect(component['selection'].recallResult()).toBeUndefined();
    expect(item.cancelled()).toBe(false);
    peer.expectNone('messages.deleteMany');
    peer.expectNone('messages.delete');
    incoming.next(item.confirmed()!);
    await Promise.resolve();
    (await peer.expectAsync('messages.deleteMany', (params) => params['chatId'] === wireChat.id)).flush({
      chatId: wireChat.id,
      messageIds: ['901'],
      complete: true,
      threadRootIds: [],
    });
    await recall;
    expect(component['selection'].recallResult()).toEqual({ succeeded: 1, failed: 0 });
  });

  it('does not issue a late bulk recall after leaving a selection that waits for audio publication', async () => {
    const { item } = await acknowledgedSelection(MessageType.audio);
    component['selection'].recallSelection();
    const recall = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    component['selection'].cancelSelection();
    incoming.next(item.confirmed()!);
    await recall;
    peer.expectNone('messages.deleteMany');
    peer.expectNone('messages.delete');
    expect(component['selection'].recallResult()).toBeUndefined();
    expect(item.cancelled()).toBe(false);
  });

  it('batches published audio with other selected messages and skips remote recalls during the wait', async () => {
    const { item } = await acknowledgedSelection(MessageType.audio);
    component['selection'].toggleSelection(testMessage);
    const other = { ...testMessage, id: encodeId('903'), clientGeneratedId: 'other-selected' };
    component['selection'].toggleSelection(other);
    component['selection'].recallSelection();
    const recall = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    peer.expectNone('messages.deleteMany');
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...other, isDeleted: true } });
    incoming.next(item.confirmed()!);
    await Promise.resolve();
    const request = await peer.expectAsync('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    expect(request.params).toEqual({ chatId: wireChat.id, messageIds: ['901', wireMessage.id] });
    request.flush({ chatId: wireChat.id, messageIds: ['901', wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect(component['selection'].recallResult()).toEqual({ succeeded: 2, failed: 0 });
    expect(component['selection'].selecting()).toBe(false);
  });

  it('keeps an audio publication failure selected while recalling the ready messages in one batch', async () => {
    const { item } = await acknowledgedSelection(MessageType.audio);
    vi.spyOn(TestBed.inject(MessageOutbox), 'waitForPublication').mockRejectedValue(new Error('publication timeout'));
    component['selection'].toggleSelection(testMessage);
    component['selection'].recallSelection();
    const recall = component['selection'].confirmRecallSelection(
      new CustomEvent('dismiss', { detail: { role: 'confirm' } }),
    );
    await Promise.resolve();
    const request = peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    expect(request.params).toEqual({ chatId: wireChat.id, messageIds: [wireMessage.id] });
    request.flush({ chatId: wireChat.id, messageIds: [wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect(component['selection'].recallResult()).toEqual({ succeeded: 1, failed: 1 });
    expect([...component['selection'].selectedMessages().values()]).toEqual([item]);
    expect(item.cancelled()).toBe(false);
  });

  it.each([undefined, wireMessage.id])('ignores DM mention/reply navigation for thread %s', async (threadId) => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    fixture.componentRef.setInput('threadId', threadId);

    component['attention']['mentionJumpIds'].set([testMessage.id]);
    expect(component['attention'].canJumpMention()).toBe(false);
    await component['attention']['enterMentionSession']();
    peer.expectNone('chats.listMentions');
    expect(component['attention']['mentionJumpIds']()).toEqual([]);
  });

  it('hides skeleton avatars and collapses message details for dm chats when the preference is off', async () => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    dmDetails.set(false);
    component['conversation'].reset();
    fixture.destroy();
    ({ fixture, component } = createPage());
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    const request = peer.expect('messages.list', { chatId: wireChat.id, max: 50 });
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.message-skeleton-avatar')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('app-message-list-skeleton .chat-row.no-details')).toHaveLength(6);
    dmDetails.set(true);
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector('app-message-list-skeleton .sent .message-skeleton-avatar'),
    ).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton .chat-row.no-details')).toBeNull();
    avatars.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.message-skeleton-avatar')).toHaveLength(6);
    avatars.set(false);
    dmDetails.set(false);
    request.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      olderCursor: wireMessage.id,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message .chat-row.no-details')).not.toBeNull();
    dmDetails.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message .chat-row.no-details')).toBeNull();
  });

  it('opens search from the conversation toolbar', () => {
    const button = [...fixture.nativeElement.querySelectorAll('ion-header ion-button')].find(
      (element) => element.querySelector('ion-icon')?.icon === component['header'].toolbarIcons.searchOutline,
    );
    expect(button).toBeDefined();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'search']);
  });

  it('offers topic forwarding only while the topic holds at most 100 messages', async () => {
    await enterThread();
    await settleMetadata();
    const forwardButton = () =>
      [...fixture.nativeElement.querySelectorAll('ion-header ion-button')].find(
        (element: HTMLElement) =>
          element.querySelector('ion-icon')?.icon === component['header'].toolbarIcons.forwardOutline,
      );
    const update = (replyCount: number) =>
      events.next({
        type: ServerWsMessageType.threadUpdate,
        payload: {
          chatId: testChat.id,
          threadRootId: encodeId('100'),
          replyCount,
          lastReplyAt: '2026-10-22T00:00:00Z',
        },
      });
    update(99);
    fixture.detectChanges();
    expect(forwardButton()).toBeDefined();
    forwardButton()!.click();
    expect(component['thread'].topicForwardOpen()).toBe(true);
    component['thread'].topicForwardOpen.set(false);
    update(100);
    fixture.detectChanges();
    expect(forwardButton()).toBeUndefined();
  });

  it('goes back through real history from the mobile header', () => {
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const button = fixture.nativeElement.querySelector(
      ':scope > ion-header ion-buttons[slot="start"] ion-button',
    ) as HTMLElement;
    button.click();
    expect(back).toHaveBeenCalledOnce();
  });

  it('shows the parent-chat button for a directly opened thread', async () => {
    await enterThread();
    await settleMetadata();
    expect(component['showBackToChat']()).toBe(true);
  });

  it('returns a directly opened conversation to the list without leaving the app', () => {
    vi.mocked(TestBed.inject(IonRouterOutlet).canGoBack).mockReturnValue(false);
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateBack').mockResolvedValue(true);
    const button = fixture.nativeElement.querySelector(
      ':scope > ion-header ion-buttons[slot="start"] ion-button',
    ) as HTMLElement;
    button.click();
    expect(back).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/chats'], { replaceUrl: true });
  });

  it('returns a directly opened thread to its parent conversation', async () => {
    await enterThread();
    await settleMetadata();
    vi.mocked(TestBed.inject(IonRouterOutlet).canGoBack).mockReturnValue(false);
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateBack').mockResolvedValue(true);
    component['back']();
    expect(back).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], { replaceUrl: true });
  });

  it('returns a thread to its root message from the top-right desktop button', async () => {
    await enterThread();
    await settleMetadata();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const button = fixture.nativeElement.querySelector(
      'ion-buttons.ion-hide-md-down[slot="end"] .parent-chat-button',
    ) as HTMLElement;
    expect(button).toBeTruthy();
    expect(fixture.nativeElement.querySelector('ion-buttons[slot="start"] .parent-chat-button')).toBeNull();
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], {
      info: new MessageNavigation(testChat.id, undefined, encodeId('100')),
    });
  });

  it('opens the parent chat at the message quoted by the thread root', async () => {
    await enterThread();
    await settleMetadata();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const quoted = { ...testMessage, id: encodeId('99'), mentions: [] };
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...component['conversation'].items()[0], replyToMessage: quoted },
    });
    fixture.detectChanges();
    fixture.nativeElement.querySelector('[data-message-id="100"] button.reply-preview').click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], {
      info: new MessageNavigation(testChat.id, undefined, quoted.id),
    });
    peer.expectNone('messages.list');
  });

  it('stays in the thread when a reply quotes the root', async () => {
    await enterThread();
    await settleMetadata();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const [root, reply] = component['conversation'].items();
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...reply, replyToMessage: { ...root, mentions: [] } },
    });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    element.querySelector<HTMLElement>('[data-message-id="100"]')!.animate = vi.fn();
    element.querySelector<HTMLButtonElement>('[data-message-id="101"] button.reply-preview')!.click();
    await fixture.whenStable();
    expect(navigate).not.toHaveBeenCalled();
    expect(component['positioning'].returnMessageIds()).toEqual([reply.id]);
  });

  it('keeps the parent-chat action visible in the collapsed mobile toolbar and navigates forward', async () => {
    await enterThread();
    await settleMetadata();
    component['header'].compactToolbar.set(true);
    fixture.detectChanges();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const button = fixture.nativeElement.querySelector(
      'ion-buttons.ion-hide-md-up[slot="end"] .parent-chat-button',
    ) as HTMLElement;
    expect(button).toBeTruthy();
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], {
      info: new MessageNavigation(testChat.id, undefined, encodeId('100')),
    });
  });

  it('does not show parent-chat navigation in a regular conversation', () => {
    expect(fixture.nativeElement.querySelector('.parent-chat-button')).toBeNull();
  });

  it('opens the collapsed group toolbar actions from the overflow button', () => {
    const present = vi.spyOn(IonPopover.prototype, 'present').mockResolvedValue();
    component['header'].groupVisibleActions.set(0);
    fixture.detectChanges();
    const button: HTMLElement = fixture.nativeElement.querySelector('.group-actions .overflow-action');
    expect(button.classList.contains('collapsed-action')).toBe(false);
    button.click();
    expect(present).toHaveBeenCalledOnce();
  });

  it('gives full group counts priority and progressively collapses and restores actions', () => {
    const title: HTMLElement = fixture.nativeElement.querySelector('.conversation-title');
    const actions: HTMLElement = fixture.nativeElement.querySelector('.group-actions');
    const text = title.lastElementChild as HTMLElement;
    const buttons = [...actions.querySelectorAll<HTMLElement>('ion-button')];
    const widths = [44, 44, 52, 32];
    buttons.forEach((button, index) => {
      Object.defineProperty(button, 'offsetWidth', { value: widths[index], configurable: true });
      button.style.margin = '0';
    });
    const renderedWidth = () =>
      widths.slice(0, component['header'].groupVisibleActions()).reduce((a, b) => a + b, 0) +
      (component['header'].groupVisibleActions() < 3 ? 32 : 0);
    Object.defineProperty(actions, 'offsetWidth', { get: renderedWidth, configurable: true });
    Object.defineProperty(title, 'clientWidth', { get: () => 432 - renderedWidth(), configurable: true });
    Object.defineProperty(title.firstElementChild, 'offsetWidth', { value: 32, configurable: true });
    const range = document.createRange();
    Object.defineProperty(range, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 200, 20) });
    vi.spyOn(document, 'createRange').mockReturnValue(range);
    const counts = document.createElement('span');
    counts.className = 'group-counts';
    counts.style.columnGap = '8px';
    counts.innerHTML = '<span></span><span></span>';
    text.append(counts);
    let naturalWidth = 240;
    Object.defineProperty(counts.children[0], 'scrollWidth', { get: () => naturalWidth - 88 });
    Object.defineProperty(counts.children[1], 'scrollWidth', { value: 80 });
    for (const [natural, visible] of [
      [240, 3],
      [270, 2],
      [300, 1],
      [380, 0],
      [300, 1],
      [240, 3],
    ]) {
      naturalWidth = natural;
      component['header']['measureToolbar']();
      fixture.detectChanges();
      expect(component['header'].groupVisibleActions()).toBe(visible);
      expect(buttons.slice(0, 3).filter((button) => !button.classList.contains('collapsed-action'))).toHaveLength(
        visible,
      );
      component['header']['measureToolbar']();
      expect(component['header'].groupVisibleActions()).toBe(visible);
    }
  });

  it('shares mute updates with the list and reflects websocket changes without another detail request', async () => {
    const muting = component['header'].toggleMute();
    await component['header'].toggleMute(); // A second tap while busy must not submit a duplicate.
    const request = await peer.expectAsync(
      'groups.updateNotificationSetting',
      (params) => params['chatId'] === wireChat.id,
    );
    expect(request.params).toEqual({ chatId: wireChat.id, mode: 'temporarilyMuted', durationSeconds: 3600 });
    request.flush({ mutedUntil: '9999-12-31T23:59:59Z', archived: false });
    await muting;
    expect(component['header'].muted()).toBe(true);
    expect(TestBed.inject(ChatStore).chatState(testChat.id)?.mutedUntil).toBe('9999-12-31T23:59:59Z');
    events.next({
      type: ServerWsMessageType.chatNotificationSettingChanged,
      payload: {
        chatId: testChat.id,
        kind: GroupKind.group,
        archived: false,
        mutedUntil: undefined,
        muteOverride: false,
        isMuted: false,
      },
    });
    expect(component['header'].muted()).toBe(false);
  });

  it('uses shared mute state and can unmute from the conversation', async () => {
    const store = TestBed.inject(ChatStore);
    store.acceptChats([{ ...testChat, mutedUntil: '9999-12-31T23:59:59Z' }], store.snapshot());
    expect(fixture.componentInstance['header'].muted()).toBe(true);
    vi.mocked(IonActionSheet.prototype.onDidDismiss).mockResolvedValueOnce({
      role: 'selected',
      data: { mode: 'alwaysUnmuted' },
    });
    const unmuting = fixture.componentInstance['header'].toggleMute();
    (await peer.expectAsync('groups.updateNotificationSetting', (params) => params['chatId'] === wireChat.id)).flush({
      mutedUntil: null,
      muteOverride: false,
    });
    await unmuting;
    expect(fixture.componentInstance['header'].muted()).toBe(false);
  });

  it.each(['forward', 'back'] as const)(
    'animates the toolbar separately from content when navigating %s',
    (direction) => {
      const page: HTMLElement = fixture.nativeElement;
      page.classList.add('ion-page');
      const content = page.querySelector<HTMLElement>(':scope > ion-content')!;
      const title = page.querySelector<HTMLElement>(':scope > ion-header ion-title')!;
      expect(content).not.toBeNull();
      expect(title).not.toBeNull();
      const other = document.createElement('div');
      const animation = iosTransitionAnimation(document.createElement('div'), {
        baseEl: document.createElement('div'),
        enteringEl: direction === 'forward' ? page : other,
        leavingEl: direction === 'forward' ? other : page,
        direction,
      });
      const parts = [animation];
      for (const part of parts) parts.push(...part.childAnimations);
      const contentAnimation = parts.find((part) => part.elements.includes(content))!;
      const titleAnimation = parts.find((part) => part.elements.includes(title))!;
      expect(titleAnimation).not.toBe(contentAnimation);
      expect(contentAnimation.getKeyframes().some((frame) => frame['transform'])).toBe(true);
      expect(titleAnimation.getKeyframes().some((frame) => frame['transform'] && frame['opacity'] != null)).toBe(true);
      animation.destroy();
    },
  );

  function typeText(text: string) {
    const textarea = fixture.debugElement.query(By.directive(IonTextarea));
    expect((textarea.componentInstance as IonTextarea).disabled).toBeFalsy();
    textarea.nativeElement.value = text;
    textarea.nativeElement.dispatchEvent(new CustomEvent('ionInput', { bubbles: true, detail: { value: text } }));
    fixture.detectChanges();
  }

  function pendingUpload(fileName = 'edit.png') {
    const result = deferred<SnowflakeID | undefined>();
    const state = signal<{ status: UploadStatus; progress: number; id?: SnowflakeID }>({
      status: UploadStatus.Uploading,
      progress: 0.25,
    });
    const upload = {
      file: new File(['photo'], fileName, { type: 'image/png' }),
      url: `data:image/png;base64,iVBORw0KGgo=#${encodeURIComponent(fileName)}`,
      purpose: AttachmentUploadPurpose.media,
      state,
      preview: () => undefined,
      retry: vi.fn(() => result.promise),
      dispose: vi.fn(),
    };
    return {
      upload: upload as unknown as AttachmentUpload,
      progress(value: number) {
        state.update((current) => ({ ...current, progress: value }));
      },
      finish(id: SnowflakeID) {
        state.set({ status: UploadStatus.Ready, progress: 1, id });
        result.resolve(id);
      },
    };
  }

  it.each(['loading', 'failed'])(
    'accepts input and renders a send before the initial page is available: %s',
    async (state) => {
      component['conversation'].reset();
      fixture.destroy();
      ({ fixture, component } = createPage());
      fixture.componentRef.setInput('id', wireChat.id);
      fixture.detectChanges();
      const initial = peer.expect('messages.list', { chatId: wireChat.id, max: 50 });
      if (state === 'failed') {
        initial.error(RpcErrorCode.Unavailable);
        await fixture.whenStable();
        expect(component['conversation'].error()).toBe(ConversationError.Open);
      } else {
        expect(component['conversation'].loading()).toBe(true);
      }
      expect(component['conversation'].page()).toBeUndefined();
      typeText('页面未加载也能发送');
      expect(component['editor'].draft()).toBe('页面未加载也能发送');
      const send: HTMLButtonElement = fixture.nativeElement.querySelector('.send-button');
      expect(send.disabled).toBe(false);
      send.click();
      fixture.detectChanges();
      const item = component['outbox'].items()[0];
      const operation = item.operation;
      const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(request.params?.['message']).toBe('页面未加载也能发送');
      expect(component['conversation'].page()).toBeUndefined();
      expect(component['editor'].draft()).toBe('');
      expect(component['timeline'].rows()).toHaveLength(1);
      const local = fixture.debugElement.query(By.directive(Message));
      expect(local.nativeElement.textContent).toContain('页面未加载也能发送');
      expect((local.componentInstance as Message<MessageContent>).delivery()).toBe(MessageDelivery.Sending);
      expect(component['positioning'].pendingNavigation()?.type).toBe(ConversationTargetKind.Latest);
      const latest = peer.expect('messages.list', { chatId: wireChat.id, max: 50 });
      typeText('继续输入下一条');
      expect((fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).disabled).toBe(false);
      latest.error(RpcErrorCode.Unavailable);
      if (state === 'loading')
        initial.flush({ chatSettings: { showMembershipMessages: true }, messages: [wireMessage] });
      request.flush({
        ...wireMessage,
        id: '9007199254741005',
        clientGeneratedId: item.clientGeneratedId,
        message: '页面未加载也能发送',
      });
      await operation;
      await fixture.whenStable();
      expect(component['conversation'].page()).toBeUndefined();
      expect(component['conversation'].error()).toBe(ConversationError.Open);
      expect(component['timeline'].rows()).toHaveLength(1);
      expect(fixture.debugElement.query(By.directive(Message)).nativeElement).toBe(local.nativeElement);
      expect((local.componentInstance as Message<MessageContent>).message().message).toBe('页面未加载也能发送');
      expect((local.componentInstance as Message<MessageContent>).delivery()).toBe(MessageDelivery.Sent);
      expect(component['editor'].draft()).toBe('继续输入下一条');
      expect(component['composer']()!.text()).toBe('继续输入下一条');
      typeText('加载失败后仍能继续输入');
      expect(component['editor'].draft()).toBe('加载失败后仍能继续输入');
    },
  );

  it('disables group writes and keeps administrator pinning and forwarding available', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.invalidate();
    const details = chats.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
    await details;
    TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
    fixture.detectChanges();

    const menu = component['menu']()!;
    menu['selection'].set({
      messageId: testMessage.id,
      element: document.createElement('div'),
      rect: new DOMRect(),
      own: true,
    });
    const actions = menu['menuActions']();
    for (const action of [MessageAction.Reply, MessageAction.Thread, MessageAction.Edit, MessageAction.Recall])
      expect(actions).toContainEqual(expect.objectContaining({ action, disabled: true }));
    for (const action of [MessageAction.Pin, MessageAction.Copy, MessageAction.Forward])
      expect(actions).toContainEqual(expect.objectContaining({ action, disabled: false }));
    expect(component['thread'].canSendMessage()).toBe(false);
    await menu.reactTo(testMessage, '👍');
    await component['editor'].sendMessage();
    peer.expectNone('reactions.add');
    peer.expectNone('messages.send');
  });

  it.each([GroupKind.group, GroupKind.dm])(
    'keeps writes disabled and messages visible until an uncached %s is identified',
    async (kind) => {
      TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
      TestBed.inject(BlockedGroupMessages).setEnabled(true);
      fixture.detectChanges();
      peer.expect('blocks.list').flush({ blocks: [{ user: otherSender, since: '' }] });
      const id = otherConversationId;
      fixture.componentRef.setInput('id', id);
      fixture.detectChanges();
      const details = peer.expect('groups.get', { chatId: id });
      peer.expect('messages.list', { chatId: id, max: 50 }).flush({
        messages: [{ ...otherConversationMessage, sender: otherSender }],
        chatSettings: { showMembershipMessages: true },
      });
      component['editor'].draft.set('保留草稿');
      await fixture.whenStable();
      fixture.detectChanges();
      const composer = fixture.nativeElement.querySelector('app-message-composer') as HTMLElement;
      const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
      expect(textarea.disabled).toBe(true);
      expect(textarea.value).toBe('保留草稿');
      expect(composer.querySelector('.restriction-placeholder')).toBeNull();
      expect(component['timeline'].rows()[0].blockedGroup).toBeUndefined();
      expect(component['thread'].canSendMessage()).toBe(false);
      await component['menu']()!.reactTo({ ...testMessage, chatId: encodeId(id) }, '👍');
      await component['editor'].sendMessage();
      peer.expectNone('reactions.add');
      peer.expectNone('messages.send');

      details.flush({ ...wireChat, id, kind, myRole: GroupRole.member });
      await settleMetadata();
      await fixture.whenStable();
      fixture.detectChanges();
      if (kind === GroupKind.dm) peer.expect('chats.getReadReceipt', { chatId: id }).flush({});
      expect(fixture.debugElement.query(By.directive(IonTextarea)).componentInstance).toBe(textarea);
      expect(textarea.value).toBe(kind === GroupKind.group ? '' : '保留草稿');
      expect(component['editor'].draft()).toBe('保留草稿');
      expect(!!component['timeline'].rows()[0].blockedGroup).toBe(kind === GroupKind.group);
      expect(fixture.nativeElement.textContent.includes(otherConversationMessage.message)).toBe(kind === GroupKind.dm);
      expect(textarea.disabled).toBe(kind === GroupKind.group);
      expect(component['thread'].canSendMessage()).toBe(kind === GroupKind.dm);
      expect(composer.querySelector('.input-row .restriction-placeholder')?.textContent?.trim()).toBe(
        kind === GroupKind.group ? '当前用户组禁止发言' : undefined,
      );
    },
  );

  it('allows a restricted account to compose immediately in a cached DM', async () => {
    TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
    const id = '9007199254741555';
    TestBed.inject(ChatStore).remember([{ ...testChat, id: encodeId(id), kind: GroupKind.dm }]);
    fixture.componentRef.setInput('id', id);
    fixture.detectChanges();

    expect(component['thread'].canSendMessage()).toBe(true);
    expect(fixture.debugElement.query(By.directive(IonTextarea)).componentInstance.disabled).toBe(false);
    peer.expectNone('groups.get');
    peer.expect('messages.list', { chatId: id, max: 50 }).flush({
      messages: [],
      chatSettings: { showMembershipMessages: true },
    });
    await settleMetadata();
    await fixture.whenStable();
  });

  it('forwards to a known DM thread before caching the parent chat', async () => {
    const chats = TestBed.inject(ChatStore);
    const chatId = encodeId('9007199254741777');
    const threadId = encodeId('9007199254741778');
    chats.acceptThreads(
      [
        {
          chatId,
          chatKind: GroupKind.dm,
          chatName: 'Private thread',
          peer: { ...otherSender, username: otherSender.name },
          threadRootMessage: { ...testMessage, id: threadId, mentions: [] },
          lastReplyAt: testMessage.createdAt,
          subscribedAt: testMessage.createdAt,
          replyCount: 1,
          unreadCount: 0,
          archived: false,
        },
      ],
      chats.snapshot(),
      chats.subscriptionSnapshot(),
    );
    expect(chats.get(chatId)).toBeUndefined();
    TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
    const forward = TestBed.createComponent(ForwardPicker);
    forward.componentRef.setInput('messages', [testMessage]);
    forward.detectChanges();
    (await peer.expectAsync('threads.list')).flush({ threads: [] });
    for (const request of peer.match('chats.list')) {
      request.flush({ chats: [], chatSettings: { showMembershipMessages: true } });
    }
    const target = { chatId, threadId, kind: chats.threadSummary(threadId)!.chatKind, avatar: {}, time: 0 };
    const selecting = forward.componentInstance['select'](target, () => true);
    (await peer.expectAsync('friends.getRelationship', { uid: otherSender.uid })).flush({
      peerUid: otherSender.uid,
      canDm: true,
      isFriend: true,
    });
    expect(await selecting).toBe(true);
    expect(forward.componentInstance['selection']()).toEqual({ target, sources: [testMessage] });
    peer.expectNone('groups.get');
  });

  it.each([GroupKind.dm, GroupKind.group])(
    'uses the cached %s thread type while parent conversation details are unavailable',
    async (kind) => {
      const chats = TestBed.inject(ChatStore);
      const parent = '9007199254741777';
      const root = '9007199254741778';
      const replyId = '9007199254741779';
      const chatId = encodeId(parent);
      const threadId = encodeId(root);
      const isGroup = kind === GroupKind.group;
      chats.acceptThreads(
        [
          {
            chatId,
            chatKind: kind,
            chatName: 'Cached thread',
            peer: isGroup ? undefined : { ...otherSender, username: otherSender.name },
            threadRootMessage: { ...testMessage, id: threadId, mentions: [] },
            lastReplyAt: testMessage.createdAt,
            subscribedAt: testMessage.createdAt,
            replyCount: 1,
            unreadCount: 0,
            archived: false,
          },
        ],
        chats.snapshot(),
        chats.subscriptionSnapshot(),
      );
      expect(chats.get(chatId)).toBeUndefined();

      TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
      fixture.componentRef.setInput('id', parent);
      fixture.componentRef.setInput('threadId', root);
      fixture.detectChanges();
      const details = peer.expect('groups.get', { chatId: parent });
      if (!isGroup) {
        (await peer.expectAsync('friends.getRelationship', { uid: otherSender.uid })).flush({
          peerUid: otherSender.uid,
          canDm: true,
          isFriend: true,
        });
      }
      flushRead(await threadRead(root, parent));
      (await peer.expectAsync('messages.list', { chatId: parent, threadId: root, max: 50, around: root })).flush({
        messages: [
          { ...wireMessage, chatId: parent, id: root, threadInfo: { replyCount: 1 } },
          { ...wireMessage, chatId: parent, id: replyId, clientGeneratedId: 'reply', replyRootId: root },
        ],
        chatSettings: { showMembershipMessages: true },
      });
      await settleMetadata();
      await fixture.whenStable();
      fixture.detectChanges();
      const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
      expect(textarea.disabled).toBe(isGroup);

      const pendingDetails = component['loadChatInfo']();
      details.error(RpcErrorCode.Unavailable);
      await expect(pendingDetails).rejects.toMatchObject({ code: RpcErrorCode.Unavailable });
      component['editor'].draft.set('话题回复');
      fixture.detectChanges();
      const send = fixture.nativeElement.querySelector('app-message-composer .send-button') as HTMLButtonElement;
      expect(textarea.disabled).toBe(isGroup);
      expect(send.disabled).toBe(isGroup);
      expect(component['thread'].canSendMessage()).toBe(!isGroup);
      expect(fixture.nativeElement.querySelector('.input-row .restriction-placeholder')?.textContent?.trim()).toBe(
        isGroup ? '当前用户组禁止发言' : undefined,
      );

      const reply = component['conversation'].items().find((message) => message.id === encodeId(replyId))!;
      const reacting = component['menu']()!.reactTo(reply, '👍');
      if (!isGroup) {
        (await peer.expectAsync('reactions.add', { chatId: parent, messageId: replyId, emoji: '👍' })).flush(null);
      }
      await reacting;
      send.click();
      if (isGroup) {
        peer.expectNone('reactions.add');
        peer.expectNone('messages.sendInThread');
        expect(component['editor'].draft()).toBe('话题回复');
      } else {
        const request = await peer.expectAsync(
          'messages.sendInThread',
          (params) => params['chatId'] === parent && params['threadId'] === root && params['message'] === '话题回复',
        );
        request.flush({
          ...wireMessage,
          chatId: parent,
          id: '9007199254741780',
          replyRootId: root,
          clientGeneratedId: request.params!['clientGeneratedId'],
          message: '话题回复',
        });
        await fixture.whenStable();
        expect(component['editor'].draft()).toBe('');
      }
    },
  );

  it('saves the previous draft on navigation and ignores the old conversation pagination response', async () => {
    component['editor'].draft.set('旧会话草稿');
    const loading = component['history'].loadPage(PageDirection.Older);
    await Promise.resolve();
    const oldPage = peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id });
    fixture.componentRef.setInput('id', '9007199254740995');
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: '9007199254740995' }).flush({ ...wireChat, id: '9007199254740995' });
    const nextTick = deferred<void>();
    setTimeout(nextTick.resolve, 0);
    await nextTick.promise;
    peer
      .expect('messages.list', { chatId: '9007199254740995', max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [], olderCursor: null });
    await Promise.resolve();
    await settleMetadata();
    fixture.detectChanges();
    oldPage.flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: 'stale-page' }] });
    await loading;
    expect(component['conversation'].items()).toEqual([]);
    expect(component['editor'].draft()).toBe('');
    expect(TestBed.inject(DraftStore).get(testChat.id)?.text).toBe('旧会话草稿');
    expect(TestBed.inject(DraftStore).get(encodeId('9007199254740995'))).toBeUndefined();
  });

  it('shows the first draft preview automatically and keeps link management behind the icon', async () => {
    const url = 'https://example.com/';
    component['editor'].updateDraft(url);
    fixture.detectChanges();
    peer.expectNone('messages.previewLinks');
    const button = fixture.nativeElement.querySelector('.link-preview-button') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.querySelector('.link-badge')).not.toBeNull();
    await vi.waitFor(() => expect(component['linkPreviewPanel']()).toBeDefined());
    const request = await peer.expectAsync('messages.previewLinks', { chatId: wireChat.id, urls: [url] });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.draft-preview .skeleton')).not.toBeNull();
    request.flush([{ url, status: 'ready', title: 'Draft title' }]);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.reply-context app-message-link-previews').textContent).toContain(
      'Draft title',
    );
    expect(fixture.nativeElement.querySelector('.draft-preview .skeleton')).toBeNull();
    expect(component['editor'].linkPreviewOpen()).toBe(false);
    button.click();
    fixture.detectChanges();
    component['editor'].setLinkChoices([{ url, status: LinkPreviewInputStatus.disabled }]);
    component.ionViewWillLeave();
    expect(TestBed.inject(DraftStore).get(testChat.id)?.linkPreviews).toEqual([
      { url, status: LinkPreviewInputStatus.disabled },
    ]);
    await component['editor']['escapeComposer']();
    expect(component['editor'].linkPreviewOpen()).toBe(false);
    component['editor'].updateDraft('No link');
    fixture.detectChanges();
    peer.expectNone('messages.previewLinks');
    expect(component['editor']['draftLinks']()).toEqual([]);
  });

  it('falls back to the original link when the send draft preview is unavailable', async () => {
    const url = 'https://example.com/';
    component['editor'].updateDraft(url);
    fixture.detectChanges();
    const request = await peer.expectAsync('messages.previewLinks', { chatId: wireChat.id, urls: [url] });
    request.flush([{ url, status: 'unavailable' }]);
    await fixture.whenStable();
    fixture.detectChanges();
    const fallback = fixture.nativeElement.querySelector('.draft-link-fallback') as HTMLAnchorElement;
    expect(fallback.textContent?.trim()).toBe(url);
    expect(fallback.href).toBe(url);
    expect(fixture.nativeElement.querySelector('.draft-preview .skeleton')).toBeNull();
    component['editor'].setLinkChoices([{ url, status: LinkPreviewInputStatus.disabled }]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.draft-link-fallback')).toBeNull();
  });

  it('discards transient editing on leave and restores only the ordinary send draft', async () => {
    const text = 'Next https://example.com/';
    const choices = [{ url: 'https://example.com/', status: LinkPreviewInputStatus.disabled }];
    component['editor'].updateDraft(text);
    component['editor'].setLinkChoices(choices);
    component['editor'].startReply(testMessage);
    component['editor'].startEdit(testMessage);
    component['editor'].updateDraft('Transient edit');
    component.ionViewDidLeave();
    const drafts = TestBed.inject(DraftStore);
    expect(drafts.get(testChat.id)).toMatchObject({ text, replyTo: wireMessage.id, linkPreviews: choices });
    expect(drafts.get(testChat.id)).not.toHaveProperty('edit');
    component.ionViewWillEnter();
    await fixture.whenStable();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [structuredClone(wireMessage)],
    });
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).flush(structuredClone(wireMessage));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['editor'].editing()).toBeUndefined();
    expect(component['editor'].draft()).toBe(text);
    expect(component['editor']['draftLinks']()).toEqual(choices);
    expect(component['editor'].replyTo()?.id).toBe(testMessage.id);
    peer.expectNone('messages.get');
    peer.expectNone('messages.previewLinks');
  });

  it('preserves the ordinary draft after visiting a topic while editing', async () => {
    const router = TestBed.inject(Router);
    const parent = `/chats/chat/${wireChat.id}`;
    const url = vi.spyOn(router, 'url', 'get').mockReturnValue(`${parent}/thread/${wireMessage.id}`);
    const text = 'Ordinary https://example.com/';
    const choices = [{ url: 'https://example.com/', status: LinkPreviewInputStatus.disabled }];
    component['editor'].updateDraft(text);
    component['editor'].setLinkChoices(choices);
    component['editor'].startReply(testMessage);
    component['editor'].startEdit(testMessage);
    component['editor'].updateDraft('Transient edit');
    component.ionViewWillLeave();
    component.ionViewDidLeave();
    url.mockReturnValue(parent);
    component.ionViewWillEnter();
    fixture.detectChanges();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: wireMessage.id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [],
    });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['editor'].editing()).toBeUndefined();
    expect(component['editor'].draft()).toBe(text);
    expect(component['editor']['draftLinks']()).toEqual(choices);
    expect(component['editor'].replyTo()?.id).toBe(testMessage.id);
    component['editor'].saveDraft();
    expect(TestBed.inject(DraftStore).get(testChat.id)).toMatchObject({
      text,
      replyTo: wireMessage.id,
      linkPreviews: choices,
    });
    expect(TestBed.inject(DraftStore).get(testChat.id)).not.toHaveProperty('edit');
  });

  it('confirms changed message text, attachments and link choices before leaving', async () => {
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    component['editor'].updateDraft('Ordinary draft');
    expect(await component['editor']['confirmLeaveEdit']()).toBe(true);
    component['editor'].startEdit(testMessage);
    expect(await component['editor']['confirmLeaveEdit']()).toBe(true);
    expect(discard).not.toHaveBeenCalled();
    component['editor'].updateDraft('Edited text');
    expect(await component['editor']['confirmLeaveEdit']()).toBe(false);
    expect(discard).toHaveBeenCalledWith(DiscardReason.MessageEdit);
    expect(component['editor'].editText()).toBe('Edited text');
    discard.mockResolvedValue(true);
    expect(await component['editor']['confirmLeaveEdit']()).toBe(true);
    // The router may still cancel navigation: approval alone must not clear input.
    expect(component['editor'].editText()).toBe('Edited text');
    component['editor'].cancelEdit();
    component['editor'].startEdit(testMessage);
    const attachments = vi.spyOn(component['composer']()!, 'hasAttachmentEdits').mockReturnValue(true);
    discard.mockResolvedValue(false);
    expect(await component['editor']['confirmLeaveEdit']()).toBe(false);
    attachments.mockReturnValue(false);
    const url = 'https://example.com/';
    await component['editor'].startEdit({ ...testMessage, message: url });
    component['editor'].setLinkChoices([{ url, status: LinkPreviewInputStatus.disabled }]);
    expect(await component['editor']['confirmLeaveEdit']()).toBe(false);
    component['editor'].setLinkChoices([{ url, status: LinkPreviewInputStatus.enabled }]);
    expect(await component['editor']['confirmLeaveEdit']()).toBe(true);
    expect(component['editor'].draft()).toBe('Ordinary draft');
  });

  it('requests the browser unload confirmation only for an active changed edit', () => {
    const unload = () => {
      fixture.detectChanges();
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    component['editor'].updateDraft('Ordinary draft');
    expect(unload()).toBe(false);
    component['editor'].startEdit(testMessage);
    expect(unload()).toBe(false);
    component['editor'].updateDraft('Changed');
    expect(unload()).toBe(true);
    component['editor'].cancelEdit();
    expect(unload()).toBe(false);
  });

  it('keeps typing and reply selection local, persisting once when navigation starts', () => {
    const drafts = TestBed.inject(DraftStore);
    const write = vi.spyOn(TestBed.inject(AccountStorage), 'set');
    for (const text of ['未', '未发', '未发送']) component['editor'].updateDraft(text);
    component['editor'].startReply(testMessage);
    expect(drafts.get(testChat.id)).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    component.ionViewWillLeave();
    expect(drafts.get(testChat.id)).toMatchObject({ text: '未发送', replyTo: wireMessage.id });
    expect(write).toHaveBeenCalledOnce();
    component.ionViewDidLeave();
    expect(write).toHaveBeenCalledOnce();
  });

  it('saves on backgrounding or pagehide, without saving on a visible event or after leaving', async () => {
    const drafts = TestBed.inject(DraftStore);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    component['editor'].updateDraft('后台保留');
    document.dispatchEvent(new Event('visibilitychange'));
    await fixture.whenStable();
    await settleMetadata();
    expect(drafts.get(testChat.id)).toBeUndefined();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(drafts.get(testChat.id)?.text).toBe('后台保留');
    component['editor'].updateDraft('刷新保留');
    window.dispatchEvent(new Event('pagehide'));
    const saved = drafts.get(testChat.id);
    expect(saved?.text).toBe('刷新保留');
    component.ionViewDidLeave();
    window.dispatchEvent(new Event('pagehide'));
    expect(drafts.get(testChat.id)).toBe(saved);
  });

  it('retains unsent text when cancelling an edit and saves that text when leaving during another edit', () => {
    const drafts = TestBed.inject(DraftStore);
    component['editor'].updateDraft('还没有发送');
    component['editor'].startReply(testMessage);
    component['editor'].startEdit(testMessage);
    component['editor'].updateDraft('编辑已发送的消息');
    expect(drafts.get(testChat.id)).toBeUndefined();
    expect(component['editor'].draft()).toBe('还没有发送');
    component['editor'].cancelEdit();
    expect(component['editor'].draft()).toBe('还没有发送');
    component['editor'].startEdit(testMessage);
    component['editor'].updateDraft('另一次编辑');
    component.ionViewWillLeave();
    expect(drafts.get(testChat.id)).toMatchObject({ text: '还没有发送', replyTo: wireMessage.id });
  });

  it('Escape cancels reply/edit states, confirms changed edits and then allows page navigation', async () => {
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    component['editor'].startReply(testMessage);
    await component['editor']['escapeComposer']();
    expect(component['editor'].replyTo()).toBeUndefined();

    component['editor'].startEdit(testMessage);
    await component['editor']['escapeComposer']();
    expect(component['editor']['editTarget']()).toBeUndefined();

    component['editor'].startEdit(testMessage);
    component['editor'].updateDraft('改动过的编辑');
    await component['editor']['escapeComposer']();
    expect(component['editor']['editTarget']()).toBeDefined();
    expect(discard).toHaveBeenCalledOnce();
    discard.mockResolvedValue(true);
    await component['editor']['escapeComposer']();
    expect(component['editor']['editTarget']()).toBeUndefined();
    expect(await component['editor']['escapeComposer']()).toBe(false);
  });

  it('keeps unsent attachments until discarding is confirmed before Escape navigation', async () => {
    const composer = component['composer']()!;
    vi.spyOn(composer, 'hasUnsavedAttachments').mockReturnValue(true);
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    expect(await component['editor']['escapeComposer']()).toBe(true);
    expect(discard).toHaveBeenCalledWith(DiscardReason.Attachments);
    discard.mockResolvedValue(true);
    expect(await component['editor']['escapeComposer']()).toBe(false);
  });

  it('cancels a recording on Escape only after confirmation, without leaving the chat', async () => {
    const composer = component['composer']()!;
    composer.voiceActive.set(true);
    const cancel = vi.spyOn(composer, 'cancelRecording').mockImplementation(() => {});
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    expect(await component['editor']['escapeComposer']()).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    discard.mockResolvedValue(true);
    expect(await component['editor']['escapeComposer']()).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledWith(DiscardReason.Recording);
  });

  it.each(['background', 'transition', 'left'])(
    'persists only the next draft while an earlier send finishes: %s',
    async (mode) => {
      const drafts = TestBed.inject(DraftStore);
      component['editor'].updateDraft('正在发送');
      const sending = component['editor'].sendMessage();
      const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(component['editor'].draft()).toBe('');
      expect(drafts.get(testChat.id)).toBeUndefined();
      component['editor'].updateDraft('下一条草稿');
      component['editor'].startReply(testMessage);
      if (mode === 'background') {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
      } else {
        component.ionViewWillLeave();
        vi.mocked(TestBed.inject(Router).isActive).mockReturnValue(false);
        if (mode === 'left') component.ionViewDidLeave();
      }
      const saved = drafts.get(testChat.id);
      expect(saved).toMatchObject({ text: '下一条草稿', replyTo: wireMessage.id });
      request.flush({
        ...wireMessage,
        id: '9007199254741005',
        clientGeneratedId: request.params?.['clientGeneratedId'],
        message: '正在发送',
      });
      await sending;
      expect(drafts.get(testChat.id)).toBe(saved);
      if (mode !== 'left') {
        expect(component['editor'].draft()).toBe('下一条草稿');
        expect(component['editor'].replyTo()).toBe(testMessage);
      }
      component.ionViewDidLeave();
      expect(drafts.get(testChat.id)).toBe(saved);
    },
  );

  it.each(['Enter', 'send button'])(
    'clears on %s while the outbox writes and preserves the next draft',
    async (submit) => {
      realtime.connected.set(false);
      const outbox = TestBed.inject(MessageOutbox);
      const storage = TestBed.inject(OutboxStorage);
      const write = deferred<void>();
      const record = {
        save: vi.fn().mockReturnValueOnce(write.promise).mockResolvedValue(undefined),
        pauseAfterSaveFailure: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(storage, 'available', 'get').mockReturnValue(true);
      vi.spyOn(storage, 'create').mockReturnValue(record as unknown as OutboxRecord);
      typeText('提交中');
      const textarea = fixture.debugElement.query(By.directive(IonTextarea));
      if (submit === 'Enter')
        textarea.nativeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      else (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
      fixture.detectChanges();
      const [item] = outbox.items();
      expect(item.message().message).toBe('提交中');
      expect(textarea.componentInstance.value).toBe('');
      typeText('下一条');

      write.reject(new Error('Could not write to IndexedDB'));
      expect(await item.saved).toBe(false);
      if (submit === 'Enter') realtime.failure.set(RpcConnectionFailure.Failed);
      fixture.detectChanges();
      expect(outbox.items()).toEqual([item]);
      expect(textarea.componentInstance.value).toBe('下一条');
      expect(fixture.nativeElement.querySelector('.message-error')).not.toBeNull();
      (fixture.nativeElement.querySelector('.retry-button') as HTMLButtonElement).click();
      await vi.waitFor(() => expect(outbox.hasVolatileChanges()).toBe(false));
      realtime.failure.set(undefined);
      fixture.detectChanges();
      expect(item.delivery()).toBe(MessageDelivery.Sending);
      expect(textarea.componentInstance.value).toBe('下一条');
      expect(fixture.nativeElement.querySelector('.message-error')).toBeNull();
    },
  );

  it('restores the draft mention name independently of edits and sends the original UID', async () => {
    const drafts = TestBed.inject(DraftStore);
    await component['composer']()!.insertMention(otherSender);
    expect(drafts.get(testChat.id)).toBeUndefined();
    component['editor'].startEdit({
      ...testMessage,
      message: '@[uid:2]',
      mentions: [{ uid: 2, username: '旧名字', gender: 0 }],
    });
    fixture.detectChanges();
    const textarea = () => fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
    expect(textarea().value).toBe('@旧名字');
    await component['composer']()!.insertMention({ ...otherSender, name: '编辑时的名字' });
    component.ionViewDidLeave();
    expect(drafts.get(testChat.id)).toMatchObject({
      text: '@[uid:2] ',
      mentions: [{ uid: 2, username: otherSender.name }],
    });
    await reenter();
    fixture.detectChanges();
    expect(textarea().value).toBe('@朋友 ');
    typeText('@朋友 你好');
    expect(component['editor'].draft()).toBe('@[uid:2] 你好');
    expect(component['composer']()!.mentionSnapshot()).toMatchObject([{ uid: 2, username: otherSender.name }]);
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
    const sent = await peer.expectAsync('messages.send');
    expect(sent.params?.['message']).toBe('@[uid:2] 你好');
    expect(drafts.get(testChat.id)).toBeUndefined();
    expect(component['editor'].draftMentions().size).toBe(0);
    sent.flush({ ...wireMessage, id: '9007199254741005', clientGeneratedId: sent.params?.['clientGeneratedId'] });
    await fixture.whenStable();
  });

  it('isolates mention names on a topic switch and keeps legacy drafts without a snapshot unchanged', async () => {
    const drafts = TestBed.inject(DraftStore);
    await component['composer']()!.insertMention(otherSender);
    drafts.save(testChat.id, encodeId('100'), '@[uid:2]');
    const legacy = drafts.get(testChat.id, encodeId('100'));
    await enterThread();
    await settleMetadata();
    expect(drafts.get(testChat.id)?.mentions).toEqual([{ uid: 2, username: otherSender.name }]);
    expect(component['composer']()!['display']().text).toBe('@User 2');
    component['editor'].saveDraft();
    expect(drafts.get(testChat.id, encodeId('100'))).toBe(legacy);
    peer.expectNone('groups.listMembers');
  });

  it('restores a draft after leaving and clears persisted text as soon as it is enqueued', async () => {
    component['editor'].updateDraft('保留草稿');
    component.ionViewDidLeave();
    component.ionViewWillEnter();
    if (component.threadId())
      for (const req of peer.match('messages.get')) req.flush({ ...wireMessage, id: decodeId(component.threadId()!) });
    await fixture.whenStable();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [structuredClone(wireMessage)] });
    await fixture.whenStable();
    expect(component['editor'].draft()).toBe('保留草稿');
    const sending = component['editor'].sendMessage();
    expect(component['editor'].draft()).toBe('');
    expect(TestBed.inject(DraftStore).get(testChat.id)).toBeUndefined();
    const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    request.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: request.params?.['clientGeneratedId'],
      message: '保留草稿',
    });
    await sending;
    expect(TestBed.inject(DraftStore).get(testChat.id)).toBeUndefined();
  });

  it('preserves the reply ID while typing during draft restoration and does not restore a cancelled reply', async () => {
    const drafts = TestBed.inject(DraftStore);
    component.ionViewDidLeave();
    drafts.save(testChat.id, undefined, '回复草稿', testMessage.id);
    component.ionViewWillEnter();
    if (component.threadId())
      for (const req of peer.match('messages.get')) req.flush({ ...wireMessage, id: decodeId(component.threadId()!) });
    await fixture.whenStable();
    const replyRequest = peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [structuredClone(wireMessage)] });
    component['editor'].updateDraft('继续编辑');
    expect(drafts.get(testChat.id)?.replyTo).toBe(wireMessage.id);
    component['editor'].cancelReply();
    replyRequest.flush(structuredClone(wireMessage));
    await fixture.whenStable();
    expect(component['editor'].replyTo()).toBeUndefined();
    expect(drafts.get(testChat.id)).toMatchObject({ text: '回复草稿', replyTo: wireMessage.id });
    component.ionViewWillLeave();
    expect(drafts.get(testChat.id)).toMatchObject({ text: '继续编辑', replyTo: undefined });
  });

  it('keeps a failed row in the root outbox across leaving and reentry without restoring submitted input', async () => {
    component['editor'].updateDraft('待重试');
    const sending = component['editor'].sendMessage();
    const item = component['outbox'].items()[0];
    expect(component['editor'].draft()).toBe('');
    expect(component['timeline'].rows().at(-1)?.outgoing).toBe(item);
    peer.expect('messages.send', (params) => params['chatId'] === wireChat.id).error(RpcErrorCode.Unavailable);
    await sending;
    fixture.detectChanges();
    const row: HTMLElement = fixture.nativeElement.querySelector('app-message:last-child');
    expect(row.textContent).toContain('待重试');
    expect(row.querySelector('.retry-button')).not.toBeNull();
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(component['editor'].draft()).toBe('');
    component.ionViewDidLeave();
    expect(TestBed.inject(DraftStore).get(testChat.id)).toBeUndefined();
    expect(TestBed.inject(MessageOutbox).items()).toEqual([item]);
    await reenter();
    expect(component['editor'].draft()).toBe('');
    expect(component['timeline'].rows().at(-1)?.outgoing).toBe(item);
    expect(fixture.nativeElement.querySelector('app-message:last-child .retry-button')).not.toBeNull();
    fixture.nativeElement.querySelector('app-message:last-child .retry-button').click();
    const retrying = item.operation;
    fixture.detectChanges();
    expect(item.delivery()).toBe(MessageDelivery.Sending);
    expect(fixture.nativeElement.querySelector('app-message:last-child .retry-button')).toBeNull();
    peer.expect('messages.send', (params) => params['chatId'] === wireChat.id).error(RpcErrorCode.Unavailable);
    await retrying;
    await fixture.whenStable();
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(fixture.nativeElement.querySelector('app-message:last-child .retry-button ion-icon')).not.toBeNull();
  });

  it.each(['response', 'notification'])(
    'retries the failed row with the same UUID and renders one confirmation when %s arrives first',
    async (firstAcknowledgement) => {
      component['editor'].draft.set('  新消息  ');
      const sending = component['editor'].sendMessage();
      const item = component['outbox'].items()[0];
      const first = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(first.params?.['message']).toBe('新消息');
      const body = structuredClone(first.params);
      expect(body?.['clientGeneratedId']).toBe(item.clientGeneratedId);
      expect(component['editor'].draft()).toBe('');
      fixture.detectChanges();
      const local = fixture.debugElement.queryAll(By.directive(Message)).at(-1)!;
      const message = local.componentInstance as Message<MessageContent>;
      expect(message.message().id).toBeUndefined();
      expect(message.delivery()).toBe(MessageDelivery.Sending);
      expect(local.nativeElement.textContent).toContain('新消息');
      first.error(RpcErrorCode.Unavailable);
      await sending;
      fixture.detectChanges();
      expect(component['editor'].draft()).toBe('');
      expect(message.delivery()).toBe(MessageDelivery.Failed);
      expect(local.nativeElement.querySelector('.retry-button')).not.toBeNull();

      component['editor'].updateDraft('确认期间继续写');
      component['editor'].startReply(testMessage);
      local.nativeElement.querySelector('.retry-button').click();
      const retrying = item.operation;
      expect(component['outbox'].retry(item)).toBe(retrying);
      fixture.detectChanges();
      expect(local.nativeElement.querySelector('.retry-button')).toBeNull();
      expect(local.query(By.css('time app-message-status ion-icon')).componentInstance.icon).toBe(timeOutline);
      const retry = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(retry.params).toEqual(body);
      const response = {
        ...wireMessage,
        id: '9007199254741005',
        clientGeneratedId: item.clientGeneratedId,
        message: '新消息',
      };
      const echoed = { ...response, id: encodeId(response.id), chatId: testChat.id };
      if (firstAcknowledgement === 'notification') {
        incoming.next(echoed);
        fixture.detectChanges();
        expect(fixture.debugElement.queryAll(By.directive(Message))).toHaveLength(2);
      }
      retry.flush(structuredClone(response));
      await retrying;
      if (firstAcknowledgement === 'response') incoming.next(echoed);
      await fixture.whenStable();
      expect(component['conversation'].items()).toHaveLength(2);
      expect(component['timeline'].rows().filter((row) => row.key === item.clientGeneratedId)).toHaveLength(1);
      expect(component['outbox'].items()).toEqual([]);
      const confirmed = fixture.debugElement.queryAll(By.directive(Message));
      expect(confirmed).toHaveLength(2);
      expect(confirmed.at(-1)!.nativeElement).toBe(local.nativeElement);
      expect(message.message().id).toBe(encodeId(response.id));
      expect(message.interactive()).toBe(true);
      expect(local.nativeElement.querySelector('.retry-button')).toBeNull();
      expect(component['editor'].draft()).toBe('确认期间继续写');
      expect(component['editor'].replyTo()).toBe(testMessage);
      expect(component['composer']()!.text()).toBe('确认期间继续写');
    },
  );

  it('appends local rows in submission order after confirmed messages regardless of createdAt', async () => {
    const timestamp = vi.spyOn(Date.prototype, 'toISOString');
    timestamp.mockReturnValueOnce('2000-01-02T00:00:00Z');
    component['editor'].updateDraft('第一条本地消息');
    const firstSending = component['editor'].sendMessage();
    const firstRequest = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    timestamp.mockReturnValueOnce('2000-01-01T00:00:00Z');
    component['editor'].updateDraft('第二条本地消息');
    void component['editor'].sendMessage();
    const [first, second] = component['outbox'].items();
    expect(first.clientGeneratedId).not.toBe(second.clientGeneratedId);
    expect(first.message().createdAt).toBe('2000-01-02T00:00:00Z');
    expect(second.message().createdAt).toBe('2000-01-01T00:00:00Z');
    peer.expectNone('messages.send');
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741005'),
      clientGeneratedId: 'live-between-submissions-and-confirmation',
      message: '已确认的新消息',
    });
    fixture.detectChanges();
    const rendered = fixture.debugElement.queryAll(By.directive(Message));
    expect(rendered.map((row) => (row.componentInstance as Message<MessageContent>).message().message)).toEqual([
      '测试消息',
      '已确认的新消息',
      '第一条本地消息',
      '第二条本地消息',
    ]);
    expect(
      component['timeline']
        .rows()
        .slice(-2)
        .map((row) => row.outgoing),
    ).toEqual([first, second]);
    expect(component['editor'].draft()).toBe('');
    firstRequest.flush({
      ...wireMessage,
      id: '9007199254741007',
      clientGeneratedId: firstRequest.params?.['clientGeneratedId'],
      message: '第一条本地消息',
    });
    await firstSending;
    const secondRequest = await peer.expectAsync('messages.send', (params) => params['chatId'] === wireChat.id);
    secondRequest.error(RpcErrorCode.Unavailable);
    await vi.waitFor(() => expect(second.delivery()).toBe(MessageDelivery.Failed));
    await fixture.whenStable();
    const rows = fixture.debugElement.queryAll(By.directive(Message));
    expect(rows).toHaveLength(4);
    expect(rows.at(-1)!.nativeElement).toBe(rendered.at(-1)!.nativeElement);
    expect(component['timeline'].rows().at(-1)?.outgoing).toBe(second);
    expect(second.delivery()).toBe(MessageDelivery.Failed);
  });

  it('offers recent speakers immediately and skips the author already notified by a reply', async () => {
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741005'),
      clientGeneratedId: 'speaker',
      sender: otherSender,
    });
    const target = {
      ...testMessage,
      id: encodeId('9007199254741007'),
      clientGeneratedId: 'reply-target',
      sender: { uid: 3, name: 'Alice', gender: 0 },
    };
    incoming.next(target);
    component['editor'].replyTo.set(target);
    fixture.detectChanges();
    const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
    const input = await textarea.getInputElement();
    input.value = '@';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    fixture.detectChanges();
    const rows = fixture.nativeElement.querySelectorAll('.mentions ion-item');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain(otherSender.name);
    rows[0].click();
    expect(component['editor'].draft()).toBe('@[uid:2] ');
    expect(component['editor'].replyTo()).toBe(target);
    peer.expectNone('groups.listMembers');
  });

  it('closes mention suggestions when the send button submits a literal @', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.invalidate();
    const details = chats.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
    await details;
    fixture.detectChanges();

    const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
    const input = await textarea.getInputElement();
    input.value = '@';
    input.setSelectionRange(1, 1);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      typeText('@');
      await vi.advanceTimersByTimeAsync(200);
    } finally {
      vi.useRealTimers();
    }
    const members = peer.expect('groups.listMembers');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.mentions')?.textContent).toContain('全体成员');
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
    const sent = await peer.expectAsync('messages.send');
    expect(sent.params?.['message']).toBe('@');
    sent.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: sent.params?.['clientGeneratedId'],
      message: '@',
    });
    fixture.detectChanges();
    const popupAfterSend = fixture.nativeElement.querySelector('.mentions');

    members.flush({
      members: [{ uid: 42, username: 'Alice', gender: 0, role: GroupRole.member, joinedAt: wireMessage.createdAt }],
    });
    fixture.detectChanges();
    expect(popupAfterSend).toBeNull();
    expect(fixture.nativeElement.querySelector('.mentions')).toBeNull();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(component['editor'].draft()).toBe('');
    peer.expectNone('messages.send');
  });

  it('sends later text while an attachment uploads and displays confirmations in server order', async () => {
    const media = pendingUpload();
    component['editor'].updateDraft('附件消息');
    void component['editor'].sendMessage({
      messageType: MessageType.text,
      attachmentIds: [],
      uploads: [media.upload],
    });
    const attachmentItem = component['outbox'].items()[0];
    typeText('先发的文字');
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
    const firstText = await peer.expectAsync('messages.send', (params) => params['chatId'] === wireChat.id);
    expect(firstText.params?.['message']).toBe('先发的文字');
    expect(firstText.params?.['attachmentIds']).toEqual([]);
    typeText('后发的文字');
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
    const [, firstTextItem, secondTextItem] = component['outbox'].items();
    fixture.detectChanges();
    expect(component['timeline'].rows()).toHaveLength(4);
    expect(attachmentItem.delivery()).toBe(MessageDelivery.Sending);
    expect(media.upload.state().status).toBe(UploadStatus.Uploading);
    peer.expectNone('messages.send');
    typeText('继续保留的草稿');
    firstText.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: firstTextItem.clientGeneratedId,
      message: '先发的文字',
    });
    const secondText = await peer.expectAsync('messages.send', (params) => params['chatId'] === wireChat.id);
    expect(secondText.params?.['message']).toBe('后发的文字');
    expect(secondText.params?.['clientGeneratedId']).toBe(secondTextItem.clientGeneratedId);
    secondText.flush({
      ...wireMessage,
      id: '9007199254741007',
      clientGeneratedId: secondTextItem.clientGeneratedId,
      message: '后发的文字',
    });
    await vi.waitFor(() => expect(secondTextItem.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(media.upload.state().status).toBe(UploadStatus.Uploading);
    expect(component['outbox'].items()).toEqual([attachmentItem]);
    expect(component['timeline'].rows().map((row) => row.message.message)).toEqual([
      '测试消息',
      '先发的文字',
      '后发的文字',
      '附件消息',
    ]);
    media.finish(encodeId('100'));
    const attachment = await peer.expectAsync('messages.send', (params) => params['chatId'] === wireChat.id);
    expect(attachment.params?.['message']).toBe('附件消息');
    expect(attachment.params?.['attachmentIds']).toEqual(['100']);
    attachment.flush({
      ...wireMessage,
      id: '9007199254741009',
      clientGeneratedId: attachmentItem.clientGeneratedId,
      message: '附件消息',
      hasAttachments: true,
      attachments: [{ id: '100', url: media.upload.url, fileName: 'edit.png', kind: 'image/png', size: 5 }],
    });
    await vi.waitFor(() => expect(attachmentItem.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(component['timeline'].rows().map((row) => row.message.id)).toEqual([
      testMessage.id,
      encodeId('9007199254741005'),
      encodeId('9007199254741007'),
      encodeId('9007199254741009'),
    ]);
    expect(fixture.debugElement.queryAll(By.directive(Message))).toHaveLength(4);
    expect(component['timeline'].rows().filter((row) => row.key === attachmentItem.clientGeneratedId)).toHaveLength(1);
    expect(component['outbox'].items()).toEqual([]);
    expect(component['editor'].draft()).toBe('继续保留的草稿');
    expect(component['composer']()!.text()).toBe('继续保留的草稿');
  });

  it('moves the selected reply into the failed row and retries it without changing the next reply draft', async () => {
    vi.spyOn(IonTextarea.prototype, 'setFocus').mockResolvedValue();
    component['editor'].startReply(testMessage);
    component['editor'].draft.set('回复内容');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.reply-context').textContent).toContain('测试用户');
    const sending = component['editor'].sendMessage();
    const item = component['outbox'].items()[0];
    const first = peer.expect('messages.send');
    expect(first.params?.['chatId']).toBe(wireChat.id);
    expect(first.params?.['replyToId']).toBe(wireMessage.id);
    expect(component['editor'].draft()).toBe('');
    expect(component['editor'].replyTo()).toBeUndefined();
    expect(component['editor'].savedReplyId()).toBeUndefined();
    expect(item.message().replyToMessage).toMatchObject(testMessage);
    first.error(RpcErrorCode.Unavailable, 'Unavailable');
    await sending;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.reply-context')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message:last-child .reply-preview').textContent).toContain(
      '测试消息',
    );
    const nextReply = { ...testMessage, id: encodeId('9007199254741009'), clientGeneratedId: 'next-reply' };
    component['editor'].updateDraft('下一条回复');
    component['editor'].startReply(nextReply);
    const retrying = component['outbox'].retry(item);
    const retry = peer.expect('messages.send');
    expect(retry.params).toEqual(first.params);
    retry.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: retry.params?.['clientGeneratedId'],
      message: '回复内容',
      replyToMessage: structuredClone(wireMessage),
    });
    await retrying;
    await fixture.whenStable();
    expect(component['editor'].draft()).toBe('下一条回复');
    expect(component['editor'].replyTo()).toBe(nextReply);
    const nextSending = component['editor'].sendMessage();
    const next = peer.expect('messages.send');
    expect(next.params?.['clientGeneratedId']).not.toBe(item.clientGeneratedId);
    expect(next.params?.['replyToId']).toBe(decodeId(nextReply.id));
    next.error(RpcErrorCode.Unavailable, 'Unavailable');
    await nextSending;
    expect(component['editor'].replyTo()).toBeUndefined();
    expect(component['outbox'].items().at(-1)?.message().replyToMessage).toMatchObject(nextReply);
  });

  it('advances only after a pending row is confirmed in place and does not rewind when deleted', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const first: HTMLElement = fixture.nativeElement.querySelector('app-message');
    vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 60));
    typeText('等待确认');
    const sending = component['editor'].sendMessage();
    const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    await fixture.whenStable();
    const local: HTMLElement = fixture.nativeElement.querySelector('.message-list > app-message:last-child');
    vi.spyOn(local, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 60, 300, 60));
    vi.spyOn(TestBed.inject(ChatStore), 'cachedUnreadReactions').mockReturnValue(0);
    component.ionViewDidEnter();
    (await peer.expectAsync('chats.listMentions', { chatId: wireChat.id })).flush({ messageIds: [] });
    await fixture.whenStable();
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    await component['scroll'].trackScroll();
    expect(markRead.mock.calls).toEqual([[testChat.id, testMessage.id]]);

    const confirmedId = encodeId('9007199254741010');
    request.flush({
      ...wireMessage,
      id: decodeId(confirmedId),
      clientGeneratedId: request.params?.['clientGeneratedId'] as string,
    });
    await sending;
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.message-list > app-message:last-child')).toBe(local);
    await component['scroll'].trackScroll();
    expect(markRead.mock.calls).toEqual([
      [testChat.id, testMessage.id],
      [testChat.id, confirmedId],
    ]);

    component['conversation'].delete(confirmedId);
    await fixture.whenStable();
    await component['scroll'].trackScroll();
    expect(markRead).toHaveBeenCalledTimes(2);
  });

  it.each(['success', 'failure'])(
    'preserves the next draft while resolving an earlier send %s across reentry',
    async (result) => {
      const accept = vi.spyOn(TestBed.inject(Connection), 'accept');
      component['editor'].draft.set('第一次进入的消息');
      const oldSending = component['editor'].sendMessage();
      const oldRequest = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      const oldItem = component['outbox'].items()[0];
      component.ionViewDidLeave();
      await reenter();
      expect(component['editor'].draft()).toBe('');
      expect(component['timeline'].rows().at(-1)?.outgoing).toBe(oldItem);
      component['editor'].draft.set('再次进入的消息');
      component['editor'].replyTo.set(testMessage);
      void component['editor'].sendMessage();
      const newItem = component['outbox'].items().at(-1)!;
      expect(
        component['timeline']
          .rows()
          .slice(-2)
          .map((row) => row.outgoing),
      ).toEqual([oldItem, newItem]);
      expect(component['editor'].draft()).toBe('');
      expect(component['editor'].replyTo()).toBeUndefined();
      peer.expectNone('messages.send');
      component['editor'].updateDraft('第三条尚未发送');
      component['editor'].startReply(testMessage);
      const open = vi.spyOn(component['conversation'], 'open');
      if (result === 'success')
        oldRequest.flush({
          ...wireMessage,
          id: '9007199254741005',
          clientGeneratedId: oldRequest.params!['clientGeneratedId'],
          message: oldRequest.params!['message'],
        });
      else oldRequest.error(RpcErrorCode.Unavailable, 'Unavailable');
      await oldSending;
      expect(oldItem.delivery()).toBe(result === 'success' ? MessageDelivery.Sent : MessageDelivery.Failed);
      const newRequest = await peer.expectAsync('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(newRequest.params!['clientGeneratedId']).toBe(newItem.clientGeneratedId);
      expect(newRequest.params!['message']).toBe('再次进入的消息');
      expect(newRequest.params!['replyToId']).toBe(wireMessage.id);
      expect(oldItem.delivery()).toBe(result === 'success' ? MessageDelivery.Sent : MessageDelivery.Failed);
      expect(component['editor'].draft()).toBe('第三条尚未发送');
      expect(component['editor'].replyTo()).toBe(testMessage);
      expect(open).not.toHaveBeenCalled();
      expect(accept).toHaveBeenCalledTimes(result === 'success' ? 1 : 0);
      newRequest.error(RpcErrorCode.Unavailable, 'Unavailable');
      await vi.waitFor(() => expect(newItem.delivery()).toBe(MessageDelivery.Failed));
      await fixture.whenStable();
      expect(newItem.delivery()).toBe(MessageDelivery.Failed);
      expect(component['timeline'].rows().at(-1)?.outgoing).toBe(newItem);
      expect(component['editor'].draft()).toBe('第三条尚未发送');
      expect(component['editor'].replyTo()).toBe(testMessage);
    },
  );

  it('continues queued sends after page destruction and releases them before the next page opens', async () => {
    const outbox = TestBed.inject(MessageOutbox);
    component['editor'].draft.set('销毁前第一条');
    const firstSending = component['editor'].sendMessage();
    const firstRequest = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    component['editor'].draft.set('销毁前第二条');
    void component['editor'].sendMessage();
    const [first, second] = outbox.items();
    const oldConversation = component['conversation'];
    fixture.destroy();
    expect(outbox.items()).toEqual([first, second]);
    firstRequest.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: firstRequest.params!['clientGeneratedId'],
      message: firstRequest.params!['message'],
    });
    await firstSending;
    const secondRequest = await peer.expectAsync('messages.send', (params) => params['chatId'] === wireChat.id);
    expect(secondRequest.params!['clientGeneratedId']).toBe(second.clientGeneratedId);
    secondRequest.flush({
      ...wireMessage,
      id: '9007199254741007',
      clientGeneratedId: secondRequest.params!['clientGeneratedId'],
      message: secondRequest.params!['message'],
    });
    await vi.waitFor(() => expect(second.published()).toBe(true));
    expect(first.published()).toBe(true);
    expect(second.published()).toBe(true);
    expect(oldConversation.items()).toEqual([]);
    expect(outbox.items()).toEqual([]);

    ({ fixture, component } = createPage());
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        structuredClone(wireMessage),
        { ...wireMessage, id: '9007199254741005', clientGeneratedId: first.clientGeneratedId, message: '销毁前第一条' },
        {
          ...wireMessage,
          id: '9007199254741007',
          clientGeneratedId: second.clientGeneratedId,
          message: '销毁前第二条',
        },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component['outbox']).toBe(outbox);
    expect(component['editor'].draft()).toBe('');
    expect(component['conversation'].items().map((message) => message.id)).toEqual([
      testMessage.id,
      encodeId('9007199254741005'),
      encodeId('9007199254741007'),
    ]);
    expect(fixture.debugElement.queryAll(By.directive(Message))).toHaveLength(3);
    expect(outbox.items()).toEqual([]);
  });

  it('allows selecting the next reply while a submitted reply is still sending', async () => {
    component['editor'].replyTo.set(testMessage);
    component['editor'].draft.set('正在回复');
    const sending = component['editor'].sendMessage();
    const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    const item = component['outbox'].items()[0];
    const nextReply = { ...testMessage, id: encodeId('999'), clientGeneratedId: 'next-reply-999' };
    component['editor'].startReply(nextReply);
    expect(component['editor'].replyTo()).toBe(nextReply);
    expect(item.message().replyToMessage).toMatchObject(testMessage);
    expect(request.params!['replyToId']).toBe(wireMessage.id);
    request.error(RpcErrorCode.Unavailable, 'Unavailable');
    await sending;
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(component['editor'].draft()).toBe('');
    expect(component['editor'].replyTo()).toBe(nextReply);
  });

  it.each([false, true])('selects the original reply on a fresh collection link, retrying: %s', async (retrying) => {
    Object.defineProperty(Element.prototype, 'animate', { value: vi.fn(), configurable: true });
    const focus = vi.spyOn(IonTextarea.prototype, 'setFocus').mockResolvedValue();
    const id = '9007199254741999';
    fixture.destroy();
    ({ fixture, component } = createPage());
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.componentRef.setInput('reply', id);
    fixture.detectChanges();
    let request = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: id });
    if (retrying) {
      request.error(RpcErrorCode.Unavailable, 'Unavailable');
      await vi.waitFor(() => expect(component['conversation'].error()).toBe(ConversationError.Open));
      expect(component['editor'].replyTo()).toBeUndefined();
      component['history'].retry();
      request = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: id });
    }
    request.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...structuredClone(wireMessage), id, message: '原会话最新内容' }],
    });
    await settleMetadata();
    await vi.waitFor(() => expect(component['editor'].replyTo()).toMatchObject({ id: encodeId(id) }));
    await fixture.whenStable();
    expect(component['editor'].replyTo()).toBe(component['conversation'].items()[0]);
    expect(component['editor'].replyTo()?.message).toBe('原会话最新内容');
    expect(focus).toHaveBeenCalled();
    fixture.componentRef.setInput('reply', 'invalid');
    fixture.detectChanges();
    expect(component.reply()).toBeUndefined();
    peer.expectNone('messages.list');
    fixture.destroy();
    Reflect.deleteProperty(Element.prototype, 'animate');
  });

  it('sends a draft with its original quote after the target is recalled', async () => {
    component['editor'].startReply(testMessage);
    component['editor'].updateDraft('仍要发送的回复');
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, isDeleted: true, message: undefined, threadInfo: { replyCount: 1 } },
    });
    fixture.detectChanges();
    const preview = fixture.nativeElement.querySelector('.reply-context button.reply-description') as HTMLButtonElement;
    expect(preview.textContent).toContain('消息已删除');
    expect(preview.disabled).toBe(true);

    const sending = component['editor'].sendMessage();
    const request = await peer.expectAsync(
      'messages.send',
      (params) => params['message'] === '仍要发送的回复' && params['replyToId'] === wireMessage.id,
    );
    expect(component['outbox'].items()[0].message().replyToMessage).toMatchObject({
      id: testMessage.id,
      isDeleted: true,
      message: undefined,
    });
    request.flush({
      ...wireMessage,
      id: '9007199254741101',
      clientGeneratedId: request.params?.['clientGeneratedId'],
      message: '仍要发送的回复',
      replyToMessage: { ...wireMessage, message: null, isDeleted: true, mentions: [], attachments: [] },
    });
    await sending;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message .reply-preview').textContent).toContain('消息已删除');
  });

  it.each(['not found', 'late snapshot'])(
    'restores a saved draft after its quote was recalled (%s)',
    async (result) => {
      component['editor'].savedReplyId.set(testMessage.id);
      component['editor'].updateDraft('保留的草稿');
      const restoring = component['editor']['restoreReply'](testMessage.id);
      const request = peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });
      if (result === 'not found') request.error(RpcErrorCode.NotFound);
      else {
        events.next({
          type: ServerWsMessageType.messagesBulkDeleted,
          payload: { chatId: testChat.id, messageIds: [testMessage.id] },
        });
        request.flush(wireMessage);
      }
      await restoring;
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.reply-context').textContent).toContain('消息已删除');
      expect(component['editor'].savedReplyId()).toBe(testMessage.id);
      expect(component['editor'].draft()).toBe('保留的草稿');
      if (result === 'not found') {
        const sending = component['editor'].sendMessage();
        const send = await peer.expectAsync('messages.send', (params) => params['replyToId'] === wireMessage.id);
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('app-message .reply-preview').textContent).toContain('消息已删除');
        send.flush({
          ...wireMessage,
          id: '9007199254741101',
          clientGeneratedId: send.params?.['clientGeneratedId'],
          message: '保留的草稿',
          replyToMessage: { ...wireMessage, message: null, isDeleted: true, mentions: [], attachments: [] },
        });
        await sending;
      }
    },
  );

  it('keeps the reply preview when the quoted message is recalled through the change stream', () => {
    const reply = {
      ...testMessage,
      id: encodeId('9007199254741101'),
      clientGeneratedId: 'reply',
      message: '回复正文',
      replyToMessage: { ...testMessage, mentions: [] },
    };
    incoming.next(reply);
    fixture.detectChanges();
    const list = fixture.nativeElement.querySelector('.message-list') as HTMLElement;
    const preview = list.querySelector('.reply-preview');
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    fixture.detectChanges();

    expect(list.querySelectorAll('app-message')).toHaveLength(1);
    expect(list.querySelector('.message-text')?.textContent).toBe(reply.message);
    expect(list.querySelector('.reply-preview')).toBe(preview);
    expect(preview?.querySelector('.reply-text')?.textContent).toBe('消息已删除');
  });

  it('resolves an ID-only menu selection against the latest message', async () => {
    TestBed.inject(ChatStore).invalidate();
    const details = TestBed.inject(ChatStore).ensureDetails(testChat.id);
    peer
      .expect('groups.get', { chatId: wireChat.id })
      .flush({ ...structuredClone(wireChat), myRole: GroupRole.member });
    await details;
    component['menu']()!['selection'].set({
      messageId: testMessage.id,
      element: document.createElement('div'),
      rect: new DOMRect(),
      own: false,
    });
    events.next({ type: ServerWsMessageType.messageUpdated, payload: { ...testMessage, message: '编辑后的消息' } });
    fixture.detectChanges();
    expect(component['menu']()!['message']()?.message).toBe('编辑后的消息');
    expect(component['menu']()!['selection']()).not.toHaveProperty('message');
  });

  it('lets a group admin add an everyone mention while editing an ordinary message', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.invalidate();
    const details = chats.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
    await details;
    component['editor'].startEdit(testMessage);
    fixture.detectChanges();

    const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
    const input = await textarea.getInputElement();
    const text = testMessage.message + ' @';
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    typeText(text);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.mentions ion-item')?.textContent).toContain('全体成员');
    });
    (fixture.nativeElement.querySelector('.mentions ion-item') as HTMLElement).click();
    expect(textarea.value).toBe(testMessage.message + ' @全体成员 ');
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();

    const request = await peer.expectAsync('messages.edit');
    const message = testMessage.message + ' @[all]';
    expect(request.params?.['message']).toBe(message);
    const item = component['outbox'].items()[0];
    expect(item.message().metadata?.mentionsEveryone).toBe(true);
    request.flush({ ...wireMessage, message, metadata: { linkPreviews: [], mentionsEveryone: true }, isEdited: true });
    await item.operation;
  });

  it('protects a changed edit when switching targets and restores the ordinary draft upload on cancel', async () => {
    const editor = component['editor'];
    const composer = component['composer']()!;
    const draft = pendingUpload('draft.png').upload;
    const edit = pendingUpload().upload;
    composer['uploads'].set([draft]);
    fixture.detectChanges();
    await editor.startEdit(testMessage);
    fixture.detectChanges();
    expect(composer['uploads']()).toEqual([]);
    composer['uploads'].set([edit]);
    editor.updateDraft('保留本次修改');
    const next = { ...testMessage, id: encodeId('9007199254741005'), clientGeneratedId: 'next', message: '下一条' };
    const discard = vi
      .spyOn(TestBed.inject(DiscardChanges), 'confirm')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    await editor.startEdit(next);
    expect(discard).toHaveBeenCalledWith(DiscardReason.MessageEdit);
    expect(editor.editText()).toBe('保留本次修改');
    expect(edit.dispose).not.toHaveBeenCalled();
    await editor.startEdit(next);
    fixture.detectChanges();
    expect(editor.editText()).toBe(next.message);
    expect(edit.dispose).toHaveBeenCalledOnce();
    editor.cancelEdit();
    fixture.detectChanges();
    expect(composer['uploads']()).toEqual([draft]);
    expect(draft.dispose).not.toHaveBeenCalled();
    await editor.startEdit(testMessage);
    fixture.detectChanges();
    composer.reset();
    expect(draft.dispose).toHaveBeenCalledOnce();
  });

  it('keeps text available to copy but prevents submitting a recalled edit', async () => {
    const editor = component['editor'];
    editor.updateDraft('原草稿');
    await editor.startEdit(testMessage);
    fixture.detectChanges();
    editor.updateDraft('我的修改');
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    fixture.detectChanges();
    expect(component['composer']()!.text()).toBe('我的修改');
    expect(fixture.nativeElement.querySelector('.reply-description').textContent).not.toContain(testMessage.message);
    expect(fixture.nativeElement.querySelector('.send-button').disabled).toBe(true);
    await editor.sendMessage();
    peer.expectNone('messages.edit');
    expect(component['outbox'].items()).toEqual([]);
    editor.cancelEdit();
    fixture.detectChanges();
    expect(component['composer']()!.text()).toBe('原草稿');
    expect(editor.editRecalled()).toBe(false);
  });

  it('enqueues an edit and immediately restores the separate unsent draft and reply', async () => {
    component['editor'].updateDraft('未发送的草稿');
    component['editor'].startReply(testMessage);
    component['editor'].startEdit(testMessage);
    component['editor'].updateDraft('编辑内容');
    const sending = component['editor'].sendMessage({
      messageType: MessageType.text,
      attachmentIds: [encodeId('100')],
    });
    const item = component['outbox'].items()[0];
    expect(item.editId).toBe(testMessage.id);
    expect(item.threadId).toBeUndefined();
    expect(component['editor'].editing()).toBeUndefined();
    expect(component['editor'].draft()).toBe('未发送的草稿');
    expect(component['editor'].replyTo()).toBe(testMessage);
    expect(component['editor'].savedReplyId()).toBeUndefined();
    fixture.detectChanges();
    expect(component['composer']()!.text()).toBe('未发送的草稿');
    expect(component['timeline'].rows()).toHaveLength(1);
    expect(component['timeline'].rows()[0].outgoing).toBe(item);
    expect(component['timeline'].rows()[0].message.message).toBe('编辑内容');
    const request = peer.expect('messages.edit', {
      chatId: wireChat.id,
      messageId: wireMessage.id,
      message: '编辑内容',
      attachmentIds: ['100'],
    });
    peer.expectNone('messages.send');
    request.flush({ ...wireMessage, message: '编辑内容', isEdited: true });
    await sending;
    await fixture.whenStable();
    expect(component['conversation'].items()[0].message).toBe('编辑内容');
    expect(component['timeline'].rows()).toHaveLength(1);
    expect(component['editor'].draft()).toBe('未发送的草稿');
    expect(component['editor'].replyTo()).toMatchObject({ id: testMessage.id, message: '编辑内容', isEdited: true });
    expect(component['outbox'].items()).toEqual([]);
  });

  it('edits a pending outgoing item in place and immediately restores the unsent draft and reply', async () => {
    const outbox = TestBed.inject(MessageOutbox);
    const media = pendingUpload();
    const composition = { messageType: MessageType.text, attachmentIds: [], uploads: [media.upload] };
    component['editor'].updateDraft('原待发消息');
    const sending = component['editor'].sendMessage(composition);
    const item = outbox.items()[0];
    fixture.detectChanges();
    const originalRows = fixture.debugElement.queryAll(By.directive(Message));
    const local = originalRows.at(-1)!;
    const rowKeys = component['timeline'].rows().map((row) => row.key);
    expect(originalRows).toHaveLength(2);
    expect(local.nativeElement.textContent).toContain('原待发消息');
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');

    const edit = vi.spyOn(outbox, 'edit');
    const enqueue = vi.spyOn(outbox, 'enqueue');
    const enqueueEdit = vi.spyOn(outbox, 'enqueueEdit');
    component['editor'].updateDraft('未提交的下一条草稿');
    component['editor'].startReply(testMessage);
    component['editor'].startEdit(item);
    fixture.detectChanges();
    expect(component['editor'].editing()?.message).toBe('原待发消息');
    expect(component['composer']()!.text()).toBe('原待发消息');
    typeText('  修改后的待发消息  ');
    const editing = component['editor'].sendMessage(composition);
    const operation = item.operation;
    expect(edit).toHaveBeenCalledExactlyOnceWith(item, '修改后的待发消息', composition);
    expect(enqueue).not.toHaveBeenCalled();
    expect(enqueueEdit).not.toHaveBeenCalled();
    expect(outbox.items()).toEqual([item]);
    expect(component['editor'].editing()).toBeUndefined();
    expect(component['editor'].draft()).toBe('未提交的下一条草稿');
    expect(component['editor'].replyTo()).toBe(testMessage);
    fixture.detectChanges();
    expect(component['composer']()!.text()).toBe('未提交的下一条草稿');
    expect(component['timeline'].rows().map((row) => row.key)).toEqual(rowKeys);
    expect(component['timeline'].rows().at(-1)?.outgoing).toBe(item);
    expect(fixture.debugElement.queryAll(By.directive(Message)).map((row) => row.nativeElement)).toEqual(
      originalRows.map((row) => row.nativeElement),
    );
    expect((local.componentInstance as Message<MessageContent>).message().message).toBe('修改后的待发消息');
    expect(local.nativeElement.textContent).toContain('修改后的待发消息');
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');
    typeText('编辑退出后继续写草稿');

    media.finish(encodeId('100'));
    const request = await peer.expectAsync('messages.send', (params) => params['chatId'] === wireChat.id);
    expect(request.params!['message']).toBe('修改后的待发消息');
    expect(request.params!['attachmentIds']).toEqual(['100']);
    request.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: request.params!['clientGeneratedId'] as string,
      message: '修改后的待发消息',
      hasAttachments: true,
      attachments: [{ id: '100', url: media.upload.url, fileName: 'edit.png', kind: 'image/png', size: 5 }],
    });
    await Promise.all([sending, editing, operation]);
    await vi.waitFor(() => expect(item.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(component['timeline'].rows()).toHaveLength(2);
    expect(fixture.debugElement.queryAll(By.directive(Message)).at(-1)!.nativeElement).toBe(local.nativeElement);
    expect((local.componentInstance as Message<MessageContent>).message().message).toBe('修改后的待发消息');
    expect(component['editor'].draft()).toBe('编辑退出后继续写草稿');
    expect(component['editor'].replyTo()).toBe(testMessage);
    expect(component['composer']()!.text()).toBe('编辑退出后继续写草稿');
    expect(outbox.items()).toEqual([]);
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');
  });

  it('preserves an open outgoing edit with locked uploads and create acknowledgement, then PATCHes the released item', async () => {
    const outbox = TestBed.inject(MessageOutbox);
    const retained = pendingUpload('retained.png');
    const removed = pendingUpload('removed.png');

    component['editor'].updateDraft('创建时的正文');
    const sending = component['editor'].sendMessage({
      messageType: MessageType.text,
      attachmentIds: [],
      uploads: [retained.upload, removed.upload],
    });
    const item = outbox.items()[0];
    component['editor'].updateDraft('下一条未发送草稿');
    component['editor'].startReply(testMessage);
    component['editor'].startEdit(item);
    fixture.detectChanges();
    const local = fixture.debugElement.queryAll(By.directive(Message)).at(-1)!;
    const composer = component['composer']()!;
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);
    composer['remove'](removed.upload);
    expect(
      fixture.nativeElement.querySelector('app-message-composer .attach-button, app-message-composer .upload-remove'),
    ).toBeNull();
    typeText('确认前已经改写的正文');
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);
    expect(removed.upload.dispose).not.toHaveBeenCalled();

    retained.progress(0.75);

    fixture.detectChanges();
    await fixture.whenStable();
    expect(component['editor'].editing()).toBeDefined();
    expect(component['editor'].editText()).toBe('确认前已经改写的正文');
    expect(composer.text()).toBe('确认前已经改写的正文');
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);

    const selected: HTMLElement = fixture.nativeElement.querySelector('app-message-composer .uploads');
    expect([...selected.querySelectorAll('img')].map((image) => image.src)).toEqual([
      retained.upload.url,
      removed.upload.url,
    ]);

    retained.finish(encodeId('100'));
    removed.finish(encodeId('101'));
    const create = await peer.expectAsync('messages.send', (params) => params['chatId'] === wireChat.id);
    expect(create.params!['message']).toBe('创建时的正文');
    expect(create.params!['attachmentIds']).toEqual(['100', '101']);
    fixture.detectChanges();
    expect(composer.text()).toBe('确认前已经改写的正文');
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);
    const attachment = (id: string, upload: AttachmentUpload) => ({
      id,
      url: upload.url,
      fileName: upload.file.name,
      kind: upload.file.type,
      size: upload.file.size,
    });
    const created = {
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: create.params!['clientGeneratedId'] as string,
      message: '创建时的正文',
      hasAttachments: true,
      attachments: [attachment('100', retained.upload), attachment('101', removed.upload)],
    };
    create.flush(structuredClone(created));
    await sending;
    await vi.waitFor(() => expect(item.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(item.confirmed()?.id).toBe(encodeId(created.id));
    expect(item.disposed).toBe(true);
    expect(outbox.items()).toEqual([]);
    expect(component['timeline'].rows()).toHaveLength(2);
    expect(fixture.debugElement.queryAll(By.directive(Message)).at(-1)!.nativeElement).toBe(local.nativeElement);
    expect(component['editor'].editing()).toBeDefined();
    expect(component['editor'].editText()).toBe('确认前已经改写的正文');
    expect(composer.text()).toBe('确认前已经改写的正文');
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);

    expect([...selected.querySelectorAll('img')].map((image) => image.src)).toEqual([
      retained.upload.url,
      removed.upload.url,
    ]);

    const edit = vi.spyOn(outbox, 'edit');
    const enqueue = vi.spyOn(outbox, 'enqueue');
    typeText('确认前已经改写的正文，确认后继续补充');
    const send: HTMLButtonElement = fixture.nativeElement.querySelector('.send-button');
    expect(send.disabled).toBe(false);
    send.click();
    expect(edit).toHaveBeenCalledExactlyOnceWith(
      item,
      '确认前已经改写的正文，确认后继续补充',
      expect.objectContaining({ messageType: MessageType.text, uploads: [retained.upload, removed.upload] }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(component['editor'].editing()).toBeUndefined();
    expect(component['editor'].draft()).toBe('下一条未发送草稿');
    expect(component['editor'].replyTo()).toBe(testMessage);
    const patchItem = outbox.items()[0];
    fixture.detectChanges();
    expect(composer.text()).toBe('下一条未发送草稿');
    expect(component['timeline'].rows()).toHaveLength(2);

    peer.expectNone('messages.send');

    const patch = await peer.expectAsync('messages.edit');
    expect(patch.params).toMatchObject({
      chatId: wireChat.id,
      messageId: created.id,
      message: '确认前已经改写的正文，确认后继续补充',
      attachmentIds: ['100', '101'],
    });
    patch.flush({
      ...created,
      message: '确认前已经改写的正文，确认后继续补充',
      isEdited: true,
      attachments: [attachment('100', retained.upload), attachment('101', removed.upload)],
    });
    await vi.waitFor(() => expect(patchItem.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(component['timeline'].rows()).toHaveLength(2);
    expect(fixture.debugElement.queryAll(By.directive(Message)).at(-1)!.nativeElement).toBe(local.nativeElement);
    expect((local.componentInstance as Message<MessageContent>).message().message).toBe(
      '确认前已经改写的正文，确认后继续补充',
    );
    expect(component['editor'].draft()).toBe('下一条未发送草稿');
    expect(component['editor'].replyTo()).toBe(testMessage);
    expect(outbox.items()).toEqual([]);
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');
  });

  it('hands off unfinished edit uploads immediately, overlays the original row and PATCHes only after upload', async () => {
    const newer = {
      ...testMessage,
      id: encodeId('9007199254741005'),
      clientGeneratedId: 'newer-edit-neighbor',
      message: '后面的消息',
    };
    incoming.next(newer);
    fixture.detectChanges();
    const originalRows = fixture.debugElement.queryAll(By.directive(Message));
    const original = originalRows[0];
    const message = original.componentInstance as Message<MessageContent>;
    const neighbor = originalRows[1].componentInstance as Message<MessageContent>;
    const media = pendingUpload();
    component['editor'].updateDraft('未发送的草稿');
    component['editor'].startReply(newer);
    component['editor'].startEdit(testMessage);
    fixture.detectChanges();
    const composer = component['composer']()!;
    composer['uploads'].set([media.upload]);
    typeText('带附件的编辑');
    const send: HTMLButtonElement = fixture.nativeElement.querySelector('.send-button');
    expect(send.disabled).toBe(false);
    send.click();
    const item = component['outbox'].items()[0];
    const operation = item.operation;
    expect(item.editId).toBe(testMessage.id);
    expect(item.uploads).toEqual([media.upload]);
    expect(component['editor'].editing()).toBeUndefined();
    expect(component['editor'].draft()).toBe('未发送的草稿');
    expect(component['editor'].replyTo()).toBe(newer);
    expect(component['editor'].savedReplyId()).toBeUndefined();
    expect(composer['uploads']()).toEqual([]);
    expect(media.upload.retry).toHaveBeenCalledOnce();
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');
    fixture.detectChanges();
    expect(composer.text()).toBe('未发送的草稿');
    expect(media.upload.dispose).not.toHaveBeenCalled();
    expect(component['outbox'].items()).toEqual([item]);
    expect(component['timeline'].rows().map((row) => row.message.id)).toEqual([testMessage.id, newer.id]);
    expect(fixture.debugElement.queryAll(By.directive(Message)).map((row) => row.nativeElement)).toEqual(
      originalRows.map((row) => row.nativeElement),
    );
    expect(message.message()).toMatchObject({
      id: testMessage.id,
      message: '带附件的编辑',
      createdAt: testMessage.createdAt,
    });
    expect(message.message().attachments).toEqual([
      expect.objectContaining({ url: media.upload.url, fileName: 'edit.png' }),
    ]);
    expect(original.nativeElement.textContent).toContain('带附件的编辑');
    expect(message.delivery()).toBe(MessageDelivery.Sending);
    expect(neighbor.interactive()).toBe(true);
    expect(neighbor.canReply()).toBe(true);
    const openMenu = vi.spyOn(component['menu']()!, 'open').mockImplementation(() => {});
    originalRows[1].query(By.css('.bubble')).triggerEventHandler('contextmenu', new MouseEvent('contextmenu'));
    expect(openMenu).toHaveBeenCalledOnce();
    expect(openMenu).toHaveBeenCalledWith(expect.objectContaining({ messageId: newer.id }));
    expect((fixture.nativeElement.querySelector('.attach-button') as HTMLButtonElement).disabled).toBe(false);
    expect((fixture.nativeElement.querySelector('.reply-close') as HTMLButtonElement).disabled).toBe(false);
    typeText('上传期间的新草稿');
    expect(component['editor'].draft()).toBe('上传期间的新草稿');
    expect((fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).disabled).toBe(false);

    media.finish(encodeId('100'));
    const request = await peer.expectAsync('messages.edit', {
      chatId: wireChat.id,
      messageId: wireMessage.id,
      message: '带附件的编辑',
      attachmentIds: ['100'],
    });
    request.flush({
      ...wireMessage,
      message: '带附件的编辑',
      isEdited: true,
      hasAttachments: true,
      attachments: [{ id: '100', url: media.upload.url, fileName: 'edit.png', kind: 'image/png', size: 5 }],
    });
    await operation;
    await vi.waitFor(() => expect(item.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(fixture.debugElement.queryAll(By.directive(Message)).map((row) => row.nativeElement)).toEqual(
      originalRows.map((row) => row.nativeElement),
    );
    expect(message.message().message).toBe('带附件的编辑');
    expect(message.interactive()).toBe(true);
    expect(component['outbox'].items()).toEqual([]);
    expect(media.upload.dispose).toHaveBeenCalledOnce();
    expect(component['editor'].draft()).toBe('上传期间的新草稿');
    expect(component['editor'].replyTo()).toBe(newer);
  });

  it('retries a failed edit from its original row without clearing the next draft or reply', async () => {
    const newer = { ...testMessage, id: encodeId('9007199254741005'), clientGeneratedId: 'edit-retry-neighbor' };
    incoming.next(newer);
    component['editor'].startEdit(testMessage);
    component['editor'].updateDraft('需要重试的编辑');
    const sending = component['editor'].sendMessage();
    const item = component['outbox'].items()[0];
    const request = peer.expect('messages.edit', {
      chatId: wireChat.id,
      messageId: wireMessage.id,
      message: '需要重试的编辑',
      attachmentIds: [],
    });
    fixture.detectChanges();
    const original = fixture.debugElement.queryAll(By.directive(Message))[0];
    typeText('新的未发送草稿');
    component['editor'].startReply(newer);
    request.error(RpcErrorCode.Unavailable, 'Unavailable');
    await sending;
    await fixture.whenStable();
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(component['editor'].editing()).toBeUndefined();
    expect(component['timeline'].rows().map((row) => row.message.id)).toEqual([testMessage.id, newer.id]);
    expect(fixture.debugElement.queryAll(By.directive(Message))[0].nativeElement).toBe(original.nativeElement);
    expect(original.nativeElement.textContent).toContain('需要重试的编辑');
    expect(component['editor'].draft()).toBe('新的未发送草稿');
    expect(component['editor'].replyTo()).toBe(newer);
    const retry: HTMLButtonElement = original.nativeElement.querySelector('.retry-button');
    expect(retry).not.toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.retry-button')).toHaveLength(1);
    retry.click();
    const operation = item.operation;
    const retried = peer.expect('messages.edit');
    expect(retried.params).toEqual(request.params);
    expect(component['outbox'].items()).toEqual([item]);
    expect(item.delivery()).toBe(MessageDelivery.Sending);
    fixture.detectChanges();
    expect(original.nativeElement.querySelector('.retry-button')).toBeNull();
    typeText('重试期间继续输入');
    expect(component['editor'].replyTo()).toBe(newer);
    retried.flush({ ...wireMessage, message: '需要重试的编辑', isEdited: true });
    await operation;
    await fixture.whenStable();
    expect(component['timeline'].rows()).toHaveLength(2);
    expect(fixture.debugElement.queryAll(By.directive(Message))[0].nativeElement).toBe(original.nativeElement);
    expect(original.nativeElement.textContent).toContain('需要重试的编辑');
    expect(original.nativeElement.querySelector('.retry-button')).toBeNull();
    expect((original.componentInstance as Message<MessageContent>).interactive()).toBe(true);
    expect(component['outbox'].items()).toEqual([]);
    expect(component['editor'].draft()).toBe('重试期间继续输入');
    expect(component['editor'].replyTo()).toBe(newer);
    expect(component['composer']()!.text()).toBe('重试期间继续输入');
    peer.expectNone('messages.send');
  });

  it.each(['navigation', 'destroy'])(
    'keeps an edit confirmation effective after %s and releases it before the page returns',
    async (mode) => {
      const outbox = TestBed.inject(MessageOutbox);
      const acceptChange = vi.spyOn(TestBed.inject(Connection), 'acceptChange');
      component['editor'].updateDraft('原会话未发送草稿');
      component['editor'].startEdit(testMessage);
      component['editor'].updateDraft('离开后完成的编辑');
      const sending = component['editor'].sendMessage();
      const item = outbox.items()[0];
      const request = peer.expect('messages.edit', (params) => {
        return params['chatId'] === wireChat.id && params['messageId'] === wireMessage.id;
      });
      const otherChatId = encodeId('9007199254740995');
      const otherMessage = {
        ...testMessage,
        id: encodeId('9007199254741010'),
        chatId: otherChatId,
        clientGeneratedId: 'other-chat-message',
        message: '另一个会话的消息',
      };
      TestBed.inject(ChatStore).remember([{ ...testChat, id: otherChatId }]);
      if (mode === 'destroy') {
        fixture.destroy();
        ({ fixture, component } = createPage());
      }
      fixture.componentRef.setInput('id', decodeId(otherChatId));
      fixture.detectChanges();
      peer.expect('groups.get', { chatId: decodeId(otherChatId) }).flush({ ...wireChat, id: decodeId(otherChatId) });
      peer.expect('messages.list', { chatId: decodeId(otherChatId), max: 50 }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [{ ...otherMessage, id: decodeId(otherMessage.id), chatId: decodeId(otherChatId) }],
      });
      await settleMetadata();
      await fixture.whenStable();
      expect(outbox.items()).toContain(item);
      expect(TestBed.inject(DraftStore).get(testChat.id)?.text).toBe('原会话未发送草稿');
      typeText('另一个会话的新草稿');
      component['editor'].startReply(otherMessage);
      component['editor'].startEdit(otherMessage);
      component['editor'].updateDraft('另一个会话正在编辑');
      request.flush({ ...wireMessage, message: '离开后完成的编辑', isEdited: true });
      await sending;
      await fixture.whenStable();
      expect(item.delivery()).toBe(MessageDelivery.Sent);
      expect(item.confirmed()).toMatchObject({ id: testMessage.id, message: '离开后完成的编辑', isEdited: true });
      expect(acceptChange).toHaveBeenCalledWith({
        type: ServerWsMessageType.messageUpdated,
        payload: expect.objectContaining({ id: testMessage.id, message: '离开后完成的编辑' }),
      });
      expect(component['conversation'].items()).toEqual([otherMessage]);
      expect(component['timeline'].rows()).toHaveLength(1);
      expect(component['editor'].draft()).toBe('另一个会话的新草稿');
      expect(component['editor'].replyTo()).toBe(otherMessage);
      expect(component['editor'].editing()).toBe(otherMessage);
      expect(component['composer']()!.text()).toBe('另一个会话正在编辑');

      expect(outbox.items()).toEqual([]);
      fixture.componentRef.setInput('id', wireChat.id);
      fixture.detectChanges();
      // A stale initial GET must not erase a confirmation retained in the conversation window.
      (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 })).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [structuredClone(wireMessage)],
      });
      await settleMetadata();
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(component['outbox']).toBe(outbox);
      expect(component['timeline'].rows()).toHaveLength(1);
      expect(component['timeline'].rows()[0].message).toMatchObject({
        id: testMessage.id,
        message: '离开后完成的编辑',
        isEdited: true,
      });
      expect(fixture.debugElement.queryAll(By.directive(Message))).toHaveLength(1);
      const returned: HTMLElement = fixture.nativeElement.querySelector('app-message');
      expect(returned.textContent).toContain('离开后完成的编辑');
      expect(component['editor'].draft()).toBe('原会话未发送草稿');
      expect(component['editor'].editing()).toBeUndefined();
      expect(outbox.items()).toEqual([]);
      events.next({
        type: ServerWsMessageType.messageUpdated,
        payload: { ...testMessage, message: '离开后完成的编辑', isEdited: true },
      });
      await fixture.whenStable();
      expect(component['conversation'].items()[0].message).toBe('离开后完成的编辑');
      expect(fixture.nativeElement.querySelector('app-message')).toBe(returned);
      expect(component['timeline'].rows()).toHaveLength(1);
      expect(outbox.items()).toEqual([]);
      peer.expectNone('messages.edit');
      peer.expectNone('messages.send');
    },
  );

  it.each([MessageType.file, MessageType.audio, MessageType.sticker])(
    'preserves unsent text while a %s submission clears its reply and retains a retryable row',
    async (messageType) => {
      component['editor'].updateDraft('稍后发送的文字');
      component['editor'].startReply(testMessage);
      const sticker =
        messageType === MessageType.sticker
          ? {
              id: encodeId('102'),
              createdAt: testMessage.createdAt,
              emoji: '🙂',
              name: '',
              isFavorited: false,
              media: {
                id: encodeId('103'),
                contentType: 'image/png',
                size: 1,
                url: 'data:image/png;base64,iVBORw0KGgo=',
              },
            }
          : undefined;
      const attachmentIds = sticker ? [] : [encodeId('101')];
      const sending = component['editor'].sendMessage({ messageType, attachmentIds, sticker });
      const item = component['outbox'].items()[0];
      const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(request.params!['messageType']).toBe(messageType);
      expect(request.params!['message']).toBeUndefined();
      expect(request.params!['attachmentIds']).toEqual(sticker ? [] : ['101']);
      expect(request.params!['stickerId']).toBe(sticker ? '102' : undefined);
      expect(request.params!['replyToId']).toBe(wireMessage.id);
      expect(component['editor'].draft()).toBe('稍后发送的文字');
      expect(component['editor'].replyTo()).toBeUndefined();
      expect(component['timeline'].rows().at(-1)?.outgoing).toBe(item);
      request.error(RpcErrorCode.Unavailable, 'Unavailable');
      await sending;
      fixture.detectChanges();
      expect(item.delivery()).toBe(MessageDelivery.Failed);
      expect(component['editor'].draft()).toBe('稍后发送的文字');
      expect(component['editor'].replyTo()).toBeUndefined();
      expect(fixture.nativeElement.querySelector('app-message:last-child .retry-button')).not.toBeNull();
      const retrying = component['outbox'].retry(item);
      const retry = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(retry.params).toEqual(request.params);
      retry.flush({
        ...wireMessage,
        id: '9007199254741010',
        messageType,
        message: null,
        clientGeneratedId: retry.params!['clientGeneratedId'] as string,
      });
      await retrying;
      expect(item.delivery()).toBe(MessageDelivery.Sent);
      expect(component['editor'].draft()).toBe('稍后发送的文字');
      expect(component['editor'].replyTo()).toBeUndefined();
    },
  );
});
