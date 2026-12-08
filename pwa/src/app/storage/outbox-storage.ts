import { DestroyRef, inject, Service } from '@angular/core';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { CHAHUA_BASE_URL } from '../../generated/endpoints/chahua.base-url';
import type { CreateMessageBody, MentionInfo } from '../../generated/models';
import type { SnowflakeID } from '../api/snowflake-id';

export const OUTBOX_LIFETIME = 24 * 60 * 60 * 1000;
export interface SavedSubmission {
  body: CreateMessageBody & { markRead?: false };
  revision: number;
}
export interface SavedOutgoing extends SavedSubmission {
  chatId: SnowflakeID;
  threadId?: SnowflakeID;
  expiresAt: number;
  mentions?: MentionInfo[];
  frozen?: SavedSubmission;
  hadAttachments?: boolean;
  serverId?: SnowflakeID;
  cancelled: boolean;
  failed: boolean;
  retryable: boolean;
}

type Key = [environment: string, uid: number, clientGeneratedId: string];
interface Database extends DBSchema {
  outgoing: { key: Key; value: SavedOutgoing & { key: Key }; indexes: { expiresAt: number } };
}

function latch() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** One tab owns each local message until handoff, cancellation, or page teardown. */
export class OutboxRecord {
  private writes: Promise<unknown>;
  private hasSaved = false;
  constructor(
    readonly expiresAt: number,
    private readonly key: Key,
    private readonly database: () => Promise<IDBPDatabase<Database>>,
    acquired: Promise<void>,
    private readonly unlock: () => void,
  ) {
    this.writes = acquired;
  }

  async read() {
    const value = await (await this.database()).get('outgoing', this.key);
    this.hasSaved = value != null;
    return value;
  }

  save(value: SavedOutgoing) {
    return this.write(async () => {
      // Check after earlier writes settle, while still holding the record lock.
      if (value.cancelled && !value.frozen && value.serverId == null && !this.hasSaved) return;
      await (await this.database()).put('outgoing', { ...value, key: this.key });
      this.hasSaved = true;
    }, value.cancelled);
  }

  pauseAfterSaveFailure() {
    return this.write(async () => {
      if (!this.hasSaved) return undefined;
      const transaction = (await this.database()).transaction('outgoing', 'readwrite');
      const pause = transaction.store.get(this.key).then(async (record) => {
        if (record) await transaction.store.put({ ...record, failed: true, retryable: false });
        return record?.revision;
      });
      const [revision] = await Promise.all([pause, transaction.done]);
      return revision;
    }, true);
  }

  private write<T>(update: () => Promise<T>, afterFailure: boolean) {
    const previous = afterFailure ? this.writes.catch(() => {}) : this.writes;
    const writing = previous.then(async () => {
      if (Date.now() >= this.expiresAt) throw new Error('Outbox record expired');
      return update();
    });
    this.writes = writing;
    // Already queued dependent writes share the failure. A new manual attempt can start afresh.
    void writing.catch(() => {
      if (this.writes === writing) this.writes = Promise.resolve();
    });
    return writing;
  }

  async close(remove: boolean) {
    try {
      await this.writes.catch(() => {});
      if (remove && this.hasSaved) await (await this.database()).delete('outgoing', this.key);
    } finally {
      this.unlock();
    }
  }
}

@Service()
export class OutboxStorage {
  private readonly environment = new URL(inject(CHAHUA_BASE_URL) || '/_api', location.origin).href.replace(/\/$/, '');
  private database?: Promise<IDBPDatabase<Database>>;

  private readonly locks = new Set<Promise<void>>();
  closed?: Promise<void>;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.closed = Promise.allSettled(this.locks).then(() =>
        this.database?.then(
          (db) => db.close(),
          () => {},
        ),
      );
    });
  }

  get available() {
    return typeof indexedDB !== 'undefined' && !!navigator.locks;
  }

  private open() {
    return (this.database ??= openDB<Database>('chahua-outbox', 1, {
      upgrade(db) {
        db.createObjectStore('outgoing', { keyPath: 'key' }).createIndex('expiresAt', 'expiresAt');
      },
      terminated: () => {
        this.database = undefined;
      },
    }).catch((error) => {
      this.database = undefined;
      throw error;
    }));
  }

  private claim(key: Key, expiresAt: number, ifAvailable = false) {
    const acquired = latch();
    const hold = latch();
    const lock = navigator.locks
      .request('chahua-outbox:' + JSON.stringify(key), { ifAvailable }, (lock) => {
        if (!lock) {
          acquired.reject(new Error('Outbox record is owned by another tab'));
          return;
        }
        acquired.resolve();
        return hold.promise;
      })
      .catch(acquired.reject);
    this.locks.add(lock);
    void lock.finally(() => this.locks.delete(lock));
    const database = () => acquired.promise.then(() => this.open());
    return new OutboxRecord(expiresAt, key, database, acquired.promise, hold.resolve);
  }

  create(uid: number, id: string, expiresAt: number) {
    return this.claim([this.environment, uid, id], expiresAt);
  }

  async restore(uid: number, signal: AbortSignal, accept: (record: OutboxRecord, value: SavedOutgoing) => void) {
    const db = await this.open();
    const cleanup = db.transaction('outgoing', 'readwrite');
    let cursor = await cleanup.store.index('expiresAt').openCursor(IDBKeyRange.upperBound(Date.now()));
    while (cursor) {
      await cursor.delete();
      cursor = await cursor.continue();
    }
    await cleanup.done;
    const scope = [this.environment, uid];
    const rows = await db.getAll('outgoing', IDBKeyRange.bound(scope, [...scope, []]));
    for (const entry of rows.sort((a, b) => a.expiresAt - b.expiresAt)) {
      if (signal.aborted) return;
      // Never queue a takeover behind a live tab. On activation, re-read under the lock:
      // edited, cancelled and already confirmed records must never be replayed from this scan.
      const record = this.claim(entry.key, entry.expiresAt, true);
      try {
        const value = await record.read();
        if (!signal.aborted && value && value.expiresAt > Date.now()) {
          accept(record, value);
          continue;
        }
      } catch {
        // Another tab can own the record or remove it between the scan and this read.
      }
      await record.close(false);
    }
  }
}
