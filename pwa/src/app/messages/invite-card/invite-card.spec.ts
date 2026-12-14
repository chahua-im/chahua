import { TestBed } from '@angular/core/testing';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { wireChat } from '../../api/testing';
import { InviteCard } from './invite-card';

describe('InviteCard availability', () => {
  let peer: RpcTestPeer;
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRpcTesting()] });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => peer.verify());

  function card() {
    const fixture = TestBed.createComponent(InviteCard);
    fixture.componentRef.setInput('code', 'old-code');
    fixture.detectChanges();
    return fixture;
  }

  it.each([
    [RpcErrorCode.BadRequest, '邀请不存在'],
    [RpcErrorCode.NotFound, '邀请不存在'],
    [RpcErrorCode.Gone, '邀请已过期'],
  ])('shows the server-confirmed availability instead of a loading failure (%s)', (code, message) => {
    const fixture = card();
    peer.expect('invites.getCard', { inviteCode: 'old-code' }).error(code);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(message);
    expect(fixture.nativeElement.textContent).not.toContain('邀请加载失败');
    expect(fixture.nativeElement.querySelector('ion-spinner')).toBeNull();
  });

  it('keeps service failures distinct from an invalid invite', () => {
    const fixture = card();
    peer.expect('invites.getCard').error(RpcErrorCode.Unavailable);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('邀请加载失败');
    expect(fixture.nativeElement.textContent).not.toContain('邀请已过期');
  });

  it('shows the invitation heading, group name and description', () => {
    const fixture = card();
    peer.expect('invites.getCard').flush({ name: wireChat.name, description: '一起聊聊茶' });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('strong').textContent.trim()).toBe(wireChat.name);
    expect(fixture.nativeElement.querySelector('small').textContent.trim()).toBe('一起聊聊茶');
    expect(fixture.nativeElement.querySelector('ion-card-subtitle').textContent.trim()).toBe('群聊邀请');
  });

  it('shares a pending lookup but checks availability again after it completes', () => {
    const first = card();
    const second = card();
    const request = peer.expect('invites.getCard');
    peer.expectNone('invites.getCard');
    first.destroy();
    request.flush({ name: wireChat.name });
    second.detectChanges();
    expect(second.nativeElement.textContent).toContain(wireChat.name);
    const reopened = card();
    peer.expect('invites.getCard').error(RpcErrorCode.Gone);
    reopened.detectChanges();
    expect(reopened.nativeElement.textContent).toContain('邀请已过期');
  });

  it('hides group details after expiry', () => {
    const fixture = card();
    peer.expect('invites.getCard').flush({
      name: wireChat.name,
      expiresAt: '2020-01-01T00:00:00Z',
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('strong').textContent.trim()).toBe('邀请已过期');
    expect(fixture.nativeElement.querySelector('small')).toBeNull();
  });

  it('ignores a late unavailable response for a different invite', () => {
    const fixture = card();
    const old = peer.expect('invites.getCard');
    fixture.componentRef.setInput('code', 'new-code');
    fixture.detectChanges();
    peer.expect('invites.getCard', { inviteCode: 'new-code' }).flush({
      name: wireChat.name,
    });
    old.error(RpcErrorCode.Gone);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(wireChat.name);
    expect(fixture.nativeElement.textContent).not.toContain('邀请已过期');
    expect(fixture.componentInstance['issue']()).toBeUndefined();
  });
});
