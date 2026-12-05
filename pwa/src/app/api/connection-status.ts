import { computed, effect, inject, signal } from '@angular/core';
import { RpcConnectionFailure, RpcConnectionState } from './rpc-transport';
import { Connection } from './connection';

const stoppedStatus = {
  [RpcConnectionFailure.Failed]: 'connection.failed',
  [RpcConnectionFailure.Incompatible]: 'connection.incompatible',
  [RpcConnectionFailure.HandshakeRejected]: 'connection.handshakeRejected',
} as const;

function afterDelay<T>(context: () => T | undefined) {
  const current = computed(context);
  const elapsed = signal<T | undefined>(undefined);
  effect((onCleanup) => {
    const key = current();
    elapsed.set(undefined);
    if (key == null) return;
    const timer = setTimeout(() => elapsed.set(key), 500);
    onCleanup(() => clearTimeout(timer));
  });
  return computed(() => current() != null && current() === elapsed());
}

export function connectionStatus<T>(
  catchingUp: () => T | undefined,
  syncLabel: 'connection.syncingList' | 'connection.syncingMessages',
  showConnection = () => true,
) {
  const connection = inject(Connection);
  const checking = afterDelay(() => (showConnection() && connection.checkingConnection() ? true : undefined));
  const syncing = afterDelay(() => (connection.connected() ? catchingUp() : undefined));
  return computed(() => {
    if (!connection.connected()) {
      if (!showConnection()) return undefined;
      const failure = connection.failure();
      if (failure != null) return stoppedStatus[failure];
      if (connection.state() !== RpcConnectionState.Reconnecting) return undefined;
      return connection.browserOnline() ? 'connection.reconnecting' : 'connection.offline';
    }
    if (checking()) return 'connection.checking';
    return syncing() ? syncLabel : undefined;
  });
}
