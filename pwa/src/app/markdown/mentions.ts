import type { MentionInfo, MessageResponse } from '../../generated/models';
import { findCodeRegions } from './code-regions';
import { buildPlaceholder } from './placeholder';

export const ALL_MENTION = '@[all]';
export type MentionName = Pick<MentionInfo, 'uid' | 'username'>;

export function allMentionOffsets(text: string): Set<number> {
  const offsets = new Set<number>();
  if (!text.includes(ALL_MENTION)) return offsets;
  for (const { uid, start } of mentionTokens(text, true)) if (uid === 'all') offsets.add(start);
  return offsets;
}

export function mentionsUser(
  message: Pick<MessageResponse, 'message' | 'mentions' | 'metadata' | 'forwardedFrom' | 'sender'>,
  uid?: number,
): boolean {
  if (uid == null || message.forwardedFrom) return false;
  return (
    !!message.mentions?.some((mention) => mention.uid === uid) ||
    (message.sender.uid !== uid && message.metadata?.mentionsEveryone === true)
  );
}

interface MentionWidget {
  uid: number | 'all';
}

/** Only mentions outside code participate in display, editing and draft snapshots. */
export function* mentionTokens(text: string, mentionsEveryone = false) {
  if (!text.includes('@[')) return;
  const regions = text.includes('`') ? findCodeRegions(text) : [];
  for (const match of text.matchAll(/@\[(?:uid:(\d+)|all)\]/g)) {
    if (!match[1] && !mentionsEveryone) continue;
    if (regions.some(({ start, end }) => start <= match.index && match.index < end)) continue;
    const uid: number | 'all' = match[1] ? Number(match[1]) : 'all';
    yield { uid, start: match.index, end: match.index + match[0].length };
  }
}

/**
 * Swaps every mention outside code regions for a markdown-safe placeholder.
 * The returned body is what gets parsed; widgets map placeholder slots back
 * to the original mentions while rendering.
 */
export function extractMentionWidgets(
  message: string,
  mentionsEveryone = false,
): { body: string; widgets: MentionWidget[] } {
  const widgets: MentionWidget[] = [];
  const parts: string[] = [];
  let cursor = 0;
  for (const { uid, start, end } of mentionTokens(message, mentionsEveryone)) {
    parts.push(message.slice(cursor, start));
    widgets.push({ uid });
    parts.push(buildPlaceholder(widgets.length - 1));
    cursor = end;
  }
  if (cursor < message.length) parts.push(message.slice(cursor));
  return { body: parts.join(''), widgets };
}
