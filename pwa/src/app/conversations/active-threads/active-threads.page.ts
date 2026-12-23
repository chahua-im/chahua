import { Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import { IonButtons, IonContent, IonHeader, IonIcon, IonList, IonSpinner, IonTitle, IonToolbar } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { flame } from 'ionicons/icons';
import { GroupKind } from '../../../generated/models';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatListItem } from '../../chats/chat-list-item/chat-list-item';
import { ChatStore } from '../../chats/chat-store';
import { MessagePreview } from '../../messages/message-preview/message-preview';
import { MessageSync } from '../../messages/message-sync';
import { Heat, type LiveThread } from '../../messages/thread-discovery';
import { PageBack } from '../../navigation/page-back';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { LoadError } from '../../ui/load-error/load-error';

@Component({
  selector: 'app-active-threads',
  templateUrl: './active-threads.page.html',
  imports: [
    IonButtons,
    IonContent,
    IonHeader,
    IonIcon,
    IonList,
    IonSpinner,
    IonTitle,
    IonToolbar,
    TranslocoPipe,
    PageBack,
    ChatListItem,
    ContentScrollbars,
    LoadError,
    MessagePreview,
  ],
})
export class ActiveThreadsPage {
  readonly id = input.required<SnowflakeID, string>({ transform: encodeId });
  private readonly chats = inject(ChatStore);
  private readonly active = signal(true);
  protected readonly accessible = computed(
    () => this.chats.isAccessible(this.id()) && this.chats.get(this.id())?.kind !== GroupKind.dm,
  );
  protected readonly blocks = inject(BlockedGroupMessages);
  protected readonly discovery = inject(MessageSync).discovery;
  private readonly live = this.discovery.bind(this.id, () => this.active() && this.accessible());
  protected readonly scrolled = linkedSignal({ source: this.id, computation: () => false });
  // While reading lower down, update rows in place. Return to recency order at the top.
  protected readonly items = linkedSignal({
    source: () => ({ live: this.live(), scrolled: this.scrolled() }),
    computation: ({ live, scrolled }, previous): LiveThread[] | undefined => {
      if (!live || !scrolled || !previous?.value) return live;
      const arrivals = new Map(live.map((item) => [item.threadRootId, item]));
      const ordered: LiveThread[] = [];
      for (const { threadRootId } of previous.value) {
        const item = arrivals.get(threadRootId);
        if (item) ordered.push(item);
        arrivals.delete(threadRootId);
      }
      return ordered.concat([...arrivals.values()]);
    },
  });
  protected readonly href = computed(() => '/chats/chat/' + decodeId(this.id()));
  protected readonly decodeId = decodeId;
  protected readonly Heat = Heat;
  protected readonly flame = flame;

  ionViewWillEnter() {
    this.active.set(true);
  }
  ionViewDidLeave() {
    this.active.set(false);
  }
}
