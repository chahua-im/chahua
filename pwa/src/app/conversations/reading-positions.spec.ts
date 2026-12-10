import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { openDB } from 'idb';
import { vi } from 'vitest';
import { CHAHUA_BASE_URL } from '../../generated/endpoints/chahua.base-url';
import { encodeId } from '../api/snowflake-id';
import { SessionStore } from '../session/session-store';
import { stubIndexedDB } from '../storage/testing';
import { ReadingPositions } from './reading-positions';

it('stores one message per scope and isolates accounts, topics and backend environments', async () => {
  stubIndexedDB();
  const user = signal({ uid: 1 });
  const chat = { chatId: encodeId('100') };
  const topic = { ...chat, threadId: encodeId('101') };
  const first = encodeId('9007199254741003');
  const updated = encodeId('9007199254741004');
  const setup = (environment: string) => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: SessionStore, useValue: { user } },
        { provide: CHAHUA_BASE_URL, useValue: environment },
      ],
    });
    return TestBed.inject(ReadingPositions);
  };

  try {
    let positions = setup('/backend');
    await positions.set(chat, first);
    await positions.set(chat, updated);
    await positions.set(topic, first);
    const db = await openDB('chahua-reading-positions');
    expect(await db.count('positions')).toBe(2);
    expect(await db.get('positions', [new URL('/backend', location.origin).href, 1, '100'])).toMatchObject({
      value: '9007199254741004',
    });
    db.close();

    positions = setup('/backend');
    expect(await positions.get(chat)).toBe(updated);
    expect(await positions.get(topic)).toBe(first);
    user.set({ uid: 2 });
    expect(await positions.get(chat)).toBeUndefined();
    user.set({ uid: 1 });
    expect(await setup('/other-backend').get(chat)).toBeUndefined();
    positions = setup('/backend');
    await positions.set(chat, undefined);
    expect(await positions.get(chat)).toBeUndefined();
    expect(await positions.get(topic)).toBe(first);
  } finally {
    TestBed.resetTestingModule();
    await Promise.resolve();
    vi.unstubAllGlobals();
  }
});
