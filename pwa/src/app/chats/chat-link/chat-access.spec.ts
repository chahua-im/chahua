import { Location } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, ResolveStart, Router, UrlSerializer, withRouterConfig } from '@angular/router';
import { filter, firstValueFrom } from 'rxjs';
import { GroupRole } from '../../../generated/models';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { testChat, testUser, wireChat } from '../../api/testing';
import { routes } from '../../app.routes';
import { PanelUrlSerializer } from '../../navigation/panel-url';
import { SessionStore } from '../../session/session-store';
import { ChatStore } from '../chat-store';
import { ChatUnavailablePage } from './chat-unavailable.page';

const chat = '/chats/chat/' + wireChat.id;
const params = { chatId: wireChat.id };

describe('Chat link access', () => {
  let router: Router;
  let peer: RpcTestPeer;
  let session: SessionStore;
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes, withRouterConfig({ canceledNavigationResolution: 'computed' })),
        { provide: UrlSerializer, useClass: PanelUrlSerializer },
        provideLocationMocks(),
        provideRpcTesting(),
      ],
    });
    router = TestBed.inject(Router);
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    session = TestBed.inject(SessionStore);
    session.user.set(testUser);
    TestBed.tick();
  });

  afterEach(() => peer.verify());

  it.each([
    '',
    '/thread/123',
    '/pins',
    '/thread/123/pins',
    '/active-threads',
    '/message/123/forwarded',
    '?info',
    '/info',
  ])('replaces a denied initial URL with a persistent page and drops panel parameters (%s)', async (suffix) => {
    const navigation = router.navigateByUrl(chat + suffix);
    (await peer.expectAsync('groups.get', params)).error(RpcErrorCode.Forbidden);
    expect(await navigation).toBe(true);
    expect(router.url).toBe('/chats/unavailable');
    expect(router.routerState.snapshot.root.firstChild?.component).toBe(ChatUnavailablePage);
    expect(router.lastSuccessfulNavigation()?.extras.replaceUrl).toBe(true);
  });

  it('waits for login and explains an unavailable chat with a way back to the list', async () => {
    session.user.set(undefined);
    TestBed.tick();
    const resolving = firstValueFrom(router.events.pipe(filter((event) => event instanceof ResolveStart)));
    const navigation = router.navigateByUrl(chat);
    await resolving;
    TestBed.tick();
    peer.expectNone('groups.get');
    session.user.set(testUser);
    TestBed.tick();
    (await peer.expectAsync('groups.get', params)).error(RpcErrorCode.NotFound);
    await navigation;
    expect(router.url).toBe('/chats/unavailable');
    const fixture = TestBed.createComponent(ChatUnavailablePage);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('无法打开聊天');
    expect(fixture.nativeElement.querySelector('p').textContent.trim()).toBe(
      '你可能尚未加入该聊天，或该聊天已不存在。',
    );
    const replace = vi.spyOn(TestBed.inject(Location), 'replaceState');
    fixture.nativeElement.querySelector('ion-button').click();
    await fixture.whenStable();
    expect(router.url).toBe('/chats');
    expect(replace).toHaveBeenCalledWith('/chats', '', expect.anything());
  });

  it('reuses a successful check in the conversation and subsequent panel navigation', async () => {
    const navigation = router.navigateByUrl(chat);
    (await peer.expectAsync('groups.get', params)).flush({ ...wireChat, myRole: GroupRole.member });
    await navigation;
    expect(router.url).toBe(chat);
    await TestBed.inject(ChatStore).ensureDetails(testChat.id);
    await router.navigateByUrl(chat + '?info');
    expect(router.url).toBe(chat + '?info');
    peer.expectNone('groups.get');
  });

  it('opens a listed chat without a preliminary details request', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.acceptChats([testChat], chats.snapshot());
    await router.navigateByUrl(chat);
    expect(router.url).toBe(chat);
    peer.expectNone('groups.get');
  });

  it('leaves transient errors to the conversation retry flow', async () => {
    const navigation = router.navigateByUrl(chat);
    (await peer.expectAsync('groups.get', params)).error(RpcErrorCode.Unavailable);
    await navigation;
    expect(router.url).toBe(chat);
  });

  it('ignores delayed denials after navigating away', async () => {
    const navigation = router.navigateByUrl(chat);
    const request = await peer.expectAsync('groups.get', params);
    await router.navigateByUrl('/chats');
    request.error(RpcErrorCode.Forbidden);
    expect(await navigation).toBe(false);
    expect(router.url).toBe('/chats');
  });

  it('rechecks the destination under the new account and ignores the old denial', async () => {
    const navigation = router.navigateByUrl(chat);
    const old = await peer.expectAsync('groups.get', params);
    session.user.set({ ...testUser, uid: 2 });
    TestBed.tick();
    old.error(RpcErrorCode.Forbidden);
    (await peer.expectAsync('groups.get', params)).flush({ ...wireChat, myRole: GroupRole.member });
    await navigation;
    expect(router.url).toBe(chat);
  });
});
