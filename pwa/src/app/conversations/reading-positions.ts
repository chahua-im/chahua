import { DestroyRef, inject, Service } from '@angular/core';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { CHAHUA_BASE_URL } from '../../generated/endpoints/chahua.base-url';
import { decodeId, type SnowflakeID } from '../api/snowflake-id';
import { SessionStore } from '../session/session-store';
import { parseMessageId } from './conversation-navigation';
import type { ConversationContext } from './conversation-window';

export type ReadingPosition = { messageId: SnowflakeID; offset?: number } | { after: SnowflakeID };

type PositionKey = [environment: string, uid: number, key: string];

interface Database extends DBSchema {
  positions: {
    key: PositionKey;
    value: { environment: string; uid: number; key: string; value: string; after?: boolean; offset?: number };
  };
}

@Service()
export class ReadingPositions {
  private readonly session = inject(SessionStore);
  private readonly environment = new URL(inject(CHAHUA_BASE_URL) || '/_api', location.origin).href.replace(/\/$/, '');
  private database?: Promise<IDBPDatabase<Database>>;

  constructor() {
    inject(DestroyRef).onDestroy(
      () =>
        void this.database?.then(
          (db) => db.close(),
          () => {},
        ),
    );
  }

  get(scope: ConversationContext): Promise<ReadingPosition | undefined> | undefined {
    const key = this.key(scope);
    if (!key) return;
    return this.open()
      .then((db) => db.get('positions', key))
      .then((record) => {
        if (!record || this.session.user()?.uid !== key[1]) return;
        const id = parseMessageId(record.value);
        if (id == null) return;
        return record.after ? { after: id } : { messageId: id, offset: record.offset };
      })
      .catch(() => undefined);
  }

  async set(scope: ConversationContext, position: ReadingPosition | undefined) {
    const key = this.key(scope);
    if (!key) return;
    try {
      const db = await this.open();
      const [environment, uid, conversation] = key;
      if (position == null) await db.delete('positions', key);
      else {
        const after = 'after' in position;
        await db.put('positions', {
          environment,
          uid,
          key: conversation,
          value: decodeId(after ? position.after : position.messageId),
          offset: after ? undefined : position.offset,
          after,
        });
      }
    } catch {
      // The current page still has its in-memory reading position.
    }
  }

  /** Apply the same cursor rule to active pages, cached windows and restored records. */
  acknowledge(scope: ConversationContext, after: SnowflakeID, through?: SnowflakeID) {
    if (through == null || through < after) return after;
    void this.clearAfter(scope, after);
    return undefined;
  }

  /** A delayed acknowledgement must not erase a newer bookmark, including one from another tab. */
  async clearAfter(scope: ConversationContext, after: SnowflakeID) {
    const key = this.key(scope);
    if (!key) return;
    try {
      const db = await this.open();
      const tx = db.transaction('positions', 'readwrite');
      const record = await tx.store.get(key);
      if (record?.after && record.value === decodeId(after)) await tx.store.delete(key);
      await tx.done;
    } catch {
      // Keeping the continuation is safe if storage is unavailable.
    }
  }

  private key({ chatId, threadId }: ConversationContext): PositionKey | undefined {
    const uid = this.session.user()?.uid;
    if (uid == null || typeof indexedDB === 'undefined') return;
    return [this.environment, uid, threadId == null ? decodeId(chatId) : `${decodeId(chatId)}/${decodeId(threadId)}`];
  }

  private open() {
    return (this.database ??= openDB<Database>('chahua-reading-positions', 1, {
      upgrade(db) {
        db.createObjectStore('positions', { keyPath: ['environment', 'uid', 'key'] });
      },
      terminated: () => {
        this.database = undefined;
      },
    }).catch((error: unknown) => {
      this.database = undefined;
      throw error;
    }));
  }
}
