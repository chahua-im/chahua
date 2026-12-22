import type { ElementRef } from '@angular/core';
import type { SnowflakeID } from '../api/snowflake-id';
import type { Preferences } from '../settings/preferences';
import { GroupKind, MessageType, type MessageResponse } from '../../generated/models';

const MAX_GROUP_SPAN_MS = 10 * 60 * 1000;

export function messageRows<T extends Pick<MessageResponse, 'createdAt' | 'messageType' | 'sender'>>(
  messages: readonly T[],
  groupBreakIndex = -1,
) {
  const dates = messages.map((message) => new Date(message.createdAt).toDateString());
  const continuesGroup = (left: number, right: number) => {
    const previous = messages[left];
    const next = messages[right];
    return (
      previous &&
      next &&
      previous.messageType !== MessageType.system &&
      next.messageType !== MessageType.system &&
      previous.sender.uid === next.sender.uid &&
      dates[left] === dates[right]
    );
  };
  let groupStart = 0;
  const rows = messages.map((message, index) => {
    const first =
      index === groupBreakIndex ||
      !continuesGroup(index - 1, index) ||
      Date.parse(message.createdAt) - Date.parse(messages[groupStart].createdAt) > MAX_GROUP_SPAN_MS;
    if (first) groupStart = index;
    return {
      message,
      first,
      last: false,
      dateBreak: index === 0 || dates[index - 1] !== dates[index],
    };
  });
  for (let index = 0; index < rows.length; index++) {
    rows[index].last = rows[index + 1]?.first ?? true;
  }
  return rows;
}

export function showMessageDetails(kind: GroupKind | undefined, preferences: Pick<Preferences, 'showDmDetails'>) {
  return kind !== GroupKind.dm || preferences.showDmDetails();
}

export function viewportBottomRow(elements: readonly ElementRef<HTMLElement>[], bottom: number) {
  let low = 0;
  let high = elements.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (elements[middle].nativeElement.getBoundingClientRect().bottom < bottom) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function stickyAvatarOffset(element: HTMLElement | undefined, bottom: number, first: boolean) {
  const bubble = element?.querySelector('.bubble, .sticker-content')?.getBoundingClientRect();
  if (!bubble || bubble.top >= bottom) return;
  const avatar = element?.querySelector('.avatar')?.getBoundingClientRect();
  if (avatar && avatar.bottom <= bottom) return;
  return first ? Math.max(0, bubble.top + 34 - bottom) : 0;
}

export interface BlockedGroup {
  messages: MessageResponse[];
  expanded: boolean;
}

export function groupBlockedRows<
  T extends { confirmed?: MessageResponse; dateBreak: boolean; first: boolean; last: boolean },
>(
  rows: T[],
  hides: ((message: MessageResponse) => boolean) | undefined,
  expanded: ReadonlySet<SnowflakeID>,
  unreadIndex: number,
  threadId?: SnowflakeID,
): (T & { blockedGroup?: BlockedGroup })[] {
  if (!hides) return rows;
  const result: (T & { blockedGroup?: BlockedGroup })[] = [];
  let group: BlockedGroup | undefined;
  for (const [index, row] of rows.entries()) {
    const message = row.confirmed;
    if (!message || !hides(message)) {
      group = undefined;
      result.push(row);
      continue;
    }

    const open = expanded.has(message.id);
    const root = !!message.threadInfo || message.id === threadId;
    if (!group || root || row.dateBreak || index === unreadIndex || group.expanded !== open) {
      // Also break the ordinary avatar group on either side of a fold control.
      const previous = result.at(-1);
      if (previous && !previous.last) result[result.length - 1] = { ...previous, last: true };
      const blockedGroup = { messages: [message], expanded: open };
      result.push({ ...row, first: true, blockedGroup });
      group = root ? undefined : blockedGroup;
    } else {
      group.messages.push(message);
      if (open) result.push(row);
    }
  }
  return result;
}
