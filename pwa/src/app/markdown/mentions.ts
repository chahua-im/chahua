import type { MessageResponse } from '../../generated/models';
import { findCodeRegions } from './code-regions';
import { buildPlaceholder } from './placeholder';

export const ALL_MENTION = '@[all]';

export function allMentionOffsets(text: string): Set<number> {
  const offsets = new Set<number>();
  if (!text.includes(ALL_MENTION)) return offsets;
  const regions = text.includes('`') ? findCodeRegions(text) : [];
  for (const match of text.matchAll(/@\[all\]/g)) {
    if (!regions.some(({ start, end }) => start <= match.index && match.index < end)) offsets.add(match.index);
  }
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

/**
 * Swaps every mention outside code regions for a markdown-safe placeholder.
 * The returned body is what gets parsed; widgets map placeholder slots back
 * to the original mentions while rendering.
 */
export function extractMentionWidgets(
  message: string,
  mentionsEveryone = false,
): { body: string; widgets: MentionWidget[] } {
  const regions = findCodeRegions(message);
  const widgets: MentionWidget[] = [];
  const parts: string[] = [];
  let cursor = 0;
  for (const match of message.matchAll(/@\[(?:uid:(\d+)|all)\]/g)) {
    if (!match[1] && !mentionsEveryone) continue;
    // Leave mentions inside code verbatim — carving them would lose the text.
    if (regions.some((region) => match.index! >= region.start && match.index! < region.end)) continue;
    parts.push(message.slice(cursor, match.index));
    widgets.push({ uid: match[1] ? Number(match[1]) : 'all' });
    parts.push(buildPlaceholder(widgets.length - 1));
    cursor = match.index! + match[0].length;
  }
  if (cursor < message.length) parts.push(message.slice(cursor));
  return { body: parts.join(''), widgets };
}
