import { stubIndexedDB } from '../storage/testing';
import { ACCOUNT_DATABASE, type AccountDatabaseSchema } from '../storage/account-database';
import { AccountStorage } from '../storage/account-storage';
import { TestBed } from '@angular/core/testing';
import { openDB } from 'idb';
import { vi } from 'vitest';
import { ChatFontSize } from './chat-font-size';
import { ChatOpenPosition } from './chat-open-position';
import { ColorMode } from './color-mode';
import { SessionStore } from '../session/session-store';
import { testUser } from '../api/testing';
import { Preferences, SidebarMode } from './preferences';

describe('Preferences', () => {
  beforeEach(async () => {
    stubIndexedDB();
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
    });
    await TestBed.inject(AccountStorage).activate(1);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('defaults to info and remembers each desktop sidebar choice across restarts', () => {
    expect(TestBed.inject(Preferences).sidebarMode()).toBe(SidebarMode.Info);
    for (const mode of [SidebarMode.None, SidebarMode.Stickers, SidebarMode.Info]) {
      TestBed.inject(Preferences).setSidebarMode(mode);
      TestBed.resetTestingModule();
      expect(TestBed.inject(Preferences).sidebarMode()).toBe(mode);
    }
  });

  it('still opens and closes the sidebar for this session when storage is full', () => {
    const preferences = TestBed.inject(Preferences);
    const full = () => {
      throw new DOMException('Full', 'QuotaExceededError');
    };
    vi.spyOn(localStorage, 'setItem').mockImplementation(full);
    preferences.setSidebarMode(SidebarMode.None);
    expect(preferences.sidebarMode()).toBe(SidebarMode.None);
    preferences.setSidebarMode(SidebarMode.Info);
    expect(preferences.sidebarMode()).toBe(SidebarMode.Info);
  });

  it('persists message font size and restores the platform default for invalid storage', async () => {
    const preferences = TestBed.inject(Preferences);
    expect(preferences.chatFontSize()).toBe(ChatFontSize.Medium);
    preferences.setChatFontSize(ChatFontSize.Large);
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(Preferences).chatFontSize()).toBe(ChatFontSize.Large);
    localStorage.setItem('chahua.preferences.chatFontSize', '99');
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(Preferences).chatFontSize()).toBe(ChatFontSize.Medium);
  });

  it('starts with threads and dm details visible, and grouped avatars', async () => {
    const preferences = TestBed.inject(Preferences);
    expect(preferences.showThreadsInMessages()).toBe(true);
    expect(preferences.showAllAvatars()).toBe(false);
    expect(preferences.showDmDetails()).toBe(true);
  });

  it('keeps chat names out of browser titles until enabled for the local account', async () => {
    const preferences = TestBed.inject(Preferences);
    const storage = TestBed.inject(AccountStorage);
    expect(preferences.showChatNameInTitle()).toBe(false);
    preferences.setShowChatNameInTitle(true);
    expect(preferences.showChatNameInTitle()).toBe(true);
    await storage.settled();
    await storage.activate(2);
    expect(preferences.showChatNameInTitle()).toBe(false);
    await storage.activate(1);
    expect(preferences.showChatNameInTitle()).toBe(true);
    preferences.setShowChatNameInTitle(false);
    await storage.settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(Preferences).showChatNameInTitle()).toBe(false);
  });

  it('defaults error diagnostics to visible and persists changes across service instances', async () => {
    const preferences = TestBed.inject(Preferences);
    expect(preferences.showDiagnosticsOnError()).toBe(true);
    preferences.setShowDiagnosticsOnError(false);
    expect(preferences.showDiagnosticsOnError()).toBe(false);
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    const restored = TestBed.inject(Preferences);
    expect(restored.showDiagnosticsOnError()).toBe(false);
    restored.setShowDiagnosticsOnError(true);
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(Preferences).showDiagnosticsOnError()).toBe(true);
  });

  it('starts Labs with fresh defaults even for accounts with previous chat preferences', async () => {
    const storage = TestBed.inject(AccountStorage);
    const preferences = TestBed.inject(Preferences);
    const db = await openDB<AccountDatabaseSchema>(ACCOUNT_DATABASE);
    const scope = { environment: new URL('/_api', location.origin).href, uid: 2 };
    try {
      await db.put('preferences', { ...scope, key: 'chatOpenPosition', value: ChatOpenPosition.LastReading });
      await db.put('preferences', { ...scope, key: 'pauseFollowingOnBlur', value: true });
      await db.put('preferences', { ...scope, key: 'showAllAvatars', value: true });
    } finally {
      db.close();
    }

    await storage.activate(2);
    expect(preferences.showAllAvatars()).toBe(true);
    expect(preferences.chatOpenPosition()).toBe(ChatOpenPosition.Unread);
    expect(preferences.pauseFollowingOnBlur()).toBe(false);
    preferences.setChatOpenPosition(ChatOpenPosition.LastReading);
    preferences.setPauseFollowingOnBlur(true);
    await storage.activate(1);
    expect(preferences.chatOpenPosition()).toBe(ChatOpenPosition.Unread);
    expect(preferences.pauseFollowingOnBlur()).toBe(false);
    await storage.activate(2);
    expect(preferences.chatOpenPosition()).toBe(ChatOpenPosition.LastReading);
    expect(preferences.pauseFollowingOnBlur()).toBe(true);
  });

  it('persists display settings and restores them in a fresh service', async () => {
    const preferences = TestBed.inject(Preferences);
    expect(preferences.chatOpenPosition()).toBe(ChatOpenPosition.Unread);
    expect(preferences.pauseFollowingOnBlur()).toBe(false);
    preferences.setShowThreadsInMessages(false);
    preferences.setShowAllAvatars(true);
    preferences.setShowDmDetails(false);
    preferences.setChatOpenPosition(ChatOpenPosition.LastReading);
    preferences.setPauseFollowingOnBlur(true);
    expect(preferences.showThreadsInMessages()).toBe(false);
    expect(preferences.showAllAvatars()).toBe(true);
    expect(preferences.showDmDetails()).toBe(false);
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    const restored = TestBed.inject(Preferences);
    expect(restored.chatOpenPosition()).toBe(ChatOpenPosition.LastReading);
    expect(restored.pauseFollowingOnBlur()).toBe(true);
    expect(restored.showThreadsInMessages()).toBe(false);
    expect(restored.showAllAvatars()).toBe(true);
    expect(restored.showDmDetails()).toBe(false);
    restored.setShowThreadsInMessages(true);
    restored.setShowAllAvatars(false);
    restored.setShowDmDetails(true);
    restored.setPauseFollowingOnBlur(false);
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(Preferences).showThreadsInMessages()).toBe(true);
    expect(TestBed.inject(Preferences).showAllAvatars()).toBe(false);
    expect(TestBed.inject(Preferences).showDmDetails()).toBe(true);
    expect(TestBed.inject(Preferences).pauseFollowingOnBlur()).toBe(false);
  });
  it('uses the current account preference and ignores the legacy browser value', async () => {
    localStorage.setItem('chahua.preferences.showMembershipMessages', 'false');
    const preferences = TestBed.inject(Preferences);
    const session = TestBed.inject(SessionStore);
    session.user.set({ ...testUser, showMembershipMessages: true });
    expect(preferences.showMembershipMessages()).toBe(true);
    session.user.set({ ...testUser, showMembershipMessages: false });
    expect(preferences.showMembershipMessages()).toBe(false);
    session.user.set({ ...testUser, uid: 2, showMembershipMessages: true });
    expect(preferences.showMembershipMessages()).toBe(true);
    expect(localStorage.getItem('chahua.preferences.showMembershipMessages')).toBe('false');
  });

  it('defaults to chat counts and follows the account rather than browser storage', () => {
    localStorage.setItem('chahua.preferences.showUnreadMessageCount', 'true');
    const preferences = TestBed.inject(Preferences);
    const session = TestBed.inject(SessionStore);
    expect(preferences.showUnreadMessageCount()).toBe(false);
    session.user.set({ ...testUser, showUnreadMessageCount: true });
    expect(preferences.showUnreadMessageCount()).toBe(true);
    session.user.set({ ...testUser, uid: 2 });
    expect(preferences.showUnreadMessageCount()).toBe(false);
    session.user.set(undefined);
    expect(preferences.showUnreadMessageCount()).toBe(false);
  });

  it('remembers the last five distinct reactions across fresh service instances', async () => {
    const preferences = TestBed.inject(Preferences);
    for (const emoji of ['👍', '❤️', '😂', '😮', '😢', '🍵', '❤️']) preferences.rememberReaction(emoji);
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(Preferences).recentReactions()).toEqual(['❤️', '🍵', '😢', '😮', '😂']);
  });

  it('pins reactions by default and keeps pinned out of recents', async () => {
    const preferences = TestBed.inject(Preferences);
    expect(preferences.pinnedReactions()).toEqual(['👍']);
    expect(preferences.recentReactions()).toEqual(['❤️', '😂', '😮', '😢', '🎉']);
    preferences.setPinnedReactions(['👍', '👍', '❤️', '😂', '😮', '😢', '🎉']);
    expect(preferences.pinnedReactions()).toEqual(['👍', '❤️', '😂', '😮', '😢']);
    preferences.rememberReaction('👍');
    preferences.rememberReaction('🍵');
    expect(preferences.recentReactions()).toEqual(['🍵', '❤️', '😂', '😮', '😢']);
  });

  it('restores pinned reactions in a fresh service', async () => {
    TestBed.inject(Preferences).setPinnedReactions(['🍵', '🫡']);
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(Preferences).pinnedReactions()).toEqual(['🍵', '🫡']);
  });

  it('persists an explicit locale and clears it for auto', async () => {
    const preferences = TestBed.inject(Preferences);
    expect(preferences.selectedLocale()).toBeNull();
    preferences.setLocale('zh-TW');
    expect(localStorage.getItem('chahua.preferences.locale')).toBe('zh-TW');
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    const restored = TestBed.inject(Preferences);
    expect(restored.selectedLocale()).toBe('zh-TW');
    restored.setLocale(null);
    expect(localStorage.getItem('chahua.preferences.locale')).toBeNull();
  });

  it('ignores an unsupported saved locale', async () => {
    localStorage.setItem('chahua.preferences.locale', 'ja-JP');
    expect(TestBed.inject(Preferences).selectedLocale()).toBeNull();
  });

  it('follows the system color mode by default and persists an explicit choice', async () => {
    const preferences = TestBed.inject(Preferences);
    expect(preferences.colorMode()).toBe(ColorMode.System);
    preferences.setColorMode(ColorMode.Dark);
    expect(localStorage.getItem('chahua.preferences.colorMode')).toBe('dark');
    await TestBed.inject(AccountStorage).settled();
    TestBed.resetTestingModule();
    await TestBed.inject(AccountStorage).activate(1);
    expect(TestBed.inject(Preferences).colorMode()).toBe(ColorMode.Dark);
  });

  it('falls back to the system color mode when the stored value is unknown', async () => {
    localStorage.setItem('chahua.preferences.colorMode', 'sepia');
    expect(TestBed.inject(Preferences).colorMode()).toBe(ColorMode.System);
  });
});
