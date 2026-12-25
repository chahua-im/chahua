import { computed, DestroyRef, effect, inject, linkedSignal, untracked, type Signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { GroupRole, type MemberResponse, type SnowflakeID } from '../../generated/models';
import type { ProfileGroupMembership, UserProfileResponse } from '../../generated/rpc-models';
import { RpcApi } from '../../generated/rpc-api';
import { Connection, ResyncReason } from '../api/connection';
import { SessionStore } from '../session/session-store';
import { ChatStore, isGroupReadDenial } from './chat-store';
import { ManagedGroups } from './managed-groups';

enum MembershipCheck {
  Ready,
  Loading,
  Failed,
}

export function profileMembership(
  groupId: Signal<SnowflakeID | undefined>,
  profile: Signal<UserProfileResponse | undefined>,
  readVersion: Signal<number | undefined>,
  membershipPending: Signal<boolean>,
  active: Signal<boolean>,
) {
  const store = inject(ChatStore);
  const api = inject(RpcApi);
  const managed = inject(ManagedGroups);
  const session = inject(SessionStore);
  const destroy = inject(DestroyRef);
  const accountId = computed(() => session.user()?.uid);
  const scope = computed(() => {
    const chatId = groupId();
    if (chatId == null) return;
    const user = profile();
    const account = accountId();
    if (!user || account == null) return;
    const version = readVersion() ?? store.snapshot();
    // The request may predate both this panel and its event subscription.
    const changes = untracked(() => store.profileGroupChanges(chatId, user.uid, version));
    const recheck =
      membershipPending() ||
      changes.memberChanged ||
      (changes.roleChanged && changes.role === GroupRole.admin && !user.groupMembership?.management);
    return { chatId, uid: user.uid, account, user, version, changes, recheck };
  });
  const snapshot = linkedSignal({
    source: scope,
    computation: (target) => ({
      data: target?.changes.memberChanged ? undefined : target?.user.groupMembership,
      version: target?.version ?? 0,
      check: target?.recheck ? MembershipCheck.Loading : MembershipCheck.Ready,
    }),
  });
  const accepted = computed(() => {
    const target = scope();
    const value = snapshot();
    if (target && store.acceptsSnapshot(target.chatId, value.version)) return value;
    return undefined;
  });
  const data = computed(() => accepted()?.data);
  const check = computed(() => accepted()?.check ?? MembershipCheck.Ready);
  const loadingSource = computed(() => !data() && check() === MembershipCheck.Loading);
  const checkFailed = computed(() => check() === MembershipCheck.Failed);
  const changes = computed(() => {
    const target = scope();
    if (target) return store.profileGroupChanges(target.chatId, target.uid, snapshot().version);
    return undefined;
  });
  // Unrelated group events must not replace the member being confirmed in an alert.
  const managementRevoked = computed(() => {
    const change = changes();
    return change?.roleChanged && change.role !== GroupRole.admin;
  });
  // Keep a direct link pending until the initial membership is authoritative.
  const member = computed<MemberResponse | null | undefined>(() => {
    const target = scope();
    if (!target || target.account === target.uid || managementRevoked()) return null;
    if (check() !== MembershipCheck.Ready) return undefined;
    const membership = data();
    const permission = membership?.management;
    if (!permission) return null;
    const { uid, username, gender, avatarUrl, userGroup } = target.user;
    return {
      uid,
      username,
      gender,
      avatarUrl,
      userGroup,
      joinedAt: membership.joinedAt,
      role: permission.role,
      speakingMode: permission.speakingMode,
    };
  });
  const groupSpeakingMode = computed(() => changes()?.speakingMode ?? data()?.management?.groupSpeakingMode);
  const source = computed(() => {
    const membership = data();
    if (!membership) return;
    return { name: membership.name, joinedAt: membership.joinedAt, manage: !!member() };
  });

  // A cached forum profile has no membership snapshot. Only read the two membership rows.
  let pending: { target: NonNullable<ReturnType<typeof scope>> } | undefined;
  let deferred: ReturnType<typeof scope>;
  async function refresh() {
    const target = scope();
    if (!target || pending?.target === target || !store.isAccessible(target.chatId)) return;
    if (!active()) {
      deferred = target;
      return;
    }
    deferred = undefined;
    if (checkFailed()) snapshot.update((value) => ({ ...value, check: MembershipCheck.Loading }));
    const request = { target };
    pending = request;
    const version = store.snapshot();
    const valid = () =>
      !destroy.destroyed && pending === request && scope() === target && store.acceptsSnapshot(target.chatId, version);
    try {
      const result = await firstValueFrom(
        api.users.getGroupMembership({ groupId: target.chatId, uid: target.uid }).pipe(takeUntilDestroyed(destroy)),
      );
      if (valid()) snapshot.set({ data: result.groupMembership, version, check: MembershipCheck.Ready });
    } catch (error) {
      if (valid()) {
        store.acceptGroupReadError(target.chatId, version, error);
        if (snapshot().check === MembershipCheck.Loading)
          snapshot.update((value) => ({
            ...value,
            check: isGroupReadDenial(error) ? MembershipCheck.Ready : MembershipCheck.Failed,
          }));
      }
    } finally {
      if (pending === request) pending = undefined;
    }
  }

  effect(() => {
    const target = scope();
    const membership = data();
    // A missing membership could mean the target left. Only an explicit shared
    // membership without management proves the viewer is a regular member.
    if (!target || !membership || target.uid === target.account || membership.management) return;
    const version = snapshot().version;
    untracked(() => {
      if (managed.has(target.chatId) || store.get(target.chatId)?.myRole === GroupRole.admin)
        store.acceptManagementDenial(target.chatId, version, GroupRole.member);
    });
  });
  effect(() => {
    if (scope()?.recheck) untracked(() => void refresh());
  });
  effect(() => {
    if (active() && deferred && deferred === scope()) untracked(() => void refresh());
  });
  store.memberChanges$.pipe(takeUntilDestroyed()).subscribe(({ chatId, uid, state }) => {
    const target = scope();
    if (!target || chatId !== target.chatId) return;
    if (uid === target.account && uid !== target.uid) {
      if (state?.role === GroupRole.admin) {
        if (!member()) void refresh();
      } else {
        // Re-promotion must not restore a snapshot from the previous term.
        pending = undefined;
        snapshot.update((value) => ({
          ...value,
          check: MembershipCheck.Ready,
          data: value.data && { ...value.data, management: undefined },
        }));
      }
      return;
    }
    if (uid !== target.uid) return;
    pending = undefined;
    if (!state) {
      deferred = undefined;
      snapshot.set({ data: undefined, version: store.snapshot(), check: MembershipCheck.Ready });
      return;
    }
    if (check() !== MembershipCheck.Ready) {
      void refresh();
      return;
    }
    const current = data();
    if (!current?.management) return;
    const updated: ProfileGroupMembership = { ...current, management: { ...current.management, ...state } };
    snapshot.update((value) => ({ ...value, data: updated }));
  });
  inject(Connection)
    .resync$.pipe(takeUntilDestroyed())
    .subscribe((reason) => {
      if (reason !== ResyncReason.Connected) return;
      if (!active()) pending = undefined;
      void refresh();
    });
  return { member, source, groupSpeakingMode, refresh, loadingSource, checkFailed };
}
