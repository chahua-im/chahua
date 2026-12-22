import { ModalButton } from '../../ui/modal-button';
import { Component, computed, effect, inject, input, linkedSignal, signal } from '@angular/core';
import {
  IonButtons,
  IonContent,
  IonHeader,
  IonItem,
  IonLabel,
  IonList,
  IonSegment,
  IonSegmentButton,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import { GroupKind, type ReactionDetailGroup, type ReactionReactor, type SnowflakeID } from '../../../generated/models';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatStore } from '../../chats/chat-store';
import { ChatAvatar } from '../../chats/chat-avatar/chat-avatar';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { LoadError } from '../../ui/load-error/load-error';

@Component({
  selector: 'app-reaction-details',
  imports: [
    ModalButton,
    TranslocoPipe,
    ChatAvatar,
    ContentScrollbars,
    LoadError,
    IonHeader,
    IonToolbar,
    IonTitle,
    IonButtons,
    IonContent,
    IonSegment,
    IonSegmentButton,
    IonLabel,
    IonList,
    IonItem,
    IonSpinner,
  ],
  host: { class: 'ion-page' },
  templateUrl: './reaction-details.html',
})
export class ReactionDetails {
  readonly chatId = input.required<SnowflakeID>();
  readonly messageId = input.required<SnowflakeID>();
  protected readonly panels = inject(PanelNavigation);
  private readonly api = inject(RpcApi);
  private readonly blocks = inject(BlockedGroupMessages);
  private readonly chats = inject(ChatStore);
  private readonly allGroups = signal<ReactionDetailGroup[]>([]);
  protected readonly groups = computed(() => {
    const groups = this.allGroups();
    const blocked = this.blocks.activeIds();
    if (!blocked?.size || this.chats.get(this.chatId())?.kind !== GroupKind.group) return groups;
    return groups.flatMap(({ emoji, reactors }) => {
      const visible = reactors.filter(({ uid }) => !blocked.has(uid));
      return visible.length ? [{ emoji, reactors: visible }] : [];
    });
  });
  protected readonly emoji = linkedSignal({
    source: this.groups,
    computation: (groups, previous): string => groups.find((group) => group.emoji === previous?.value)?.emoji ?? '',
  });
  protected readonly loading = signal(true);
  protected readonly error = signal(false);
  protected readonly count = computed(() => this.groups().reduce((sum, group) => sum + group.reactors.length, 0));
  protected readonly visible = computed(() => {
    const reactions = this.groups()
      .filter((group) => !this.emoji() || group.emoji === this.emoji())
      .flatMap((group) => group.reactors.map((user) => ({ user, emoji: group.emoji })))
      // The details endpoint always supplies the global chronological sortIndex.
      .sort((a, b) => a.user.sortIndex! - b.user.sortIndex!);
    const users = new Map<number, { user: ReactionReactor; emojis: string[] }>();
    for (const { user, emoji } of reactions) {
      const row = users.get(user.uid);
      if (row) {
        row.emojis.push(emoji);
      } else {
        users.set(user.uid, { user, emojis: [emoji] });
      }
    }
    return [...users.values()];
  });
  constructor() {
    effect(() => {
      this.chatId();
      this.messageId();
      void this.load();
    });
  }
  protected async load() {
    this.loading.set(true);
    this.error.set(false);
    try {
      this.allGroups.set(
        (await firstValueFrom(this.api.reactions.list({ chatId: this.chatId(), messageId: this.messageId() })))
          .reactions,
      );
    } catch {
      this.error.set(true);
    } finally {
      this.loading.set(false);
    }
  }
}
