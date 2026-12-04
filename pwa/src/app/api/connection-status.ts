import { computed, effect, inject, InjectionToken, signal, type Signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { fromEvent, map, merge } from 'rxjs';
import { Connection } from './connection';

export const BROWSER_ONLINE = new InjectionToken<Signal<boolean>>('Browser online', {
  providedIn: 'root',
  factory: () =>
    toSignal(merge(fromEvent(window, 'online'), fromEvent(window, 'offline')).pipe(map(() => navigator.onLine)), {
      initialValue: navigator.onLine,
    }),
});

export function connectionStatus(
  catchingUp: () => boolean,
  syncLabel: 'connection.syncingList' | 'connection.syncingMessages',
  showConnection = () => true,
) {
  const online = inject(BROWSER_ONLINE);
  const connection = inject(Connection);
  const syncing = computed(() => online() && connection.connected() && catchingUp());
  const slow = signal(false);
  effect((onCleanup) => {
    slow.set(false);
    if (syncing()) {
      const timer = setTimeout(() => slow.set(true), 500);
      onCleanup(() => clearTimeout(timer));
    }
  });
  return computed(() => {
    if (!online()) return showConnection() ? 'connection.offline' : undefined;
    if (syncing() && slow()) return syncLabel;
    if (showConnection() && (!connection.connected() || syncing())) return 'connection.reconnecting';
    return undefined;
  });
}
