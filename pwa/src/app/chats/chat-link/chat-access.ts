import { inject } from '@angular/core';
import { RedirectCommand, Router, type ResolveFn } from '@angular/router';
import { asapScheduler, distinctUntilChanged, filter, map, observeOn, switchMap } from 'rxjs';
import { encodeId } from '../../api/snowflake-id';
import { SessionStore } from '../../session/session-store';
import { ChatStore, isGroupReadDenial } from '../chat-store';

export function unavailableChat(router: Router) {
  return new RedirectCommand(router.createUrlTree(['/chats/unavailable']), { replaceUrl: !router.navigated });
}

/** Check unknown destinations before mounting the conversation or its panels. */
export const resolveChatAccess: ResolveFn<boolean> = (route) => {
  const chats = inject(ChatStore);
  const session = inject(SessionStore);
  const router = inject(Router);
  const id = encodeId(route.paramMap.get('id')!);
  if (chats.get(id)) return true;

  return session.user$.pipe(
    // Let account-change effects clear requests and invalidate the previous session first.
    observeOn(asapScheduler),
    map(() => session.user()?.uid),
    distinctUntilChanged(),
    switchMap(async (uid) => {
      if (uid == null) return;
      let denied = false;
      try {
        await chats.ensureDetails(id);
      } catch (error) {
        // Transient failures use the page's normal retry flow.
        denied = isGroupReadDenial(error) && chats.groupReadDenied(id);
      }
      if (uid !== session.user()?.uid) return;
      return denied || !chats.isAccessible(id) ? unavailableChat(router) : true;
    }),
    filter((result) => result != null),
  );
};
