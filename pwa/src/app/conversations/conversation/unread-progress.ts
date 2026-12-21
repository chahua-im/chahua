import type { MessageResponse } from '../../../generated/models';
import type { SnowflakeID } from '../../api/snowflake-id';
import { MAX_UNREAD } from '../../chats/unread-events';

export type ReadTarget = Pick<MessageResponse, 'id' | 'messageType' | 'systemKind'>;

// Loading a row doesn't make it a valid fallback for a recalled read target.
// Keep only observed ends, in order, without retaining the message bodies.
export class ReadTargets {
  private targets: ReadTarget[] = [];

  observe({ id, messageType, systemKind }: ReadTarget) {
    const latest = this.targets.at(-1);
    if (latest && id <= latest.id) return;
    this.targets.push({ id, messageType, systemKind });
    if (this.targets.length > MAX_UNREAD) this.targets.shift();
  }

  recall(ids: ReadonlySet<SnowflakeID>) {
    this.targets = this.targets.filter(({ id }) => !ids.has(id));
    return this.targets.at(-1);
  }

  clear() {
    this.targets = [];
  }
}

export interface UnreadBase {
  count: number;
  boundary?: SnowflakeID;
}

export function countThrough(ids: readonly SnowflakeID[], id?: SnowflakeID) {
  if (id == null) return 0;
  let low = 0;
  let high = ids.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ids[mid] <= id) low = mid + 1;
    else high = mid;
  }
  return low;
}

interface ReadWindow {
  ids: readonly SnowflakeID[];
  olderCursor?: SnowflakeID;
  atLatest: boolean;
}

export interface ReadCoverage {
  /** Ordered countable IDs, including any retained prefix from an earlier window. */
  ids: readonly SnowflakeID[];
  window: readonly SnowflakeID[];
  /** Every countable ID after the local read position is known. */
  complete: boolean;
}

// A navigation can replace the window before the read is sent or acknowledged.
// Reuse the index while scrolling. Only a window change can require a prefix copy.
export function readCoverage(
  through: SnowflakeID,
  { ids: window, olderCursor, atLatest }: ReadWindow,
  base: UnreadBase,
  previous?: ReadCoverage,
): ReadCoverage | undefined {
  // A fallback to a different, earlier window can leave a gap before the known tail.
  if (previous?.complete && through < previous.window[0]) previous = undefined;
  if (window[countThrough(window, through) - 1] !== through) {
    if (!previous) return;
    // Once detached, don't retain a long scroll session via the old window reference.
    const end = countThrough(previous.ids, through);
    const overflow = previous.ids.length - end > MAX_UNREAD;
    if (!overflow && end <= MAX_UNREAD) return previous;
    const ids = previous.ids.slice(Math.max(0, end - MAX_UNREAD), overflow ? end : undefined);
    return { ids, window: ids, complete: previous.complete && !overflow };
  }
  if (atLatest) return { ids: window, window, complete: true };
  if (previous?.complete && previous.ids[countThrough(previous.ids, through) - 1] === through) return previous;
  if (previous?.window === window) return previous;

  // Only retain rows outside the new page. A missing ID inside it may have been recalled.
  if (previous && olderCursor != null && previous.ids[0] < olderCursor) {
    const ids = previous.ids;
    let end = countThrough(ids, olderCursor);
    if (ids[end - 1] === olderCursor) end--;
    // Never accumulate entire history windows across jumps.
    const start = Math.max(countThrough(ids, base.boundary), end - MAX_UNREAD);
    if (start < end) return { ids: ids.slice(start, end).concat(window), window, complete: false };
  }
  return { ids: window, window, complete: false };
}

// A jump can detach the confirmed tail from the rendered window. Keep it current
// by ID even when the shared count is capped or the publication is repeated.
export function includeArrival(coverage: ReadCoverage, through: SnowflakeID, id: SnowflakeID): ReadCoverage {
  if (!coverage.complete || id <= through) return coverage;
  const { ids } = coverage;
  const index = countThrough(ids, id);
  if (ids[index - 1] === id) return coverage;
  if (ids.length - countThrough(ids, through) >= MAX_UNREAD) {
    // The overflow cannot be reconstructed from a capped count after a recall.
    return { ...coverage, complete: false };
  }
  return { ...coverage, ids: [...ids.slice(0, index), id, ...ids.slice(index)] };
}

export function excludeRecalled(coverage: ReadCoverage, recalled: ReadonlySet<SnowflakeID>): ReadCoverage {
  const ids = coverage.ids.filter((id) => !recalled.has(id));
  return ids.length === coverage.ids.length ? coverage : { ...coverage, ids };
}

export function remainingUnread(base: UnreadBase, through: SnowflakeID, coverage: ReadCoverage): UnreadBase {
  const { count, boundary } = base;
  if (boundary == null || through <= boundary) return base;
  const { ids, complete } = coverage;
  const index = countThrough(ids, through);
  let remaining = count;
  if (complete) {
    remaining = Math.min(MAX_UNREAD, ids.length - index);
  } else if (count < MAX_UNREAD) {
    remaining = Math.max(0, count - (index - countThrough(ids, boundary)));
  }
  return { count: remaining, boundary: remaining ? through : undefined };
}
