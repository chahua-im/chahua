import { ActiveThreadsPage } from './conversations/active-threads/active-threads.page';
import { inject } from '@angular/core';
import { RedirectCommand, Router, type CanMatchFn, type Routes } from '@angular/router';
import { isPlatform } from '@ionic/angular';
import { resolveChatAccess } from './chats/chat-link/chat-access';
import { ChatUnavailablePage } from './chats/chat-link/chat-unavailable.page';
import { openMessageLink } from './chats/chat-link/message-link.guard';
import { ChatListPage } from './chats/chat-list-page/chat-list.page';
import { DetailView } from './chats/chat-details/detail-view';
import { isListTab, ListTab } from './chats/list-tabs';
import { redirectLegacyMessage } from './conversations/conversation-navigation';
import { ConversationPage } from './conversations/page/conversation.page';
import { PinnedMessagesPage } from './conversations/pinned-messages/pinned-messages.page';
import { SavedMessagesPage } from './conversations/saved-messages/saved-messages.page';
import { ForwardedRecords } from './messages/forwarded-records/forwarded-records';
import { canNavigatePanels, openPanel } from './navigation/panel-navigation';
import { panelRoutes } from './panel-routes';
import { Landing } from './pwa/landing/landing';

const matchListTab: CanMatchFn = (_route, segments) => isListTab(segments[1].path);

const primaryRoutes: Routes = [
  {
    path: 'landing',
    component: Landing,
    canMatch: [
      () =>
        isPlatform('pwa') ? new RedirectCommand(inject(Router).createUrlTree(['/chats']), { replaceUrl: true }) : true,
    ],
  },
  { path: 'chats/unavailable', component: ChatUnavailablePage },
  { path: 'm/:encoded', canActivate: [openMessageLink], children: [] },
  {
    path: 'chats/chat/:id/message/:messageId/forwarded',
    component: ForwardedRecords,
    data: { preserveConversation: true },
  },
  {
    path: 'chats/chat/:id/message/:messageId/forwarded/:bundleId',
    component: ForwardedRecords,
    data: { preserveConversation: true },
  },
  { path: 'chats/saved/:savedId/forwarded', component: ForwardedRecords, data: { preserveConversation: true } },
  {
    path: 'chats/saved/:savedId/forwarded/:bundleId',
    component: ForwardedRecords,
    data: { preserveConversation: true },
  },
  { path: 'settings/experimental', redirectTo: 'settings/general', pathMatch: 'full' },
  {
    path: 'chats/saved',
    component: SavedMessagesPage,
  },
  {
    path: 'chats/chat/:id/thread/:threadId/pins',
    component: PinnedMessagesPage,
    data: { preserveConversation: true },
  },
  {
    path: 'chats/chat/:id/active-threads',
    component: ActiveThreadsPage,
    data: { preserveConversation: true },
  },
  {
    path: 'chats/chat/:id/pins',
    component: PinnedMessagesPage,
    data: { preserveConversation: true },
  },
  {
    path: 'chats/chat/:id',
    component: ConversationPage,
    canActivate: [redirectLegacyMessage],
  },
  {
    path: 'chats/chat/:id/thread/:threadId',
    component: ConversationPage,
    canActivate: [redirectLegacyMessage],
  },
  {
    path: 'chats/friends/archived-requests',
    data: { tab: ListTab.Friends, requestHistory: true },
    component: ChatListPage,
  },
  {
    path: 'chats/:tab/archived',
    data: { archived: true },
    canMatch: [matchListTab],
    component: ChatListPage,
  },
  {
    path: 'chats',
    component: ChatListPage,
    children: [
      { path: '', pathMatch: 'full', data: { tab: ListTab.Messages }, children: [] },
      { path: ':tab', canMatch: [(_route, segments) => isListTab(segments[0].path)], children: [] },
    ],
  },
  { path: '', redirectTo: 'chats', pathMatch: 'full' },
  { path: '**', redirectTo: 'chats' },
];

export const routes: Routes = [
  {
    path: 'profile/:uid/group/:groupId/manage',
    redirectTo: '/profile/:uid/group/:groupId?view=' + DetailView.MemberManagement,
    pathMatch: 'full',
  },
  ...panelRoutes.map((route) => ({ ...route, canActivate: [openPanel], children: [] })),
  ...primaryRoutes.map((route) =>
    route.redirectTo != null
      ? route
      : {
          ...route,
          ...(route.path?.startsWith('chats/chat/:id') && { resolve: { chatAccess: resolveChatAccess } }),
          canActivate: [...(route.canActivate ?? []), canNavigatePanels],
          runGuardsAndResolvers: 'always' as const,
        },
  ),
];
