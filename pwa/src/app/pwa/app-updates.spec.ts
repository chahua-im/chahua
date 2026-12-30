import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { SwUpdate, type VersionEvent } from '@angular/service-worker';
import { AlertController } from '@ionic/angular';
import { firstValueFrom, Subject, timer } from 'rxjs';
import { vi } from 'vitest';
import { Connection } from '../api/connection';
import { MessageOutbox } from '../messages/message-outbox';
import { APP_UPDATES_ENABLED, AppUpdates, UpdateCheckResult } from './app-updates';

describe('AppUpdates', () => {
  let events: Subject<VersionEvent>;
  let worker: { isEnabled: boolean; versionUpdates: Subject<VersionEvent>; checkForUpdate: ReturnType<typeof vi.fn> };
  const connection = { browserOnline: signal(true), connected: signal(true), checkingConnection: signal(false) };
  beforeEach(() => {
    connection.browserOnline.set(true);
    connection.connected.set(true);
    connection.checkingConnection.set(false);
    events = new Subject();
    worker = { isEnabled: true, versionUpdates: events, checkForUpdate: vi.fn().mockResolvedValue(false) };
    TestBed.configureTestingModule({
      providers: [
        { provide: SwUpdate, useValue: worker },
        { provide: Connection, useValue: connection },
        { provide: MessageOutbox, useValue: { hasVolatileChanges: () => false } },
        { provide: APP_UPDATES_ENABLED, useValue: true },
      ],
    });
  });
  afterEach(() => {
    delete window.chahuaUpdates;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not send update requests to the development notification worker', async () => {
    TestBed.overrideProvider(APP_UPDATES_ENABLED, { useValue: false });
    const service = TestBed.inject(AppUpdates);
    expect(service.supported).toBe(false);
    expect(await service.check()).toBe(UpdateCheckResult.Unavailable);
    expect(worker.checkForUpdate).not.toHaveBeenCalled();
  });

  it('reports unavailable without a registered worker', async () => {
    worker.isEnabled = false;
    const service = TestBed.inject(AppUpdates);
    expect(await service.check()).toBe(UpdateCheckResult.Unavailable);
    expect(worker.checkForUpdate).not.toHaveBeenCalled();
  });

  it('checks the actual Angular worker and distinguishes current from downloaded updates', async () => {
    const service = TestBed.inject(AppUpdates);
    worker.checkForUpdate.mockImplementation(async () => {
      events.next({ type: 'NO_NEW_VERSION_DETECTED', version: { hash: 'current' } });
      return false;
    });
    expect(await service.check()).toBe(UpdateCheckResult.Current);
    worker.checkForUpdate.mockResolvedValue(true);
    expect(await service.check()).toBe(UpdateCheckResult.Updated);
    expect(service.available()).toBe(true);
    expect(service.checking()).toBe(false);
  });

  it('retains an already downloaded update even when the latest check has no new version', async () => {
    const service = TestBed.inject(AppUpdates);
    events.next({ type: 'VERSION_READY', currentVersion: { hash: 'old' }, latestVersion: { hash: 'new' } });
    expect(await service.check()).toBe(UpdateCheckResult.Updated);
  });

  it('waits for a background download instead of reporting current', async () => {
    const service = TestBed.inject(AppUpdates);
    events.next({ type: 'VERSION_DETECTED', version: { hash: 'new' } });
    worker.checkForUpdate.mockImplementation(async () => {
      events.next({ type: 'NO_NEW_VERSION_DETECTED', version: { hash: 'new' } });
      return false;
    });
    const check = service.check();
    let result: UpdateCheckResult | undefined;
    void check.then((value) => (result = value));
    await firstValueFrom(timer(0));
    expect(result).toBeUndefined();
    expect(service.checking()).toBe(true);
    events.next({ type: 'VERSION_READY', currentVersion: { hash: 'old' }, latestVersion: { hash: 'new' } });
    expect(await check).toBe(UpdateCheckResult.Updated);
  });

  it('does not report current when the worker fails to download the update', async () => {
    const service = TestBed.inject(AppUpdates);
    worker.checkForUpdate.mockImplementation(async () => {
      events.next({ type: 'VERSION_DETECTED', version: { hash: 'new' } });
      events.next({ type: 'VERSION_INSTALLATION_FAILED', version: { hash: 'new' }, error: 'download failed' });
      return false;
    });
    expect(await service.check()).toBe(UpdateCheckResult.Failed);
  });

  it('reports a background download failure and allows a successful retry', async () => {
    const service = TestBed.inject(AppUpdates);
    events.next({ type: 'VERSION_DETECTED', version: { hash: 'new' } });
    const check = service.check();
    await firstValueFrom(timer(0));
    events.next({ type: 'VERSION_INSTALLATION_FAILED', version: { hash: 'new' }, error: 'download failed' });
    expect(await check).toBe(UpdateCheckResult.Failed);
    worker.checkForUpdate.mockImplementation(async () => {
      events.next({ type: 'VERSION_DETECTED', version: { hash: 'new' } });
      events.next({ type: 'VERSION_READY', currentVersion: { hash: 'old' }, latestVersion: { hash: 'new' } });
      return true;
    });
    expect(await service.check()).toBe(UpdateCheckResult.Updated);
  });

  it('times out a stalled background download without losing a later ready update', async () => {
    vi.useFakeTimers();
    const service = TestBed.inject(AppUpdates);
    events.next({ type: 'VERSION_DETECTED', version: { hash: 'new' } });
    const check = service.check();
    await vi.advanceTimersByTimeAsync(15000);
    expect(await check).toBe(UpdateCheckResult.Failed);
    expect(service.checking()).toBe(false);
    events.next({ type: 'VERSION_READY', currentVersion: { hash: 'old' }, latestVersion: { hash: 'new' } });
    expect(service.available()).toBe(true);
  });

  it('does not report current when an offline worker returns false without checking a version', async () => {
    const service = TestBed.inject(AppUpdates);
    expect(await service.check()).toBe(UpdateCheckResult.Failed);
  });

  it('recovers readiness received by the early listener after service construction', async () => {
    window.chahuaUpdates = {};
    const service = TestBed.inject(AppUpdates);
    window.chahuaUpdates.latestVersion = 'new';
    expect(await service.check()).toBe(UpdateCheckResult.Updated);
    expect(service.available()).toBe(true);
  });

  it('remembers an early update and offers each version once while the app is interactive', () => {
    window.chahuaUpdates = { latestVersion: 'new' };
    const service = TestBed.inject(AppUpdates);
    service.setInteractive(false);
    expect(window.chahuaUpdates.reloadOnResume).toBeUndefined();
    expect(service.available()).toBe(true);
    expect(service.promptOpen()).toBe(false);
    service.setInteractive(true);
    expect(window.chahuaUpdates.reloadOnResume).toBeDefined();
    expect(service.promptOpen()).toBe(true);
    service.dismiss();
    service.setInteractive(false);
    service.setInteractive(true);
    events.next({ type: 'VERSION_READY', currentVersion: { hash: 'old' }, latestVersion: { hash: 'new' } });
    expect(service.promptOpen()).toBe(false);
    expect(service.available()).toBe(true);
    events.next({ type: 'VERSION_READY', currentVersion: { hash: 'old' }, latestVersion: { hash: 'newer' } });
    expect(service.promptOpen()).toBe(true);
    service.setInteractive(false);
    expect(service.promptOpen()).toBe(false);
    expect(service.available()).toBe(true);
  });

  it('still applies a deferred version on a connected resume after leaving the chat UI', async () => {
    const reload = vi.fn();
    vi.stubGlobal('window', { location: { reload }, chahuaUpdates: {} });
    const service = TestBed.inject(AppUpdates);
    service.setInteractive(true);
    events.next({ type: 'VERSION_READY', currentVersion: { hash: 'old' }, latestVersion: { hash: 'new' } });
    service.dismiss();
    service.setInteractive(false);
    expect(reload).not.toHaveBeenCalled();
    await window.chahuaUpdates!.reloadOnResume!();
    expect(reload).toHaveBeenCalledOnce();
    expect(worker.checkForUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['offline', connection.browserOnline],
    ['reconnecting', connection.connected],
    ['checking the connection', connection.checkingConnection],
  ] as const)('defers a ready update while %s until the next connected resume', async (_, state) => {
    const reload = vi.fn();
    vi.stubGlobal('window', { location: { reload }, chahuaUpdates: { latestVersion: 'new' } });
    const service = TestBed.inject(AppUpdates);
    service.setInteractive(true);
    service.dismiss();
    const resume = window.chahuaUpdates!.reloadOnResume!;
    const healthy = state();
    state.set(!healthy);
    await resume();
    expect(service.available()).toBe(true);
    expect(service.promptOpen()).toBe(false);
    state.set(healthy);
    TestBed.tick();
    expect(reload).not.toHaveBeenCalled();
    await resume();
    expect(reload).toHaveBeenCalledOnce();
    expect(worker.checkForUpdate).not.toHaveBeenCalled();
  });

  it('shares a pending check and restores loading state after a failed request', async () => {
    worker.checkForUpdate.mockRejectedValue(new Error('offline'));
    const service = TestBed.inject(AppUpdates);
    const check = service.check();
    expect(service.check()).toBe(check);
    expect(await check).toBe(UpdateCheckResult.Failed);
    expect(service.checking()).toBe(false);
    expect(worker.checkForUpdate).toHaveBeenCalledOnce();
  });

  it('times out instead of leaving a permanently spinning check', async () => {
    vi.useFakeTimers();
    worker.checkForUpdate.mockReturnValue(new Promise(() => {}));
    const service = TestBed.inject(AppUpdates);
    const check = service.check();
    await vi.advanceTimersByTimeAsync(15000);
    expect(await check).toBe(UpdateCheckResult.Failed);
    expect(service.checking()).toBe(false);
  });

  it('allows a manual reload even when disconnected', () => {
    connection.connected.set(false);
    const reload = vi.fn();
    vi.stubGlobal('window', { location: { reload } });
    const install = TestBed.inject(AppUpdates).reload;
    install();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('shares the outbox warning on resume and allows cancelling until the next resume', async () => {
    const reload = vi.fn();
    vi.stubGlobal('window', { location: { reload }, chahuaUpdates: { latestVersion: 'new' } });
    const present = vi.fn();
    const create = vi.fn().mockResolvedValue({ present, onDidDismiss: async () => ({ role: 'cancel' }) });
    const confirmed = vi.fn();
    TestBed.overrideProvider(MessageOutbox, {
      useValue: { hasVolatileChanges: () => true, reloadAfterConfirmation: confirmed },
    });
    TestBed.configureTestingModule({ providers: [{ provide: AlertController, useValue: { create } }] });
    const service = TestBed.inject(AppUpdates);
    service.setInteractive(true);
    expect(service.promptOpen()).toBe(true);
    const resume = window.chahuaUpdates!.reloadOnResume!;
    await Promise.all([resume(), service.reload(), resume()]);
    expect(present).toHaveBeenCalledOnce();
    expect(service.promptOpen()).toBe(false);
    expect(service.available()).toBe(true);
    expect(confirmed).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    create.mockResolvedValueOnce({ present, onDidDismiss: async () => ({ role: 'destructive' }) });
    await resume();
    expect(confirmed).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
  });
});
