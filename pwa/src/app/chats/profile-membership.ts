import { computed, DestroyRef, effect, inject, linkedSignal, untracked, type Signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RpcError, RpcErrorCode } from '../api/rpc-error';
import {
  GroupKind,
  GroupRole,
  type MemberResponse,
  type MemberSummary,
  type SnowflakeID,
} from '../../generated/models';
import { RpcApi } from '../../generated/rpc-api';
import { Connection, ResyncReason } from '../api/connection';
import { SessionStore } from '../session/session-store';
import { ChatStore } from './chat-store';
import { ManagedGroups } from './managed-groups';

export function profileMembership(groupId: Signal<SnowflakeID | undefined>, user: Signal<MemberSummary | undefined>) {
  const store = inject(ChatStore);
  const managed = inject(ManagedGroups);
  const api = inject(RpcApi);
  const session = inject(SessionStore);
  const destroy = inject(DestroyRef);
  const group = computed(() => {
    const id = groupId();
    return id == null ? undefined : store.get(id);
  });
  const admin = computed(() => {
    const chat = group();
    if (!chat || (chat.kind === GroupKind.group && chat.myRole == null)) {
      const id = groupId();
      return id != null && managed.has(id) ? undefined : false;
    }
    return chat.kind === GroupKind.group && chat.myRole === GroupRole.admin;
  });
  const accountId = computed(() => session.user()?.uid);
  const userId = computed(() => user()?.uid);
  const accessible = computed(() => {
    const id = groupId();
    return id != null && store.isAccessible(id);
  });
  const scope = computed(() => {
    const chatId = groupId();
    const uid = userId();
    const account = accountId();
    if (chatId == null || uid == null || account == null || uid === account || !accessible() || admin() === false)
      return;
    return { chatId, uid, account, admin: admin() };
  });
  // Undefined while checking a direct link, null when the action is unavailable.
  const member = linkedSignal<MemberResponse | null | undefined>(() => (scope() ? undefined : null));
  let version = 0;
  async function refresh() {
    const target = scope();
    if (!target) return;
    const current = ++version;
    const valid = () => !destroy.destroyed && current === version && target === scope();
    try {
      await store.ensureDetails(target.chatId);
      if (!valid()) return;
      if (!target.admin) {
        member.set(null);
        return;
      }
      // The exclusive UID cursor is ordered ascending. A different first row means the user left.
      const page = await firstValueFrom(
        api.groups
          .listMembers({
            chatId: target.chatId,
            after: target.uid - 1,
            limit: 1,
          })
          .pipe(takeUntilDestroyed(destroy)),
      );
      if (!valid()) return;
      if (!page.canManageMembers) managed.remove(target.chatId);
      member.set(page.canManageMembers && page.members[0]?.uid === target.uid ? page.members[0] : null);
    } catch (error) {
      if (!valid()) return;
      const denied =
        error instanceof RpcError && (error.code === RpcErrorCode.Forbidden || error.code === RpcErrorCode.NotFound);
      if (denied) managed.remove(target.chatId);
      if (!member() || denied) member.set(null);
    }
  }
  effect((onCleanup) => {
    const target = scope();
    if (!target) return;
    untracked(() => void refresh());
    const subscription = store.memberChanges$.subscribe(({ chatId, uid, state }) => {
      if (target !== scope() || chatId !== target.chatId || uid !== target.uid) return;
      ++version;
      if (!state) member.set(null);
      else if (member()) member.update((row) => ({ ...row!, ...state }));
      else void refresh();
    });
    onCleanup(() => subscription.unsubscribe());
  });
  inject(Connection)
    .resync$.pipe(takeUntilDestroyed())
    .subscribe((reason) => {
      if (reason !== ResyncReason.Foreground) void refresh();
    });
  return { member: member.asReadonly(), group, refresh };
}
