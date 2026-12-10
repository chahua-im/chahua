import { DestroyRef, inject, Service } from '@angular/core';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { CHAHUA_BASE_URL } from '../../generated/endpoints/chahua.base-url';
import { decodeId, type SnowflakeID } from '../api/snowflake-id';
import { SessionStore } from '../session/session-store';
import { parseMessageId } from './conversation-navigation';
import type { ConversationContext } from './conversation-window';

type PositionKey = [environment: string, uid: number, key: string];

interface Database extends DBSchema {
  positions: { key: PositionKey; value: { environment: string; uid: number; key: string; value: string } };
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

  get(scope: ConversationContext): Promise<SnowflakeID | undefined> | undefined {
    const key = this.key(scope);
    if (!key) return;
    return this.open()
      .then((db) => db.get('positions', key))
      .then((record) => (this.session.user()?.uid === key[1] ? parseMessageId(record?.value) : undefined))
      .catch(() => undefined);
  }

  async set(scope: ConversationContext, messageId: SnowflakeID | undefined) {
    const key = this.key(scope);
    if (!key) return;
    try {
      const db = await this.open();
      const [environment, uid, conversation] = key;
      if (messageId == null) await db.delete('positions', key);
      else await db.put('positions', { environment, uid, key: conversation, value: decodeId(messageId) });
    } catch {
      // The current page still has its in-memory reading position.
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
