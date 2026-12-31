import { isUnreadMessage } from './conversation-window';
import { MessageType, SystemMessageKind } from '../../generated/models';
import { encodeId } from '../api/snowflake-id';
import { testMessage } from '../api/testing';
import { groupBlockedRows, messageRows } from './message-rows';

describe('messageRows', () => {
  it('handles empty and single-message ranges', () => {
    expect(messageRows([])).toEqual([]);
    expect(messageRows([testMessage])).toEqual([{ message: testMessage, first: true, last: true, dateBreak: true }]);
  });

  it('splits messages by sender, local day and maximum group span', () => {
    const messages = [
      { ...testMessage, id: encodeId('100'), createdAt: new Date(2026, 8, 5, 1).toISOString() },
      { ...testMessage, id: encodeId('101'), createdAt: new Date(2026, 8, 5, 23).toISOString() },
      { ...testMessage, id: encodeId('102'), createdAt: new Date(2026, 8, 6, 0).toISOString() },
      {
        ...testMessage,
        id: encodeId('103'),
        createdAt: new Date(2026, 8, 6, 1).toISOString(),
        sender: { uid: 2, name: '小花', gender: 0 },
      },
    ];
    expect(messageRows(messages).map(({ first, last, dateBreak }) => ({ first, last, dateBreak }))).toEqual([
      { first: true, last: true, dateBreak: true },
      { first: true, last: true, dateBreak: false },
      { first: true, last: true, dateBreak: true },
      { first: true, last: true, dateBreak: false },
    ]);
  });

  it('limits the entire group to ten minutes even when messages keep arriving', () => {
    const start = Date.parse(testMessage.createdAt);
    const messages = [0, 5, 10, 11, 20, 21, 22].map((minutes) => ({
      ...testMessage,
      createdAt: new Date(start + minutes * 60_000).toISOString(),
    }));
    expect(messageRows(messages).map(({ first, last }) => [first, last])).toEqual([
      [true, false],
      [false, false],
      [false, true],
      [true, false],
      [false, false],
      [false, true],
      [true, true],
    ]);
  });

  it('groups adjacent thread notices across authors but splits at dividers, dates and other events', () => {
    const started = {
      ...testMessage,
      messageType: MessageType.system,
      systemKind: SystemMessageKind.thread_started,
      createdAt: new Date(2026, 8, 5, 8).toISOString(),
    };
    const resumed = {
      ...started,
      sender: { ...started.sender, uid: 77 },
      systemKind: SystemMessageKind.thread_revived,
      createdAt: new Date(2026, 8, 5, 11).toISOString(),
    };
    const pinned = { ...resumed, systemKind: SystemMessageKind.message_pinned };
    const tomorrow = { ...resumed, createdAt: new Date(2026, 8, 6, 8).toISOString() };
    expect(messageRows([started, resumed, pinned, resumed, tomorrow]).map((row) => [row.first, row.last])).toEqual([
      [true, false],
      [false, true],
      [true, true],
      [true, true],
      [true, true],
    ]);
    expect(messageRows([started, resumed], 1).every((row) => row.first && row.last)).toBe(true);
    expect(isUnreadMessage(started, encodeId('1'))).toBe(false);
    expect(isUnreadMessage(resumed, encodeId('1'))).toBe(false);
    expect(isUnreadMessage(pinned, encodeId('1'))).toBe(false);
  });

  it('keeps system messages separate and recomputes edges as the range grows', () => {
    const older = { ...testMessage, id: encodeId('99') };
    const newer = { ...testMessage, id: encodeId('101') };
    expect(messageRows([older, testMessage, newer]).map(({ first, last }) => ({ first, last }))).toEqual([
      { first: true, last: false },
      { first: false, last: false },
      { first: false, last: true },
    ]);
    const rows = messageRows([older, { ...testMessage, messageType: MessageType.system }, newer]);
    expect(rows.every((row) => row.first && row.last)).toBe(true);
    expect(rows.map((row) => row.dateBreak)).toEqual([true, false, false]);
    expect(rows.map((row) => row.message.id)).toEqual([encodeId('99'), testMessage.id, encodeId('101')]);
  });
});

describe('groupBlockedRows', () => {
  it('breaks at local dates, unread dividers, normal messages and both types of thread root', () => {
    const messages = Array.from({ length: 12 }, (_, index) => ({
      ...testMessage,
      id: encodeId(String(index + 100)),
      createdAt: new Date(2026, 8, index < 2 ? 5 : 6, 12, index).toISOString(),
      threadInfo: index === 6 ? { replyCount: 0 } : undefined,
    }));
    const rows = messageRows(messages, 4).map((row) => ({ ...row, confirmed: row.message }));
    const grouped = groupBlockedRows(rows, (message) => message !== messages[8], new Set(), 4, messages[10].id);
    expect(grouped.map((row) => row.blockedGroup?.messages.length ?? 0)).toEqual([2, 2, 2, 1, 1, 0, 1, 1, 1]);
    expect(grouped[1].dateBreak).toBe(true);
    expect(grouped[2].message.id).toBe(messages[4].id);
  });
});
