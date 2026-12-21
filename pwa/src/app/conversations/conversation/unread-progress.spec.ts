import { encodeId } from '../../api/snowflake-id';
import { MAX_UNREAD } from '../../chats/unread-events';
import { excludeRecalled, includeArrival, readCoverage, remainingUnread } from './unread-progress';

describe('local unread progress', () => {
  const id = (value: number) => encodeId(String(value));
  const page = (values: number[], atLatest = false, first = values[0]) => ({
    ids: values.map(id),
    olderCursor: id(first),
    atLatest,
  });
  const base = { count: 10, boundary: id(100) };

  it('counts overlapping windows once, then rebases on a partial acknowledgement', () => {
    const first = readCoverage(id(103), page([101, 102, 103, 104]), base)!;
    const next = page([103, 104, 105, 106]);
    const overlap = readCoverage(id(103), next, base, first)!;
    expect(remainingUnread(base, id(103), overlap).count).toBe(7);
    const advanced = readCoverage(id(105), next, base, overlap)!;
    expect(advanced.ids).toBe(overlap.ids);
    expect(remainingUnread(base, id(105), advanced).count).toBe(5);
    expect(remainingUnread({ count: 8, boundary: id(102) }, id(105), advanced).count).toBe(5);
    const acknowledged = { count: 6, boundary: id(105) };
    expect(remainingUnread(acknowledged, id(105), advanced)).toBe(acknowledged);
  });

  it('drops a recalled first row without losing progress on the remaining rows', () => {
    const first = readCoverage(id(103), page([101, 102, 103]), base)!;
    const updated = { ...base, count: 9 };
    const recalled = readCoverage(id(103), page([102, 103], false, 101), updated, first)!;
    expect(remainingUnread(updated, id(103), recalled).count).toBe(7);
  });

  it('does not infer a complete tail from a different window or count unloaded gaps', () => {
    const first = readCoverage(id(102), page([101, 102]), base)!;
    const jumped = readCoverage(id(102), page([108, 109, 110], true), base, first)!;
    expect(remainingUnread(base, id(102), jumped).count).toBe(8);
    const advanced = readCoverage(id(108), page([107, 108, 109]), base, jumped)!;
    expect(remainingUnread(base, id(108), advanced).count).toBe(6);
    const capped = { ...base, count: MAX_UNREAD };
    expect(remainingUnread(capped, id(108), advanced).count).toBe(MAX_UNREAD);
  });

  it('orders late arrivals and ignores publications before the local boundary', () => {
    const tail = readCoverage(id(102), page([101, 102, 105], true), base)!;
    const arrived = includeArrival(tail, id(102), id(103));
    expect(arrived.ids).toEqual([101, 102, 103, 105].map(id));
    expect(includeArrival(arrived, id(102), id(100))).toBe(arrived);
    expect(remainingUnread({ ...base, count: 8 }, id(102), arrived).count).toBe(2);
    expect(readCoverage(id(90), page([60, 61]), base, arrived)).toBeUndefined();
  });

  it('bounds the retained prefix after leaving a long window without losing the exact tail', () => {
    const long = page(
      Array.from({ length: MAX_UNREAD + 50 }, (_, i) => i + 101),
      true,
    );
    const live = readCoverage(id(1148), long, base)!;
    const detached = readCoverage(id(1148), page([80, 81]), base, live)!;
    expect(detached.window).toBe(detached.ids);
    expect(detached.ids).toHaveLength(MAX_UNREAD + 2);
    expect(remainingUnread(base, id(1148), detached).count).toBe(2);
  });

  it('falls back to the shared count when a detached tail overflows', () => {
    const capped = { ...base, count: MAX_UNREAD };
    const ids = Array.from({ length: MAX_UNREAD + 1 }, (_, i) => 101 + i);
    const tail = readCoverage(id(101), page(ids, true), capped)!;
    const overflow = includeArrival(tail, id(101), id(1102));
    expect(overflow.ids).toBe(tail.ids);
    expect(remainingUnread(capped, id(101), excludeRecalled(overflow, new Set([id(105)]))).count).toBe(MAX_UNREAD);
  });

  it.each([25, MAX_UNREAD])('keeps a confirmed tail on a backward jump with %i unread', (count) => {
    const shared = { ...base, count };
    const live = readCoverage(id(123), page([122, 123, 124, 125], true), shared)!;
    const older = readCoverage(id(123), page([101, 102]), shared, live)!;
    expect(remainingUnread(shared, id(123), older)).toEqual({ count: 2, boundary: id(123) });
    const arrived = includeArrival(older, id(123), id(126));
    expect(includeArrival(arrived, id(123), id(126))).toBe(arrived);
    expect(remainingUnread(shared, id(123), arrived).count).toBe(3);
    const readRecalled = excludeRecalled(older, new Set([id(122)]));
    expect(remainingUnread(shared, id(123), readRecalled)).toEqual({ count: 2, boundary: id(123) });
    expect(remainingUnread({ ...shared, count: count - 1 }, id(123), readRecalled).count).toBe(2);
    const recalled = excludeRecalled(arrived, new Set([id(122), id(125)]));
    expect(remainingUnread(shared, id(123), recalled).count).toBe(2);
    const refreshed = readCoverage(id(123), page([123, 125], true), shared, older)!;
    expect(remainingUnread(shared, id(123), refreshed).count).toBe(1);
  });
});
