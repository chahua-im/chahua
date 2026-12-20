import { LinkPreviewInputStatus } from '../../generated/models';
import { stubIndexedDB } from '../storage/testing';
import { AccountStorage, AccountStore } from '../storage/account-storage';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { encodeId } from '../api/snowflake-id';
import { SessionStore } from '../session/session-store';
import { DraftStore } from './draft-store';

const chat = encodeId('9007199254741000');
const thread = encodeId('9007199254741001');

describe('DraftStore', () => {
  const user = signal({ uid: 1 });
  beforeEach(async () => {
    stubIndexedDB();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      get length() {
        return storage.size;
      },
      key: (index: number) => [...storage.keys()][index] ?? null,
    });
    user.set({ uid: 1 });
    TestBed.configureTestingModule({
      providers: [{ provide: SessionStore, useValue: { user } }],
    });
    await TestBed.inject(AccountStorage).activate(1);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('restores ordinary send text and link choices within the same account', async () => {
    const choices = [{ url: 'https://example.com/', status: LinkPreviewInputStatus.disabled }];
    const drafts = TestBed.inject(DraftStore);
    drafts.save(chat, thread, 'https://example.com/', undefined, choices);
    await TestBed.inject(AccountStorage).settled();
    await TestBed.inject(AccountStorage).activate(2);
    user.set({ uid: 2 });
    expect(drafts.get(chat, thread)).toBeUndefined();
    await TestBed.inject(AccountStorage).activate(1);
    user.set({ uid: 1 });
    expect(drafts.get(chat, thread)).toMatchObject({ text: 'https://example.com/', linkPreviews: choices });
    drafts.save(chat, thread, '', undefined);
    expect(drafts.get(chat, thread)).toBeUndefined();
  });

  it('persists separate chat and topic drafts, including the exact reply ID', async () => {
    const drafts = TestBed.inject(DraftStore);
    drafts.save(chat, undefined, '主会话');
    drafts.save(chat, thread, '话题', thread);
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [{ provide: SessionStore, useValue: { user } }],
    });
    await TestBed.inject(AccountStorage).activate(1);
    const restored = TestBed.inject(DraftStore);
    expect(restored.get(chat)?.text).toBe('主会话');
    expect(restored.get(chat, thread)).toMatchObject({ text: '话题', replyTo: '9007199254741001' });
  });

  it('persists only the names of distinct mentions still in the draft and skips identical saves', async () => {
    const drafts = TestBed.inject(DraftStore);
    const storage = TestBed.inject(AccountStorage);
    const text = '你好 @[uid:2] **@[uid:2]** `@[uid:3]` @[all]';
    const names = new Map([
      [2, { uid: 2, username: '小明', gender: 1, avatarUrl: '/avatar' }],
      [3, { uid: 3, username: '小花', gender: 0 }],
    ]);
    drafts.save(chat, thread, text, undefined, undefined, names);
    await storage.settled();
    await storage.activate(2);
    expect(drafts.get(chat, thread)).toBeUndefined();
    await storage.activate(1);
    const previous = drafts.get(chat, thread);
    expect(previous?.mentions).toEqual([{ uid: 2, username: '小明' }]);
    drafts.save(chat, thread, text, undefined, undefined, names);
    expect(drafts.get(chat, thread)).toBe(previous);
    names.set(2, { uid: 2, username: '新名字', gender: 1 });
    drafts.save(chat, thread, text, undefined, undefined, names);
    expect(drafts.get(chat, thread)?.mentions).toEqual([{ uid: 2, username: '新名字' }]);
    drafts.save(chat, thread, '你好 `@[uid:3]`', undefined, undefined, names);
    expect(drafts.get(chat, thread)).not.toHaveProperty('mentions');
  });

  it('isolates accounts and deletes cleared drafts from storage', async () => {
    const drafts = TestBed.inject(DraftStore);
    drafts.save(chat, undefined, '账号一');
    await TestBed.inject(AccountStorage).activate(2);
    user.set({ uid: 2 });
    expect(drafts.get(chat)).toBeUndefined();
    drafts.save(chat, undefined, '账号二');
    await TestBed.inject(AccountStorage).activate(1);
    user.set({ uid: 1 });
    expect(drafts.get(chat)?.text).toBe('账号一');
    drafts.clear(chat);
    await TestBed.inject(AccountStorage).settled();
    TestBed.inject(AccountStorage).deactivate();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(AccountStorage).entries(AccountStore.Drafts)).toEqual({});
  });

  it('does not write empty drafts or clear an already empty slot', async () => {
    const drafts = TestBed.inject(DraftStore);
    const write = vi.spyOn(TestBed.inject(AccountStorage), 'set');
    drafts.save(chat, undefined, '  ');
    drafts.clear(chat);
    expect(write).not.toHaveBeenCalled();
  });

  it('does not change draft order when saving unchanged content and removes blank text', async () => {
    const drafts = TestBed.inject(DraftStore);
    drafts.save(chat, undefined, '保留');
    const previous = drafts.get(chat);
    drafts.save(chat, undefined, '保留');
    expect(drafts.get(chat)).toBe(previous);
    drafts.save(chat, undefined, '  ');
    expect(drafts.get(chat)).toBeUndefined();
  });
});
