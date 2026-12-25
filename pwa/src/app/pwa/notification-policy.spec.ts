import { AttachmentState } from '../../generated/models';
import { GroupKind, MessageType } from '../../generated/models';
import { encodeId } from '../api/snowflake-id';
import { testMessage, testUser } from '../api/testing';
import { notificationText, shouldNotify } from './notification-policy';

const zhCNPlaceholders: Record<string, string> = {
  'pwa.notification.invite': '[邀请]',
  'pwa.notification.sticker': '[贴纸]',
  'pwa.notification.audio': '[语音]',
  'pwa.notification.file': '[文件]',
  'pwa.notification.image': '[图片]',
  'pwa.notification.video': '[视频]',
  'pwa.notification.message': '[消息]',
};

const message = { ...testMessage, sender: { uid: 2, name: '朋友', gender: 0 } };
const muted = { kind: GroupKind.group, mutedUntil: '9999-12-31T23:59:59Z' };
const mention = { ...message, mentions: [{ uid: testUser.uid, username: '我', gender: 0 }] };
const reply = { ...message, replyToMessage: { ...testMessage, mentions: [] } };
const topic = { ...message, replyRootId: encodeId('9007199254740999') };

describe('notification policy', () => {
  it('combines the label, optional emoji and original sticker name', () => {
    const sticker = {
      id: message.id,
      createdAt: message.createdAt,
      isFavorited: false,
      media: { id: message.id, url: '/local', contentType: 'image/png', size: 1 },
      name: '茶',
      emoji: '',
    };
    const base = { ...message, messageType: MessageType.sticker, message: undefined };
    const t = (key: string) => zhCNPlaceholders[key];
    expect(notificationText({ ...base, sticker }, t)).toBe('[贴纸] 茶');
    expect(notificationText({ ...base, sticker: { ...sticker, emoji: '🍵' } }, t)).toBe('[贴纸] 🍵 茶');
    expect(notificationText({ ...base, sticker: { ...sticker, name: '' } }, t)).toBe('[贴纸]');
    expect(notificationText(base, t)).toBe('[贴纸]');
  });

  it('inherits category defaults, honors explicit exceptions and restores them after temporary expiry', () => {
    expect(shouldNotify(message, 1, { kind: GroupKind.group }, undefined)).toBe(true);
    expect(shouldNotify(message, 1, { kind: GroupKind.dm }, undefined)).toBe(true);
    expect(shouldNotify(message, 1, { kind: GroupKind.group, muteOverride: false }, undefined)).toBe(true);
    expect(shouldNotify(message, 1, { kind: GroupKind.dm, muteOverride: true }, undefined)).toBe(false);
    const chat = { kind: GroupKind.group, muteOverride: false, mutedUntil: '2026-10-23T00:00:01Z' };
    expect(shouldNotify(message, 1, chat, undefined, Date.parse('2026-10-23T00:00:00Z'))).toBe(false);
    expect(shouldNotify(message, 1, chat, undefined, Date.parse(chat.mutedUntil))).toBe(true);
    expect(
      shouldNotify(message, 1, { kind: GroupKind.group }, undefined, Date.now(), {
        muteGroupChatsByDefault: false,
        muteDirectChatsByDefault: true,
      }),
    ).toBe(true);
  });

  it('treats constructed DM mentions and replies like ordinary messages', () => {
    for (const incoming of [message, mention, reply]) {
      expect(shouldNotify(incoming, 1, { kind: GroupKind.dm }, undefined)).toBe(true);
      expect(shouldNotify(incoming, 1, { ...muted, kind: GroupKind.dm }, undefined)).toBe(false);
      expect(shouldNotify(incoming, 1, { archived: true, kind: GroupKind.dm }, undefined)).toBe(false);
      const inThread = { ...incoming, replyRootId: topic.replyRootId };
      for (const state of [
        undefined,
        { subscribed: true, archived: false, muted: true },
        { subscribed: false, archived: false, muted: false },
        { subscribed: true, archived: true, muted: false },
      ]) {
        expect(shouldNotify(inThread, 1, { kind: GroupKind.dm }, state)).toBe(false);
      }
      expect(
        shouldNotify(inThread, 1, { kind: GroupKind.dm }, { subscribed: true, archived: false, muted: false }),
      ).toBe(true);
      expect(
        shouldNotify(
          inThread,
          1,
          { kind: GroupKind.dm, archived: true },
          { subscribed: true, archived: false, muted: false },
        ),
      ).toBe(false);
    }
  });
  it('excludes outgoing, deleted and system messages but accepts an expired mute', () => {
    expect(shouldNotify(testMessage, 1, undefined, undefined)).toBe(false);
    expect(shouldNotify({ ...message, isDeleted: true }, 1, undefined, undefined)).toBe(false);
    expect(shouldNotify({ ...message, messageType: MessageType.system }, 1, undefined, undefined)).toBe(false);
    expect(shouldNotify(message, 1, { mutedUntil: '2000-01-01', muteOverride: false }, undefined)).toBe(true);
  });
  it('treats forwarded mentions as display metadata and localizes history-card notifications', () => {
    const forwarded = {
      ...mention,
      forwardedFrom: {
        sender: testMessage.sender,
        originalChatId: testMessage.chatId,
        originalMessageId: testMessage.id,
      },
    };
    expect(shouldNotify(forwarded, 1, muted, undefined)).toBe(false);
    expect(
      shouldNotify({ ...forwarded, replyRootId: topic.replyRootId }, 1, muted, {
        subscribed: false,
        archived: false,
        muted: false,
      }),
    ).toBe(false);
    expect(shouldNotify(forwarded, 1, { kind: GroupKind.group, muteOverride: false }, undefined)).toBe(true);
    expect(
      notificationText({ ...message, messageType: MessageType.forwarded, message: 'Forwarded 2 messages' }, (key) =>
        key === 'messages.preview.forwarded' ? '[聊天记录]' : key,
      ),
    ).toBe('[聊天记录]');
  });
  it('keeps mentions and ordinary replies through a mute', () => {
    expect(shouldNotify(message, 1, muted, undefined)).toBe(false);
    expect(shouldNotify(mention, 1, muted, undefined)).toBe(true);
    expect(shouldNotify(reply, 1, muted, undefined)).toBe(true);
  });
  it('notifies muted group members for an original everyone mention and preserves code in its preview', () => {
    const literal = { ...message, message: '@[all] 示例 `@[all]`' };
    const all = { ...literal, metadata: { linkPreviews: [], mentionsEveryone: true } };
    expect(shouldNotify(all, 1, muted, undefined)).toBe(true);
    expect(shouldNotify(all, all.sender.uid, muted, undefined)).toBe(false);
    expect(shouldNotify(all, 1, { ...muted, archived: true }, undefined)).toBe(false);
    expect(shouldNotify(literal, 1, muted, undefined)).toBe(false);
    expect(notificationText(literal, () => '全体成员')).toBe(literal.message);
    expect(
      shouldNotify(
        {
          ...all,
          forwardedFrom: { sender: message.sender, originalChatId: message.chatId, originalMessageId: message.id },
        },
        1,
        muted,
        undefined,
      ),
    ).toBe(false);
    expect(notificationText(all, () => '全体成员')).toBe('@全体成员 示例 `@[all]`');
  });

  it('only ordinary replies bypass parent archive', () => {
    expect(shouldNotify(mention, 1, { archived: true }, undefined)).toBe(false);
    expect(shouldNotify(reply, 1, { kind: GroupKind.group, archived: true }, undefined)).toBe(true);
    expect(
      shouldNotify(
        { ...topic, replyToMessage: { ...testMessage, mentions: [] } },
        1,
        { archived: true },
        { subscribed: true, archived: false, muted: false },
      ),
    ).toBe(false);
  });
  it('lets subscribed topics bypass parent mute, while archived or unsubscribed topics need a mention or reply', () => {
    expect(shouldNotify(topic, 1, muted, { subscribed: true, archived: false, muted: false })).toBe(true);
    for (const state of [
      undefined,
      { subscribed: true, archived: false, muted: true },
      { subscribed: false, archived: false, muted: false },
      { subscribed: true, archived: true, muted: false },
    ]) {
      expect(shouldNotify(topic, 1, muted, state)).toBe(false);
      expect(shouldNotify({ ...topic, mentions: mention.mentions }, 1, muted, state)).toBe(true);
      expect(shouldNotify({ ...topic, replyToMessage: reply.replyToMessage }, 1, muted, state)).toBe(true);
      expect(
        shouldNotify(
          { ...topic, replyToMessage: { ...reply.replyToMessage, sender: message.sender } },
          1,
          muted,
          state,
        ),
      ).toBe(false);
      expect(
        shouldNotify({ ...topic, replyToMessage: reply.replyToMessage }, 1, { ...muted, archived: true }, state),
      ).toBe(false);
    }
  });
  const t = (key: string) => zhCNPlaceholders[key] ?? key;

  it('describes an invitation without exposing the protocol code and preserves ordinary captions', () => {
    expect(notificationText({ ...message, messageType: MessageType.invite, message: 'abcdefghij' }, t)).toBe('[邀请]');
    expect(notificationText({ ...message, messageType: MessageType.file, message: '文件说明' }, t)).toBe('文件说明');
  });
  it('uses the generic media label regardless of attachment availability', () => {
    const attachments = [
      {
        id: message.id,
        kind: 'image/jpeg',
        url: '/gone',
        fileName: 'gone.jpg',
        size: 1,
        state: AttachmentState.unavailable,
      },
    ];
    expect(notificationText({ ...message, message: '', attachments }, t)).toBe('[图片]');
    expect(notificationText({ ...message, message: '说明', attachments }, t)).toBe('说明');
  });
  it('expands mentions and describes media when the system notification has no text', () => {
    expect(notificationText({ ...mention, message: '你好 @[uid:1]' }, t)).toBe('你好 @我');
    expect(notificationText({ ...mention, message: '`@[uid:1]` 和 @[uid:1]' }, t)).toBe('`@[uid:1]` 和 @我');
    expect(notificationText({ ...message, message: '', messageType: MessageType.audio }, t)).toBe('[语音]');
    expect(notificationText({ ...message, message: '', messageType: MessageType.file }, t)).toBe('[文件]');
  });
});
