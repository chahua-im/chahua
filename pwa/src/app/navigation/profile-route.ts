import { decodeId, type SnowflakeID } from '../api/snowflake-id';

export function profileRoute(uid: number, groupId?: SnowflakeID) {
  return groupId == null ? ['/profile', uid] : ['/profile', uid, 'group', decodeId(groupId)];
}
