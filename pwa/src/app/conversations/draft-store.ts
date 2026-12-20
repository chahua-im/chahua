import { computed, inject, Service } from '@angular/core';
import type { LinkPreviewInput } from '../../generated/models';
import { decodeId, type SnowflakeID } from '../api/snowflake-id';
import { mentionTokens, type MentionName } from '../markdown/mentions';
import { AccountStorage, AccountStore } from '../storage/account-storage';
import type { Draft } from '../storage/account-database';

function draftMentions(text: string, known?: ReadonlyMap<number, MentionName>) {
  if (!known?.size) return;
  const names = new Map<number, MentionName>();
  for (const { uid } of mentionTokens(text)) {
    if (uid === 'all') continue;
    const username = known.get(uid)?.username;
    if (username) names.set(uid, { uid, username });
  }
  return names.size ? [...names.values()] : undefined;
}

@Service()
export class DraftStore {
  private readonly storage = inject(AccountStorage);
  private readonly items = computed(() => this.storage.entries(AccountStore.Drafts));

  get(chatId: SnowflakeID, threadId?: SnowflakeID) {
    return this.items()[this.key(chatId, threadId)];
  }

  save(
    chatId: SnowflakeID,
    threadId: SnowflakeID | undefined,
    text: string,
    replyTo?: SnowflakeID,
    linkPreviews?: readonly LinkPreviewInput[],
    mentionInfos?: ReadonlyMap<number, MentionName>,
  ) {
    const previous = this.get(chatId, threadId);
    const replyId = replyTo ? decodeId(replyTo) : undefined;
    if (!text.trim() && !replyId) {
      this.clear(chatId, threadId);
      return;
    }
    const mentions = draftMentions(text, mentionInfos);
    if (
      previous?.text === text &&
      previous?.replyTo === replyId &&
      JSON.stringify(previous?.mentions) === JSON.stringify(mentions) &&
      JSON.stringify(previous?.linkPreviews) === JSON.stringify(linkPreviews?.length ? linkPreviews : undefined)
    )
      return;
    this.update(chatId, threadId, {
      text,
      ...(mentions && { mentions }),
      replyTo: replyId,
      savedAt: Date.now(),
      ...(linkPreviews?.length ? { linkPreviews } : {}),
    });
  }

  clear(chatId: SnowflakeID, threadId?: SnowflakeID) {
    if (this.get(chatId, threadId)) this.update(chatId, threadId, undefined);
  }

  private key(chatId: SnowflakeID, threadId?: SnowflakeID) {
    return `${decodeId(chatId)}${threadId ? `/${decodeId(threadId)}` : ''}`;
  }

  private update(chatId: SnowflakeID, threadId: SnowflakeID | undefined, draft: Draft | undefined) {
    this.storage.set(AccountStore.Drafts, this.key(chatId, threadId), draft);
  }
}
