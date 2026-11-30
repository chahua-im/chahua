import type { ElementRef } from '@angular/core';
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
