import { computed, DestroyRef, effect, inject, linkedSignal, untracked, type Signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { GroupRole, type MemberResponse, type SnowflakeID } from '../../generated/models';
import type { CommonGroup, ProfileGroupMembership } from '../../generated/rpc-models';
import { RpcApi } from '../../generated/rpc-api';
import { Connection, ResyncReason } from '../api/connection';
import { SessionStore } from '../session/session-store';
import { ChatStore, isGroupReadDenial, type UserProfile } from './chat-store';
import { ManagedGroups } from './managed-groups';

enum MembershipCheck {
  Ready,
  Loading,
  Failed,
}

export function profileMembership(
  groupId: Signal<SnowflakeID | undefined>,
  profile: Signal<UserProfile | undefined>,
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
    const user = profile();
    const account = accountId();
    if (!user || account == null || (chatId == null && user.uid === account)) return;
    const version = readVersion() ?? store.snapshot();
    // The request may predate both this panel and its event subscription.
    const changes = chatId == null ? undefined : untracked(() => store.profileGroupChanges(chatId, user.uid, version));
    const stale = store.membershipChangedSince(user.uid, version);
    const recheck =
      membershipPending() ||
      stale ||
      changes?.memberChanged ||
      (changes?.roleChanged && changes.role === GroupRole.admin && !user.groupMembership?.management);
    return { chatId, uid: user.uid, account, user, version, changes, recheck, stale };
  });
  const common = linkedSignal({
    source: scope,
    computation: (target) => ({
      count: target?.stale ? undefined : target?.user.commonGroupCount,
      version: target?.version ?? 0,
    }),
  });
  const commonCount = computed(() => common().count);
  const snapshot = linkedSignal({
    source: scope,
    computation: (target) => ({
      data: target?.changes?.memberChanged || target?.stale ? undefined : target?.user.groupMembership,
      version: target?.version ?? 0,
      check: target?.recheck ? MembershipCheck.Loading : MembershipCheck.Ready,
    }),
  });
  const accepted = computed(() => {
    const target = scope();
    const value = snapshot();
    if (target && (target.chatId == null || store.acceptsSnapshot(target.chatId, value.version))) return value;
    return undefined;
  });
  const data = computed(() => accepted()?.data);
  const check = computed(() => accepted()?.check ?? MembershipCheck.Ready);
  const loadingSource = computed(() => groupId() != null && !data() && check() === MembershipCheck.Loading);
  const loadingCount = computed(() => commonCount() == null && snapshot().check === MembershipCheck.Loading);
  const checkFailed = computed(() => check() === MembershipCheck.Failed);
  const changes = computed(() => {
    const target = scope();
    if (target?.chatId != null) return store.profileGroupChanges(target.chatId, target.uid, snapshot().version);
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
    if (target?.chatId == null || target.account === target.uid || managementRevoked()) return null;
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

  // A cached forum profile needs only the count and, for a group link, the source membership.
  let pending: { target: NonNullable<ReturnType<typeof scope>> } | undefined;
  let deferred: ReturnType<typeof scope>;
  function acceptGroups({ groups, version }: { groups: CommonGroup[]; version: number }) {
    if (version < common().version) return;
    common.set({ count: groups.length, version });
    const chatId = groupId();
    // A complete list can reveal a departure even when group announcements are hidden.
    if (chatId != null && !groups.some((group) => group.id === chatId)) {
      snapshot.set({ data: undefined, version, check: MembershipCheck.Ready });
    }
  }
  async function refresh() {
    const target = scope();
    if (!target || pending?.target === target) return;
    if (!active()) {
      deferred = target;
      return;
    }
    deferred = undefined;
    if (checkFailed()) snapshot.update((value) => ({ ...value, check: MembershipCheck.Loading }));
    const request = { target };
    pending = request;
    const version = store.snapshot();
    const valid = () => !destroy.destroyed && pending === request && scope() === target;
    try {
      const result = await firstValueFrom(
        api.users.getGroupMembership({ groupId: target.chatId, uid: target.uid }).pipe(takeUntilDestroyed(destroy)),
      );
      if (valid()) {
        if (version >= common().version) common.set({ count: result.commonGroupCount, version });
        if (version >= snapshot().version)
          snapshot.set({ data: result.groupMembership, version, check: MembershipCheck.Ready });
      }
    } catch (error) {
      if (valid()) {
        if (target.chatId != null) store.acceptGroupReadError(target.chatId, version, error);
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
    if (target?.chatId == null || !membership || target.uid === target.account || membership.management) return;
    const chatId = target.chatId;
    const version = snapshot().version;
    untracked(() => {
      if (managed.has(chatId) || store.get(chatId)?.myRole === GroupRole.admin)
        store.acceptManagementDenial(chatId, version, GroupRole.member);
    });
  });
  effect(() => {
    if (scope()?.recheck) untracked(() => void refresh());
  });
  effect(() => {
    if (active() && deferred && deferred === scope()) untracked(() => void refresh());
  });
  store.membershipChanges$.pipe(takeUntilDestroyed()).subscribe(({ chatId, uid, removed }) => {
    const target = scope();
    if (!target || (uid != null && uid !== target.uid)) return;
    pending = undefined;
    if (removed && target.chatId === chatId) {
      const known = snapshot().data;
      const version = store.snapshot();
      snapshot.set({ data: undefined, version, check: MembershipCheck.Ready });
      const count = commonCount();
      if (known && count) {
        common.set({ count: count - 1, version });
        return;
      }
    }
    void refresh();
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
    if (uid !== target.uid || !state) return;
    pending = undefined;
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
  return {
    member,
    source,
    groupSpeakingMode,
    refresh,
    loadingSource,
    checkFailed,
    commonCount,
    loadingCount,
    acceptGroups,
  };
}
