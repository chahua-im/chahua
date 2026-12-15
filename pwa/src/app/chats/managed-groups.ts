import { computed, inject, Service } from '@angular/core';
import { decodeId, type SnowflakeID } from '../api/snowflake-id';
import { AccountStorage, AccountStore } from '../storage/account-storage';

/** Account-scoped hints for scheduling reads. Permissions come from the server. */
@Service()
export class ManagedGroups {
  private readonly storage = inject(AccountStorage);
  private readonly ids = computed(() => new Set<string>(this.storage.read(AccountStore.Usage, 'managedGroupIds', [])));
  readonly hasAny = computed(() => this.ids().size > 0);

  has(chatId: SnowflakeID) {
    return this.ids().has(decodeId(chatId));
  }

  add(...chatIds: SnowflakeID[]) {
    if (chatIds.every((id) => this.has(id))) return;
    const ids = new Set(this.ids());
    for (const chatId of chatIds) ids.add(decodeId(chatId));
    this.storage.set(AccountStore.Usage, 'managedGroupIds', [...ids]);
  }

  remove(chatId: SnowflakeID) {
    const id = decodeId(chatId);
    if (!this.ids().has(id)) return;
    this.storage.set(
      AccountStore.Usage,
      'managedGroupIds',
      [...this.ids()].filter((value) => value !== id),
    );
  }
}
