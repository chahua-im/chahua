import { TestBed } from '@angular/core/testing';
import { TranslocoService } from '@jsverse/transloco';
import { Subject } from 'rxjs';
import { Preferences } from '../settings/preferences';
import { Localization } from './localization';

describe('Localization requests', () => {
  let english: Subject<object>;
  let traditional: Subject<object>;
  const setLocale = vi.fn();
  const setActiveLang = vi.fn();
  beforeEach(() => {
    english = new Subject();
    traditional = new Subject();
    vi.clearAllMocks();
    TestBed.configureTestingModule({
      providers: [
        { provide: Preferences, useValue: { setLocale, selectedLocale: () => 'zh-TW' } },
        {
          provide: TranslocoService,
          useValue: {
            getActiveLang: () => 'zh-CN',
            setActiveLang,
            load: (locale: string) => (locale === 'en' ? english : traditional),
          },
        },
      ],
    });
  });

  it('keeps the current language and preference when a catalog fails', async () => {
    const service = TestBed.inject(Localization);
    const pending = service.setLocale('en');
    const rejection = expect(pending).rejects.toThrow('offline');
    english.error(new Error('offline'));
    await rejection;
    expect(service.locale()).toBe('zh-CN');
    expect(setLocale).not.toHaveBeenCalled();
    expect(setActiveLang).not.toHaveBeenCalled();
  });

  it('does not let a delayed previous selection override the latest language', async () => {
    const service = TestBed.inject(Localization);
    const first = service.setLocale('en');
    const last = service.setLocale('zh-TW');
    traditional.next({});
    expect(await last).toBe(true);
    english.next({});
    expect(await first).toBe(false);
    expect(service.locale()).toBe('zh-TW');
    expect(setLocale).toHaveBeenCalledExactlyOnceWith('zh-TW');
  });

  it('loads the fallback catalog before completing startup', async () => {
    const service = TestBed.inject(Localization);
    const pending = service.initialize();
    traditional.error(new Error('catalog unavailable'));
    await Promise.resolve();
    await Promise.resolve();
    expect(setActiveLang).not.toHaveBeenCalled();
    english.next({});
    await pending;
    expect(setActiveLang).toHaveBeenCalledExactlyOnceWith('en');
  });

  it('does not write a tab’s startup preference back after its catalog finishes loading', async () => {
    const service = TestBed.inject(Localization);
    const pending = service.initialize();
    traditional.next({});
    await pending;
    expect(service.locale()).toBe('zh-TW');
    expect(setLocale).not.toHaveBeenCalled();
  });

  it('rejects startup if no catalog can load so the HTML recovery screen remains visible', async () => {
    const service = TestBed.inject(Localization);
    const pending = service.initialize();
    const rejection = expect(pending).rejects.toThrow('fallback unavailable');
    traditional.error(new Error('catalog unavailable'));
    await Promise.resolve();
    await Promise.resolve();
    english.error(new Error('fallback unavailable'));
    await rejection;
    expect(setActiveLang).not.toHaveBeenCalled();
  });
});
