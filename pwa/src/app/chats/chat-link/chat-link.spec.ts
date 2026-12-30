import { DetailView } from '../chat-details/detail-view';
import { PanelUrlSerializer } from '../../navigation/panel-url';
import { Location, NgTemplateOutlet } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import { Component, computed, contentChild, input, output, signal, TemplateRef } from '@angular/core';
import { By } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import {
  NavigationCancel,
  NavigationEnd,
  NavigationError,
  provideRouter,
  RedirectCommand,
  Router,
  UrlSerializer,
  withRouterConfig,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { ModalController, type Animation, type AnimationBuilder } from '@ionic/angular';
import { filter, firstValueFrom } from 'rxjs';
import { routes } from '../../app.routes';
import { PanelNavigation, panelPaths } from '../../navigation/panel-navigation';
import { Preferences, SidebarMode } from '../../settings/preferences';
import { ChatStore } from '../chat-store';
import { ChatLink } from './chat-link';
import { SidebarFrame } from '../../layout/sidebar-frame';
import {
  commonGroupTransition,
  ConversationNavigation,
  MessageNavigation,
} from '../../conversations/conversation-navigation';
import { DraftStore } from '../../conversations/draft-store';
import { encodeId } from '../../api/snowflake-id';

@Component({ template: '<div class="conversation">{{ draft }}</div>' })
class ReadingPage {
  draft = 'unfinished message';
}

// Use the real route configuration and guards, with a small reading page to isolate routing.
const testRoutes = routes.map((route) => (route.component ? { ...route, component: ReadingPage } : route));

describe('Panel route history', () => {
  let router: Router;
  let panels: PanelNavigation;
  beforeEach(() => {
    const sidebarMode = signal(SidebarMode.Info);
    TestBed.configureTestingModule({
      providers: [
        provideRouter(testRoutes, withRouterConfig({ canceledNavigationResolution: 'computed' })),
        provideLocationMocks(),
        { provide: UrlSerializer, useClass: PanelUrlSerializer },
        { provide: ChatStore, useValue: { get: () => ({}) } },
        { provide: Preferences, useValue: { sidebarMode, setSidebarMode: sidebarMode.set } },
        { provide: DraftStore, useValue: {} },
        { provide: ModalController, useValue: { getTop: async () => undefined } },
      ],
    });
    router = TestBed.inject(Router);
    router.setUpLocationChangeListener();
    panels = TestBed.inject(PanelNavigation);
  });

  it('restores just the overview across desktop conversations without adding history or a narrow modal', async () => {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    expect(panels.sidebar()).toBe(true);
    expect(panels.paths()).toEqual(['/chats/chat/100/info']);
    await panels.updatePage(DetailView.Members);
    expect(router.url).toBe('/chats/chat/100?info=members');
    await expectHistoryNavigation(() => panels.back(), '/chats/chat/100');
    expect(panels.sidebar()).toBe(true);
    await router.navigateByUrl('/chats/chat/200/thread/300');
    expect(panels.paths()).toEqual(['/chats/chat/200/thread/300/info']);
    expect(panels.covered()).toBe(false);
    panels.largeScreen.set(false);
    expect(panels.paths()).toEqual([]);
    await router.navigateByUrl('/chats/chat/200/thread/300/info');
    await expectHistoryNavigation(() => panels.close(), '/chats/chat/200/thread/300');
    panels.largeScreen.set(true);
    expect(panels.sidebar()).toBe(true);
    await panels.close();
    await router.navigateByUrl('/chats/chat/100');
    expect(panels.sidebar()).toBe(false);
    await router.navigateByUrl('/chats/chat/200?info');
    expect(panels.sidebar()).toBe(true);
    await router.navigateByUrl('/chats/chat/100');
    expect(panels.sidebar()).toBe(false);
  });

  it.each([SidebarMode.Info, SidebarMode.Stickers])(
    'only carries an active %s panel across breakpoints',
    async (mode) => {
      const preferences = TestBed.inject(Preferences);
      preferences.setSidebarMode(mode);
      panels.largeScreen.set(true);
      await RouterTestingHarness.create('/chats/chat/100');
      const visible = () => (mode === SidebarMode.Info ? panels.paths().length > 0 : panels.stickersOpen());
      expect(visible()).toBe(true);
      panels.largeScreen.set(false);
      expect(visible()).toBe(false);
      panels.largeScreen.set(true);
      expect(visible()).toBe(true);
      if (mode === SidebarMode.Info) {
        await panels.close();
        panels.toggleInfo();
      } else {
        panels.setStickers(false);
        panels.setStickers(true);
      }
      for (const wide of [false, true, false]) {
        panels.largeScreen.set(wide);
        expect(visible()).toBe(true);
        expect(router.url).toBe('/chats/chat/100');
      }
      if (mode === SidebarMode.Info) await panels.back();
      else panels.setStickers(false);
      expect(visible()).toBe(false);
      expect(preferences.sidebarMode()).toBe(mode);
      panels.largeScreen.set(true);
      expect(visible()).toBe(true);
      await router.navigateByUrl('/chats/chat/200');
      expect(visible()).toBe(true);
      panels.largeScreen.set(false);
      expect(visible()).toBe(false);
    },
  );

  it('dismisses a manually opened sidebar that became a modal before Back leaves the chat', async () => {
    panels.largeScreen.set(true);
    const prefs = TestBed.inject(Preferences);
    prefs.setSidebarMode(SidebarMode.None);
    await RouterTestingHarness.create('/chats/chat/100');
    const chat = '/chats/chat/200';
    await router.navigateByUrl(chat);
    panels.toggleInfo();
    panels.largeScreen.set(false);
    const location = TestBed.inject(Location);
    expect(panels.covered()).toBe(true);
    location.back();
    await vi.waitFor(() => {
      expect(panels.covered()).toBe(false);
      expect(location.path()).toBe(chat);
    });
    expect(router.url).toBe(chat);
    expect(prefs.sidebarMode()).toBe(SidebarMode.Info);
    await expectHistoryNavigation(() => location.back(), '/chats/chat/100');
  });

  it.each(['button', 'browser'])(
    'returns to the remembered parent after shrinking inside a child (%s)',
    async (back) => {
      panels.largeScreen.set(true);
      await RouterTestingHarness.create('/chats/chat/100');
      await panels.updatePage(DetailView.Members);
      const members = router.url;
      panels.largeScreen.set(false);
      const location = TestBed.inject(Location);
      if (back === 'button') await panels.back();
      else location.back();
      await vi.waitFor(() => expect(router.url).toBe('/chats/chat/100?info'));
      expect(panels.paths()).toEqual(['/chats/chat/100/info']);
      expect(panels.covered()).toBe(true);
      await expectHistoryNavigation(() => location.forward(), members);
      await panels.close();
      await vi.waitFor(() => expect(router.url).toBe('/chats/chat/100'));
      expect(panels.paths()).toEqual([]);
      expect(TestBed.inject(Preferences).sidebarMode()).toBe(SidebarMode.Info);
    },
  );

  it('keeps the chat beneath a resized overview and preserves Forward through the selected invite tab', async () => {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    const chat = '/chats/chat/200';
    await router.navigateByUrl(chat);
    await panels.updatePage(DetailView.Invites);
    await panels.replacePage(chat + '/info', DetailView.Review);
    expect(router.url).toBe(chat + '?info=review');
    panels.largeScreen.set(false);
    const location = TestBed.inject(Location);
    await expectHistoryNavigation(() => location.back(), chat + '?info');
    await expectHistoryNavigation(() => location.back(), chat);
    expect(panels.paths()).toEqual([]);
    await expectHistoryNavigation(() => location.back(), '/chats/chat/100');
    await expectHistoryNavigation(() => location.forward(), chat);
    await expectHistoryNavigation(() => location.forward(), chat + '?info');
    await expectHistoryNavigation(() => location.forward(), chat + '?info=review');
  });

  it('does not turn Forward to an ordinary conversation into an overview after resizing', async () => {
    panels.largeScreen.set(true);
    const chat = '/chats/chat/100';
    await RouterTestingHarness.create(chat);
    await panels.updatePage(DetailView.Members);
    await router.navigateByUrl(chat);
    const location = TestBed.inject(Location);
    await expectHistoryNavigation(() => location.back(), chat + '?info=members');
    panels.largeScreen.set(false);
    await expectHistoryNavigation(() => location.forward(), chat);
    expect(panels.paths()).toEqual([]);
  });

  async function restoreSidebarOverview() {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    const chat = '/chats/chat/200';
    await router.navigateByUrl(chat);
    await panels.updatePage(DetailView.Members);
    const location = TestBed.inject(Location);
    panels.largeScreen.set(false);
    await expectHistoryNavigation(() => location.back(), chat + '?info');
    panels.largeScreen.set(true);
    return { chat, location };
  }

  it('reuses the chat entry when reselecting it at the restored sidebar overview', async () => {
    const { chat, location } = await restoreSidebarOverview();
    await router.navigateByUrl(chat);
    await vi.waitFor(() => expect(router.url).toBe(chat));
    await expectHistoryNavigation(() => location.back(), '/chats/chat/100');
    await expectHistoryNavigation(() => location.forward(), chat);
    location.forward();
    await vi.waitFor(() => expect(router.url).toBe(chat + '?info=members'));
  });

  it('does not bounce Back to a later message navigation in the same chat', async () => {
    const { chat, location } = await restoreSidebarOverview();
    const info = new MessageNavigation(encodeId('200'), undefined, encodeId('300'));
    await router.navigateByUrl(chat, { info });
    expect(router.lastSuccessfulNavigation()?.extras.info).toBe(info);
    await expectHistoryNavigation(() => location.back(), chat + '?info');
    expect(panels.state()['panelDepth']).toBe(1);
    await expectHistoryNavigation(() => location.back(), chat);
    await expectHistoryNavigation(() => location.back(), '/chats/chat/100');
  });

  it('stops at the unavailable page if access is lost while opening the sidebar parent', async () => {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    router.resetConfig([
      {
        path: 'chats/chat/:id',
        component: ReadingPage,
        resolve: { chatAccess: () => new RedirectCommand(router.parseUrl('/chats/unavailable')) },
        runGuardsAndResolvers: 'always',
      },
      { path: 'chats/unavailable', component: ReadingPage },
    ]);
    expect(await panels.updatePage(DetailView.Threads)).toBe(false);
    expect(router.url).toBe('/chats/unavailable');
    expect(panels.paths()).toEqual([]);
  });

  it.each(['browser', 'button'])('remembers active use of a default info sidebar after %s Back', async (back) => {
    panels.largeScreen.set(true);
    const chat = '/chats/chat/100';
    await RouterTestingHarness.create(chat);
    const writes = vi.spyOn(TestBed.inject(Preferences), 'setSidebarMode');
    await panels.updatePage(DetailView.Members);
    if (back === 'browser') TestBed.inject(Location).back();
    else await panels.back();
    await vi.waitFor(() => expect(router.url).toBe(chat));
    panels.largeScreen.set(false);
    expect(panels.paths()).toEqual([chat + '/info']);
    await panels.back();
    expect(panels.paths()).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
  });

  it('skips the extra overview in both directions on wide screens', async () => {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    const chat = '/chats/chat/200';
    await router.navigateByUrl(chat);
    await panels.updatePage(DetailView.Members);
    const location = TestBed.inject(Location);
    location.back();
    await vi.waitFor(() => expect(router.url).toBe(chat));
    await expectHistoryNavigation(() => location.back(), '/chats/chat/100');
    await expectHistoryNavigation(() => location.forward(), chat);
    location.forward();
    await vi.waitFor(() => expect(router.url).toBe(chat + '?info=members'));
  });

  it('closes a resized sidebar flow directly, without restoring the implicit overview', async () => {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    await panels.updatePage(DetailView.Members);
    panels.largeScreen.set(false);
    await expectHistoryNavigation(() => panels.close(), '/chats/chat/100');
    expect(panels.paths()).toEqual([]);
    panels.largeScreen.set(true);
    expect(panels.sidebar()).toBe(true);
  });

  it('keeps the open preference if a sidebar edit rejects exit and closes the whole nested sidebar on confirmation', async () => {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    const leave = vi.fn().mockResolvedValue(false);
    panels.registerLeaveCheck('/chats/chat/100/info', leave);
    expect(await panels.close()).toBe(false);
    expect(panels.sidebar()).toBe(true);
    leave.mockResolvedValue(true);
    await panels.updatePage(DetailView.Members);
    await router.navigateByUrl('/profile/2/group/100');
    const current = router.url;
    leave.mockClear().mockResolvedValue(false);
    await panels.close();
    await vi.waitFor(() => expect(leave).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(TestBed.inject(Location).path()).toBe(current));
    expect(TestBed.inject(Preferences).sidebarMode()).toBe(SidebarMode.Info);
    leave.mockResolvedValue(true);
    await expectHistoryNavigation(() => panels.close(), '/chats/chat/100');
    expect(panels.paths()).toEqual([]);
    await router.navigateByUrl('/chats/chat/200');
    expect(panels.sidebar()).toBe(false);
  });

  it('switches out of nested info before showing stickers and restores real info history on Forward', async () => {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    await panels.updatePage(DetailView.Members);
    await expectHistoryNavigation(() => panels.setStickers(true), '/chats/chat/100');
    expect(panels.stickersOpen()).toBe(true);
    expect(panels.paths()).toEqual([]);
    expect(TestBed.inject(Preferences).sidebarMode()).toBe(SidebarMode.Stickers);
    TestBed.inject(Location).forward();
    await vi.waitFor(() => expect(router.url).toBe('/chats/chat/100?info=members'));
    expect(panels.sidebar()).toBe(true);
    expect(panels.stickersOpen()).toBe(false);
    await expectHistoryNavigation(() => panels.back(), '/chats/chat/100');
    expect(panels.stickersOpen()).toBe(true);
    await router.navigateByUrl('/sticker/123');
    expect(panels.stickersOpen()).toBe(true);
    await expectHistoryNavigation(() => panels.back(), '/chats/chat/100');
    await router.navigateByUrl('/chats/chat/200/thread/300');
    expect(panels.stickersOpen()).toBe(true);
    panels.setStickers(false);
    await router.navigateByUrl('/chats/chat/100');
    expect(panels.paths()).toEqual([]);
    expect(panels.stickersOpen()).toBe(false);
  });

  it('leaves the preference unchanged when switching to stickers would discard a rejected edit', async () => {
    panels.largeScreen.set(true);
    await RouterTestingHarness.create('/chats/chat/100');
    await panels.updatePage(DetailView.Management);
    const leave = vi.fn().mockResolvedValue(false);
    panels.registerLeaveCheck('/chats/chat/100/info', leave);
    panels.setStickers(true);
    await vi.waitFor(() => expect(leave).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(TestBed.inject(Location).path()).toBe('/chats/chat/100?info=management'));
    expect(panels.stickersOpen()).toBe(false);
    expect(TestBed.inject(Preferences).sidebarMode()).toBe(SidebarMode.Info);
    leave.mockResolvedValue(true);
    await expectHistoryNavigation(() => panels.setStickers(true), '/chats/chat/100');
    expect(panels.stickersOpen()).toBe(true);
  });

  it('pairs the common group transition with history Back and Forward, excluding the current group', async () => {
    await RouterTestingHarness.create('/chats/chat/100?profile=2/group/100/common-groups');
    const source = router.url;
    const navigation = TestBed.inject(ConversationNavigation);
    const motion = () => commonGroupTransition(router.lastSuccessfulNavigation());
    await navigation.openCommonGroup(encodeId('200'));
    expect(motion()).toBe('forward');
    expect(panels.state()['fromCommonGroups']).toBe(true);
    await expectHistoryNavigation(() => TestBed.inject(Location).back(), source);
    expect(motion()).toBe('back');
    await expectHistoryNavigation(() => TestBed.inject(Location).forward(), '/chats/chat/200');
    expect(motion()).toBe('forward');
    await expectHistoryNavigation(() => TestBed.inject(Location).back(), source);
    await navigation.openCommonGroup(encodeId('100'));
    expect(motion()).toBeUndefined();
  });

  async function expectHistoryNavigation(action: () => unknown, expectedUrl: string) {
    const completed = firstValueFrom(
      router.events.pipe(
        filter(
          (event) =>
            event instanceof NavigationEnd || event instanceof NavigationCancel || event instanceof NavigationError,
        ),
      ),
    );
    await action();
    const event = await completed;
    expect(event, event.toString()).toBeInstanceOf(NavigationEnd);
    expect(router.url).toBe(expectedUrl);
  }

  it('keeps the same primary page and its unrelated fragment for every panel entry', async () => {
    const harness = await RouterTestingHarness.create('/chats/chat/100#section');
    const element = harness.routeNativeElement;
    const page = harness.routeDebugElement!.componentInstance as ReadingPage;
    page.draft = 'text with attachments';
    for (const path of [
      '/profile/2',
      '/settings',
      '/chats/chat/100/search',
      '/stickers/3',
      '/chats/chat/100/info',
      '/chats/chat/100/message/200/reactions',
      '/chats/join/abc',
      '/media',
    ]) {
      await harness.navigateByUrl(path);
      expect(harness.routeNativeElement).toBe(element);
      expect(harness.routeDebugElement!.componentInstance).toBe(page);
      expect(page.draft).toBe('text with attachments');
      expect(router.parseUrl(router.url).fragment).toBe('section');
      expect(panels.paths().at(-1)).toBe(path);
    }
  });

  it('only requests focus on opening chat search, never on direct links or history restoration', async () => {
    const url = '/chats/chat/100?search';
    await RouterTestingHarness.create(url);
    expect(router.lastSuccessfulNavigation()?.extras.info).toBeUndefined();
    await panels.back();
    await TestBed.inject(ConversationNavigation).search(encodeId('100'));
    expect(router.lastSuccessfulNavigation()?.extras.info).toBe('search');
    await expectHistoryNavigation(() => panels.back(), '/chats/chat/100');
    await expectHistoryNavigation(() => TestBed.inject(Location).forward(), url);
    expect(router.lastSuccessfulNavigation()?.extras.info).toBeUndefined();
  });

  it('keeps the source group on a member panel and drops it for a plain profile', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    await router.navigateByUrl('/profile/2/group/9007199254740993');
    expect(router.url).toBe('/chats/chat/100?profile=2/group/9007199254740993');
    await panels.updatePage(DetailView.MemberManagement);
    expect(router.url).toBe('/chats/chat/100?profile=2/group/9007199254740993/manage');
    await router.navigateByUrl('/profile/2');
    expect(router.url).toBe('/chats/chat/100?profile=2');
    await expectHistoryNavigation(() => panels.back(), '/chats/chat/100?profile=2/group/9007199254740993/manage');
  });

  it('returns to the existing profile after removal and back to members in one step', async () => {
    await RouterTestingHarness.create('/chats/chat/100?info=members');
    const members = router.url;
    await router.navigateByUrl('/profile/2/group/100');
    const profile = router.url;
    await panels.updatePage(DetailView.MemberManagement);
    await expectHistoryNavigation(() => panels.returnToOverview('/profile/2/group/100'), profile);
    await expectHistoryNavigation(() => panels.back(), members);
  });

  it('normalizes a direct management link to the plain profile without an extra history step', async () => {
    await RouterTestingHarness.create('/profile/2/group/456/manage');
    await panels.returnToOverview('/profile/2/group/456');
    expect(router.url).toBe('/chats?profile=2/group/456');
    await panels.back();
    expect(router.url).toBe('/chats');
  });

  it('supports opening a member management URL without a conversation underneath', async () => {
    await RouterTestingHarness.create('/profile/2/group/456/manage');
    expect(router.url).toBe('/chats?profile=2/group/456/manage');
    await panels.back();
    expect(router.url).toBe('/chats?profile=2/group/456');
  });

  it('checks conversation edits on page changes while allowing panels and message anchors', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    const leave = vi.fn().mockResolvedValue(false);
    panels.registerLeaveCheck('/chats/chat/100', leave);
    await router.navigateByUrl('/profile/2');
    expect(router.url).toBe('/chats/chat/100?profile=2');
    await router.navigateByUrl('/chats/chat/100#msg=200');
    expect(leave).not.toHaveBeenCalled();
    for (const destination of ['/chats/chat/101', '/chats/chat/100/thread/200', '/chats/chat/100/pins', '/chats']) {
      expect(await router.navigateByUrl(destination)).toBe(false);
      expect(router.url).toBe('/chats/chat/100');
    }
    expect(leave).toHaveBeenCalledTimes(4);
    leave.mockResolvedValue(true);
    expect(await router.navigateByUrl('/chats/chat/101')).toBe(true);
  });

  it('restores browser history when a conversation edit rejects Back', async () => {
    await RouterTestingHarness.create('/chats');
    await router.navigateByUrl('/chats/chat/100');
    const leave = vi.fn().mockResolvedValue(false);
    panels.registerLeaveCheck('/chats/chat/100', leave);
    TestBed.inject(Location).back();
    await vi.waitFor(() => expect(leave).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(TestBed.inject(Location).path()).toBe('/chats/chat/100'));
    expect(router.url).toBe('/chats/chat/100');
    leave.mockResolvedValue(true);
    await expectHistoryNavigation(() => TestBed.inject(Location).back(), '/chats');
  });

  it('preserves the panel chain and restores it with Back and Forward', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    await router.navigateByUrl('/settings');
    await router.navigateByUrl('/settings/privacy');
    await router.navigateByUrl('/settings/blocked-users');
    const parent = router.url;
    await router.navigateByUrl('/profile/2');
    const child = router.url;
    expect(child).toBe('/chats/chat/100?settings=privacy/blocked-users&profile=2');
    await expectHistoryNavigation(() => panels.back(), parent);
    await expectHistoryNavigation(() => TestBed.inject(Location).forward(), child);
    await expectHistoryNavigation(() => panels.close(), '/chats/chat/100');
  });

  it('uses committed history depth for Back and Forward, including same-kind replacements', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    await router.navigateByUrl('/profile/2');
    await router.navigateByUrl('/profile/3');
    expect(panels.backwards()).toBe(false);
    await expectHistoryNavigation(() => panels.back(), '/chats/chat/100?profile=2');
    expect(panels.backwards()).toBe(true);
    await expectHistoryNavigation(() => TestBed.inject(Location).forward(), '/chats/chat/100?profile=3');
    expect(panels.backwards()).toBe(false);
    panels.registerLeaveCheck('/profile/3', () => false);
    await panels.back();
    await vi.waitFor(() => expect(TestBed.inject(Location).path()).toBe('/chats/chat/100?profile=3'));
    expect(panels.backwards()).toBe(false);
  });

  it('records native history motion only for the corresponding history navigation', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    await router.navigateByUrl('/settings');
    await router.navigateByUrl('/settings/privacy');
    const event = new PopStateEvent('popstate');
    Object.defineProperty(event, 'hasUAVisualTransition', { value: true });
    window.dispatchEvent(event);
    await expectHistoryNavigation(() => panels.back(), '/chats/chat/100?settings');
    expect(panels.nativeTransition()).toBe(true);
    await router.navigateByUrl('/settings/privacy');
    expect(panels.nativeTransition()).toBe(false);
  });

  it('gives directly opened chat information its own chat as the background and close target', async () => {
    await RouterTestingHarness.create('/chats/chat/100/thread/200/info');
    expect(router.url.split('?')[0]).toBe('/chats/chat/100/thread/200');
    expect(panels.paths()).toEqual(['/chats/chat/100/thread/200/info']);
    expect(router.url).toBe('/chats/chat/100/thread/200?info');
    await panels.close();
    expect(router.url).toBe('/chats/chat/100/thread/200');
  });

  it.each(['', '/thread/300'])('repositions the same message after closing search over %s', async (thread) => {
    const base = '/chats/chat/100' + thread;
    const harness = await RouterTestingHarness.create(base + '#msg=200');
    const page = harness.routeDebugElement!.componentInstance;
    const navigation = TestBed.inject(ConversationNavigation);
    const chatId = encodeId('100');
    const threadId = thread ? encodeId('300') : undefined;
    const messageId = encodeId('200');
    expect(navigation.takeMessageTarget(chatId, threadId)).toBe(messageId);
    await router.navigateByUrl('/chats/chat/100/search');
    expect(await navigation.open(chatId, threadId, messageId)).toBe(true);
    expect(router.url).toBe(base);
    expect(harness.routeDebugElement!.componentInstance).toBe(page);
    expect(navigation.takeMessageTarget(chatId, threadId)).toBe(messageId);
  });

  it('does not reposition a message when its source panel rejects exit', async () => {
    await RouterTestingHarness.create('/chats/chat/100#msg=200');
    await router.navigateByUrl('/chats/chat/100/search');
    panels.registerLeaveCheck('/chats/chat/100/search', () => false);
    const navigation = TestBed.inject(ConversationNavigation);
    const positioned = vi.spyOn(navigation, 'goTo');
    expect(await navigation.open(encodeId('100'), undefined, encodeId('200'))).toBe(false);
    expect(positioned).not.toHaveBeenCalled();
    expect(router.url).toBe('/chats/chat/100?search');
    expect(navigation.takeMessageTarget(encodeId('100'))).toBeUndefined();
  });

  it('clears a copied chain at the history origin without activating its intermediate panels', async () => {
    const harness = await RouterTestingHarness.create('/chats/chat/100?settings=privacy/blocked-users#msg=200');
    const page = harness.routeDebugElement!.componentInstance;
    await router.navigateByUrl('/profile/2');
    await panels.updatePage('image');
    const child = router.url;
    const destinations: string[] = [];
    const subscription = router.events.subscribe((event) => {
      if (event instanceof NavigationEnd) destinations.push(event.urlAfterRedirects);
    });
    try {
      await panels.close();
      await vi.waitFor(() => expect(router.url).toBe('/chats/chat/100'));
      expect(destinations).toEqual(['/chats/chat/100']);
      expect(panels.paths()).toEqual([]);
      expect(harness.routeDebugElement!.componentInstance).toBe(page);
      TestBed.inject(Location).forward();
      await vi.waitFor(() => expect(panels.paths().at(-1)).toBe('/profile/2'));
      TestBed.inject(Location).forward();
      await vi.waitFor(() => expect(router.url).toBe(child));
    } finally {
      subscription.unsubscribe();
    }
  });

  it('checks retained copied ancestors when closing and restores history if exit is rejected', async () => {
    await RouterTestingHarness.create('/chats/chat/100?settings=privacy/friend-verification');
    await router.navigateByUrl('/profile/2');
    const current = router.url;
    const leave = vi.fn().mockResolvedValue(false);
    panels.registerLeaveCheck('/settings/friend-verification', leave);
    await panels.close();
    await vi.waitFor(() => expect(leave).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(TestBed.inject(Location).path()).toBe(current));
    expect(router.url).toBe(current);
    leave.mockResolvedValue(true);
    await panels.close();
    await vi.waitFor(() => expect(router.url).toBe('/chats/chat/100'));
  });

  it('provides semantic parents for directly opened settings without leaving the application', async () => {
    await RouterTestingHarness.create('/settings/blocked-users');
    expect(panels.paths()).toEqual(['/settings', '/settings/privacy', '/settings/blocked-users']);
    await panels.back();
    expect(panels.paths()).toEqual(['/settings', '/settings/privacy']);
    await panels.close();
    expect(router.url).toBe('/chats');
  });

  it('replaces a revoked detail view in place, including behind another panel, without resetting close depth', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    await router.navigateByUrl('/chats/chat/100/info');
    await panels.updatePage(3);
    await router.navigateByUrl('/profile/2');
    const depth = (TestBed.inject(Location).getState() as { panelDepth: number }).panelDepth;
    await panels.replacePage('/chats/chat/100/info', 0);
    expect(panels.paths()).toEqual(['/chats/chat/100/info?view=0', '/profile/2']);
    expect((TestBed.inject(Location).getState() as { panelDepth: number }).panelDepth).toBe(depth);
    await expectHistoryNavigation(() => panels.close(), '/chats/chat/100');
  });

  it('keeps a member profile in the information sidebar and covers messages only for media', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    panels.largeScreen.set(true);
    await router.navigateByUrl('/chats/chat/100/info');
    await panels.updatePage(DetailView.Members);
    const members = router.url;
    await router.navigateByUrl('/profile/2/group/100');
    const member = router.url;
    expect(panels.sidebar()).toBe(true);
    expect(panels.covered()).toBe(false);
    panels.largeScreen.set(false);
    expect(panels.sidebar()).toBe(false);
    expect(panels.covered()).toBe(true);
    panels.largeScreen.set(true);
    await router.navigateByUrl('/media');
    expect(panels.sidebar()).toBe(true);
    expect(panels.covered()).toBe(true);
    await expectHistoryNavigation(() => panels.back(), member);
    await expectHistoryNavigation(() => panels.back(), members);
    expect(panels.sidebar()).toBe(true);
  });

  it('replaces invite tabs without consuming another Back or losing the chosen tab on Forward', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    const path = '/chats/chat/100/info';
    await router.navigateByUrl(path);
    await panels.updatePage(DetailView.Management);
    const management = router.url;
    await panels.updatePage(DetailView.Invites);
    await panels.replacePage(path, DetailView.Review);
    const review = router.url;
    expect(review).toContain('info=review');
    await expectHistoryNavigation(() => panels.back(), management);
    await expectHistoryNavigation(() => TestBed.inject(Location).forward(), review);
  });

  it('records detail sub-pages without adding another panel instance', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    await router.navigateByUrl('/chats/chat/100/info');
    const overview = router.url;
    await panels.updatePage('image');
    expect(router.url).toBe('/chats/chat/100?info=images');
    expect(panelPaths(router.parseUrl(router.url))).toEqual(['/chats/chat/100/info?view=image']);
    await expectHistoryNavigation(() => panels.back(), overview);
  });

  it('restores a copied chain and returns through each parent without requiring the original history', async () => {
    const harness = await RouterTestingHarness.create(
      '/chats/chat/100?settings=privacy/blocked-users&profile=2#msg=200',
    );
    const page = harness.routeNativeElement;
    expect(panels.paths()).toEqual(['/settings', '/settings/privacy', '/settings/blocked-users', '/profile/2']);
    for (const suffix of ['settings=privacy/blocked-users', 'settings=privacy', 'settings', '']) {
      await panels.back();
      expect(router.url).toBe('/chats/chat/100' + (suffix ? '?' + suffix : ''));
      expect(harness.routeNativeElement).toBe(page);
    }
  });

  it('normalizes old panel links and preserves skipped settings ancestors on a copied URL', async () => {
    await RouterTestingHarness.create('/chats/chat/100?panel=%2Fprofile%2F2&panel=%2Fsettings%2Fprivacy');
    expect(router.url).toBe('/chats/chat/100?profile=2&settings=~privacy');
    expect(panels.paths()).toEqual(['/profile/2', '/settings/privacy']);
    await panels.back();
    expect(router.url).toBe('/chats/chat/100?profile=2');
  });

  it('restores a copied detail sub-page and returns to its overview in place', async () => {
    const harness = await RouterTestingHarness.create('/chats/chat/100?info=files');
    const page = harness.routeNativeElement;
    expect(panels.paths()).toEqual(['/chats/chat/100/info?view=other']);
    await panels.back();
    expect(router.url).toBe('/chats/chat/100?info');
    expect(harness.routeNativeElement).toBe(page);
  });

  it('retains the form and URL when an exit guard rejects navigation or browser Back', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    await router.navigateByUrl('/settings/friend-verification');
    const current = router.url;
    const leave = vi.fn().mockResolvedValue(false);
    panels.registerLeaveCheck('/settings/friend-verification', leave);
    expect(await router.navigateByUrl('/chats/chat/200')).toBe(false);
    expect(router.url).toBe(current);
    await panels.back();
    await vi.waitFor(() => expect(leave).toHaveBeenCalledTimes(2));
    expect(router.url).toBe(current);
    leave.mockResolvedValue(true);
    expect(await router.navigateByUrl('/chats/chat/200')).toBe(true);
    expect(panels.paths()).toEqual([]);
  });

  it('checks the replaced profile, moves the new profile to the top, and preserves Back and Forward', async () => {
    const harness = await RouterTestingHarness.create('/chats/chat/100?profile=2&settings=privacy');
    const page = harness.routeNativeElement;
    const previous = router.url;
    const leave = vi.fn().mockResolvedValue(false);
    panels.registerLeaveCheck('/profile/2', leave);
    expect(await router.navigateByUrl('/profile/3')).toBe(false);
    expect(router.url).toBe(previous);
    expect(harness.routeNativeElement).toBe(page);
    expect(leave).toHaveBeenCalledOnce();
    leave.mockResolvedValue(true);
    expect(await router.navigateByUrl('/profile/3')).toBe(true);
    const replacement = '/chats/chat/100?settings=privacy&profile=3';
    expect(router.url).toBe(replacement);
    expect(panels.paths()).toEqual(['/settings', '/settings/privacy', '/profile/3']);
    await expectHistoryNavigation(() => TestBed.inject(Location).back(), previous);
    await expectHistoryNavigation(() => TestBed.inject(Location).forward(), replacement);
  });

  it('guards a covered settings form even when the visible profile remains unchanged', async () => {
    await RouterTestingHarness.create('/chats/chat/100?settings=privacy/friend-verification&profile=2');
    const previous = router.url;
    const leave = vi.fn().mockResolvedValue(false);
    panels.registerLeaveCheck('/settings/friend-verification', leave);
    expect(await router.navigateByUrl('/chats/chat/100?profile=2')).toBe(false);
    expect(router.url).toBe(previous);
    expect(await router.navigateByUrl('/settings/general')).toBe(false);
    expect(router.url).toBe(previous);
    expect(leave).toHaveBeenCalledTimes(2);
    leave.mockResolvedValue(true);
    expect(await router.navigateByUrl('/settings/general')).toBe(true);
    expect(router.url).toBe('/chats/chat/100?profile=2&settings=general');
  });

  it('updates the visible layer when only query parameter order changes', async () => {
    await RouterTestingHarness.create('/chats/chat/100?settings=privacy&profile=2');
    expect(panels.paths().at(-1)).toBe('/profile/2');
    expect(await router.navigateByUrl('/chats/chat/100?profile=2&settings=privacy')).toBe(true);
    expect(panels.paths().at(-1)).toBe('/settings/privacy');
  });

  it.each(['back', 'browser', 'close', 'result'])(
    'exits search above a resized active overview via %s',
    async (action) => {
      const chat = '/chats/chat/100';
      const prefs = TestBed.inject(Preferences);
      prefs.setSidebarMode(SidebarMode.None);
      panels.largeScreen.set(true);
      await RouterTestingHarness.create(chat);
      panels.toggleInfo();
      await router.navigateByUrl(chat + '/search');
      expect(router.url).toBe(chat + '?info&search');
      panels.largeScreen.set(false);
      if (action === 'result')
        await TestBed.inject(ConversationNavigation).open(encodeId('100'), undefined, encodeId('200'));
      else if (action === 'close') await expectHistoryNavigation(() => panels.close(), chat);
      else {
        const location = TestBed.inject(Location);
        await expectHistoryNavigation(() => (action === 'browser' ? location.back() : panels.back()), chat);
        expect(panels.paths()).toEqual([chat + '/info']);
        expect(panels.covered()).toBe(true);
        await expectHistoryNavigation(() => location.forward(), chat + '?info&search');
        await expectHistoryNavigation(() => panels.close(), chat);
      }
      expect(panels.paths()).toEqual([]);
      expect(prefs.sidebarMode()).toBe(SidebarMode.Info);
    },
  );

  it('preserves the active overview beneath search if leaving the chat is rejected', async () => {
    const chat = '/chats/chat/100';
    TestBed.inject(Preferences).setSidebarMode(SidebarMode.None);
    panels.largeScreen.set(true);
    await RouterTestingHarness.create(chat);
    panels.toggleInfo();
    await router.navigateByUrl(chat + '/search');
    panels.largeScreen.set(false);
    panels.registerLeaveCheck(chat, () => false);
    expect(await router.navigateByUrl('/chats/chat/200')).toBe(false);
    await expectHistoryNavigation(() => panels.back(), chat);
    expect(panels.paths()).toEqual([chat + '/info']);
  });

  it('keeps media payload in history state and closes just the viewer', async () => {
    await RouterTestingHarness.create('/chats/chat/100');
    await router.navigateByUrl('/chats/chat/100/info');
    const parent = router.url;
    const media = [{ url: 'signed-private-url' }];
    await router.navigate(['/media'], { state: { media, initial: 0 } });
    expect((TestBed.inject(Location).getState() as { media: unknown }).media).toEqual(media);
    expect(router.url).not.toContain('signed-private-url');
    await expectHistoryNavigation(() => panels.close(), parent);
  });

  it.each(['before', 'during'])('keeps the active info overview when shrinking %s avatar preview', async (when) => {
    const chat = '/chats/chat/100';
    const location = TestBed.inject(Location);
    const prefs = TestBed.inject(Preferences);
    prefs.setSidebarMode(SidebarMode.None);
    panels.largeScreen.set(true);
    await RouterTestingHarness.create(chat);
    panels.toggleInfo();
    if (when === 'before') panels.largeScreen.set(false);
    await router.navigate(['/media'], { state: { media: [{ url: 'avatar' }], initial: 0 } });
    const preview = chat + '?info&media';
    expect(router.url).toBe(preview);
    panels.largeScreen.set(false);
    await expectHistoryNavigation(() => location.back(), chat);
    expect(panels.paths()).toEqual([chat + '/info']);
    await expectHistoryNavigation(() => location.forward(), preview);
    await expectHistoryNavigation(() => panels.close(), chat);
    expect(panels.paths()).toEqual([chat + '/info']);
    await panels.back();
    expect(panels.paths()).toEqual([]);
    expect(prefs.sidebarMode()).toBe(SidebarMode.Info);
  });

  it('does not open a default info overview after shrinking during avatar preview', async () => {
    panels.largeScreen.set(true);
    const chat = '/chats/chat/100';
    await RouterTestingHarness.create(chat);
    await router.navigate(['/media'], { state: { media: [{ url: 'avatar' }], initial: 0 } });
    panels.largeScreen.set(false);
    await expectHistoryNavigation(() => panels.close(), chat);
    expect(panels.paths()).toEqual([]);
    panels.largeScreen.set(true);
    expect(panels.sidebar()).toBe(true);
  });

  it('closes a local picker on browser Back without leaving its parent page', async () => {
    await RouterTestingHarness.create('/chats');
    await router.navigateByUrl('/chats/chat/100');
    const picker = document.createElement('ion-modal');
    picker.dismiss = vi.fn().mockResolvedValue(true);
    document.body.append(picker);
    await new Promise((resolve) => setTimeout(resolve, 0));
    picker.classList.remove('overlay-hidden');
    picker.overlayIndex = 1;
    try {
      TestBed.inject(Location).back();
      await vi.waitFor(() => expect(picker.dismiss).toHaveBeenCalledWith(undefined, 'back'));
      expect(router.url).toBe('/chats/chat/100');
    } finally {
      picker.remove();
    }
  });
});

@Component({
  selector: 'ion-modal',
  imports: [NgTemplateOutlet],
  template: '<ng-container [ngTemplateOutlet]="content() ?? null" />',
})
class ModalStub {
  readonly content = contentChild(TemplateRef);
  readonly enterAnimation = input<AnimationBuilder>();
  readonly leaveAnimation = input<AnimationBuilder>();
  readonly keepContentsMounted = input(false);
  readonly canDismiss = input<(_data?: unknown, role?: string) => boolean>();
  readonly showBackdrop = input(true);
  readonly focusTrap = input(true);
  readonly didDismiss = output<void>();
  visible = false;
  opening?: Promise<void>;
  closing?: Promise<void>;
  readonly animations: Animation[] = [];
  private animate(builder?: AnimationBuilder) {
    if (!builder) return;
    const element = document.createElement('div');
    element.attachShadow({ mode: 'open' }).innerHTML = '<div class="modal-wrapper"></div>';
    this.animations.push(builder(element));
  }
  async present() {
    if (this.visible) return;
    this.animate(this.enterAnimation());
    await this.opening;
    this.visible = true;
  }
  async dismiss() {
    if (!this.visible || this.canDismiss()?.() === false) return;
    this.animate(this.leaveAnimation());
    await this.closing;
    this.visible = false;
    this.didDismiss.emit();
  }
}

@Component({ selector: 'app-panel-page', template: '{{ path() }}' })
class PanelPageStub {
  readonly path = input.required<string>();
  readonly source = input<unknown>();
  readonly active = input(true);
}

describe('Panel presentation', () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup(initialPaths: string[], wide = false) {
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), {
        matches: wide ? query === '(min-width: 1200px)' : query === '(max-width: 767px)',
      }),
    );
    const paths = signal(initialPaths);
    const close = vi.fn();
    const back = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: PanelNavigation,
          useValue: {
            paths,
            backwards: signal(false),
            nativeTransition: signal(false),
            media: computed(() => paths().at(-1) === '/media'),
            largeScreen: signal(wide),
            fullScreenPage: signal(false),
            close,
            back,
          },
        },
      ],
    }).overrideComponent(ChatLink, { set: { imports: [ModalStub, PanelPageStub, SidebarFrame] } });
    const fixture = TestBed.createComponent(ChatLink);
    fixture.detectChanges();
    const [panel, media] = fixture.debugElement
      .queryAll(By.directive(ModalStub))
      .map((el) => el.componentInstance as ModalStub);
    const settle = async () => {
      fixture.detectChanges();
      await fixture.componentInstance['transition'];
      fixture.detectChanges();
    };
    return { paths, close, back, fixture, panel, media, settle };
  }

  it.each([
    ['/settings', 'X'],
    ['/profile/2', 'X'],
    ['/chats/chat/100/info', 'X'],
    ['/chats/new', 'Y'],
    ['/chats/add-friend', 'Y'],
    ['/chats/join/abc', 'Y'],
  ])('pairs entry and dismissal for %s along the %s axis', async (path, axis) => {
    const { paths, panel, settle } = setup([path]);
    await settle();
    expect(TestBed.inject(PanelNavigation).fullScreenPage()).toBe(axis === 'X');
    expect(panel.animations[0].getKeyframes()).toEqual([
      { offset: 0, transform: `translate${axis}(100%)` },
      { offset: 1, transform: 'translate(0)' },
    ]);
    paths.set([]);
    await settle();
    expect(panel.animations[1].getKeyframes()).toEqual([
      { offset: 0, transform: 'translate(0)' },
      { offset: 1, transform: `translate${axis}(100%)` },
    ]);
  });

  it.each([false, true])('retains both pages through rapid forward/back transitions (wide: %s)', async (wide) => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'animate');
    const running: { onfinish: (() => void) | null; cancel: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal('AnimationEffect', class {});
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      value: () => {
        const animation = { pause: vi.fn(), play: vi.fn(), cancel: vi.fn(), onfinish: null as (() => void) | null };
        running.push(animation);
        return animation;
      },
    });
    try {
      const { paths, fixture, settle } = setup(['/settings'], wide);
      await settle();
      const parent = fixture.nativeElement.querySelector('app-panel-page');
      paths.set(['/settings', '/settings/privacy']);
      await settle();
      const child = fixture.nativeElement.querySelectorAll('app-panel-page')[1];
      expect(parent.closest('.panel-layer').hidden).toBe(false);
      const navigation = TestBed.inject(PanelNavigation);
      navigation.backwards.set(true);
      paths.set(['/settings']);
      await settle();
      expect(running[0].cancel).toHaveBeenCalled();
      expect(fixture.nativeElement.querySelectorAll('app-panel-page')).toHaveLength(2);
      expect(child.closest('.panel-layer').style.zIndex).toBe('1');
      running[0].onfinish?.();
      running[1].onfinish?.();
      await settle();
      expect(fixture.nativeElement.querySelectorAll('app-panel-page')).toHaveLength(2);
      running.at(-2)!.onfinish?.();
      running.at(-1)!.onfinish?.();
      await Promise.resolve();
      await settle();
      expect(fixture.nativeElement.querySelectorAll('app-panel-page')).toHaveLength(1);
      expect(fixture.nativeElement.querySelector('app-panel-page')).toBe(parent);
      expect(parent.closest('.panel-layer').hidden).toBe(false);
      expect(parent.closest('.panel-layer').style.pointerEvents).toBe('');
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'animate', original);
      else delete (Element.prototype as { animate?: unknown }).animate;
    }
  });

  it('skips panel motion after a native history transition and restores normal entry afterwards', async () => {
    const { paths, fixture, panel, settle } = setup(['/settings', '/settings/privacy']);
    await settle();
    const navigation = TestBed.inject(PanelNavigation);
    navigation.nativeTransition.set(true);
    navigation.backwards.set(true);
    paths.set(['/settings']);
    await settle();
    expect(fixture.nativeElement.querySelectorAll('app-panel-page')).toHaveLength(1);
    expect(fixture.componentInstance['rendered']().leaving).toBeUndefined();
    paths.set([]);
    await settle();
    expect(panel.animations.at(-1)!.getDuration()).toBe(1);
    navigation.nativeTransition.set(false);
    paths.set(['/settings']);
    await settle();
    expect(panel.animations.at(-1)!.getDuration()).toBe(240);
  });

  it('goes back one page on Escape while other close actions close the panel flow', async () => {
    const { panel, back, close, settle } = setup(['/settings', '/settings/privacy']);
    await settle();
    expect(panel.canDismiss()?.(undefined, 'escape')).toBe(false);
    expect(back).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(panel.canDismiss()?.(undefined, 'backdrop')).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });

  it('finishes closing when Back arrives during the opening animation', async () => {
    const { paths, fixture, panel, media, settle } = setup(['/profile/2']);
    let finishOpening!: () => void;
    panel.opening = new Promise<void>((resolve) => (finishOpening = resolve));
    await Promise.resolve();
    paths.set([]);
    fixture.detectChanges();
    finishOpening();
    await settle();
    expect(panel.visible).toBe(false);
    expect(media.visible).toBe(false);
  });

  it.each([false, true])('fades media above an existing panel and retains the parent (wide: %s)', async (wide) => {
    const { paths, fixture, panel, media, settle } = setup(['/chats/chat/100/info'], wide);
    await settle();
    const parent = fixture.debugElement.query(By.directive(PanelPageStub));
    const panelElement = fixture.nativeElement.querySelector('ion-modal');
    expect(panelElement.classList.contains('panel-sidebar')).toBe(wide);
    paths.set(['/chats/chat/100/info', '/media']);
    await settle();
    expect(panel.visible).toBe(true);
    expect(media.visible).toBe(true);
    expect(fixture.debugElement.query(By.directive(PanelPageStub)).nativeElement).toBe(parent.nativeElement);
    expect((parent.componentInstance as PanelPageStub).active()).toBe(false);
    expect(parent.nativeElement.hidden).toBe(false);
    expect(panelElement.classList.contains('panel-sidebar')).toBe(wide);
    expect(media.animations[0].getDuration()).toBe(180);
    expect(media.animations[0].getKeyframes()).toEqual([
      { offset: 0, opacity: '0' },
      { offset: 1, opacity: '1' },
    ]);

    let finishClosing!: () => void;
    media.closing = new Promise<void>((resolve) => (finishClosing = resolve));
    paths.set(['/chats/chat/100/info']);
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.debugElement.queryAll(By.directive(PanelPageStub))).toHaveLength(2);
    expect(media.animations[1].getDuration()).toBe(180);
    expect(media.animations[1].getKeyframes()).toEqual([
      { offset: 0, opacity: '1' },
      { offset: 1, opacity: '0' },
    ]);
    finishClosing();
    await settle();
    expect(media.visible).toBe(false);
    expect(panel.visible).toBe(true);
    expect(fixture.debugElement.queryAll(By.directive(PanelPageStub))).toHaveLength(1);
    expect(fixture.debugElement.query(By.directive(PanelPageStub)).nativeElement).toBe(parent.nativeElement);
    expect((parent.componentInstance as PanelPageStub).active()).toBe(true);
  });

  it('opens media directly and routes its close action through browser history', async () => {
    const { paths, close, panel, media, settle } = setup(['/media']);
    await settle();
    expect(panel.visible).toBe(false);
    expect(media.visible).toBe(true);
    await media.dismiss();
    expect(close).toHaveBeenCalledOnce();
    expect(media.visible).toBe(true);
    paths.set([]);
    await settle();
    expect(media.visible).toBe(false);
    expect(media.animations).toHaveLength(2);
  });

  it('finishes closing when Back arrives during the media opening animation', async () => {
    const { paths, fixture, panel, media, settle } = setup(['/chats/chat/100/info']);
    await settle();
    let finishOpening!: () => void;
    media.opening = new Promise<void>((resolve) => (finishOpening = resolve));
    paths.set(['/chats/chat/100/info', '/media']);
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    paths.set(['/chats/chat/100/info']);
    fixture.detectChanges();
    finishOpening();
    await settle();
    expect(panel.visible).toBe(true);
    expect(media.visible).toBe(false);
  });

  it('keeps media content when Forward reopens it during the closing animation', async () => {
    const { paths, fixture, panel, media, settle } = setup(['/chats/chat/100/info', '/media']);
    await settle();
    const viewer = fixture.debugElement.queryAll(By.directive(PanelPageStub))[1].nativeElement;
    let finishClosing!: () => void;
    media.closing = new Promise<void>((resolve) => (finishClosing = resolve));
    paths.set(['/chats/chat/100/info']);
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    paths.set(['/chats/chat/100/info', '/media']);
    fixture.detectChanges();
    finishClosing();
    await settle();
    expect(panel.visible).toBe(true);
    expect(media.visible).toBe(true);
    expect(fixture.debugElement.queryAll(By.directive(PanelPageStub))[1].nativeElement).toBe(viewer);
    expect(media.animations).toHaveLength(3);
  });
});
