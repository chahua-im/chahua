import { Location } from '@angular/common';
import { ChangeDetectorRef, Component, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { IonButton, IonButtons, IonIcon, IonContent, IonHeader, IonTitle, IonToolbar } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { chevronBack, ellipsisHorizontal } from 'ionicons/icons';
import type { SnowflakeID } from '../../api/snowflake-id';
import { parseMessageId } from '../conversation-navigation';
import { SavedMessageDetail } from '../../messages/saved-message-list/saved-message-detail';
import { SavedMessageList } from '../../messages/saved-message-list/saved-message-list';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { PageBack } from '../../navigation/page-back';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';

@Component({
  selector: 'app-saved-messages',
  templateUrl: './saved-messages.page.html',
  styles: `
    ion-content {
      --ion-item-background: var(--app-received-bubble-background);
      --background: var(--ion-item-background);
    }
  `,
  imports: [
    TranslocoPipe,
    ContentScrollbars,
    PageBack,
    IonButton,
    IonIcon,
    IonButtons,
    IonContent,
    IonHeader,
    IonTitle,
    IonToolbar,
    SavedMessageList,
    SavedMessageDetail,
  ],
})
export class SavedMessagesPage {
  protected readonly active = signal(true);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly router = inject(Router);
  private readonly panels = inject(PanelNavigation);
  private readonly location = inject(Location);
  private readonly visible = signal(true);
  readonly detail = input<SnowflakeID | undefined, string | undefined>(undefined, { transform: parseMessageId });
  protected readonly icons = { chevronBack, ellipsisHorizontal };
  protected readonly list = viewChild(SavedMessageList);
  protected readonly selected = computed(() => {
    const id = this.detail();
    return id == null
      ? undefined
      : this.list()
          ?.saved()
          .find((item) => item.id === id);
  });

  protected back() {
    if (this.panels.state()?.['fromSavedList']) this.location.back();
    else void this.router.navigateByUrl('/chats/saved', { replaceUrl: true });
  }

  constructor() {
    // Back dismisses the top overlay first. Wait for the menu or viewer to close
    // before leaving a detail removed locally or by another device.
    effect(() => {
      if (
        this.detail() != null &&
        this.list()?.loaded() &&
        !this.selected() &&
        this.visible() &&
        !this.panels.coversMessages()
      )
        this.back();
    });
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event instanceof NavigationEnd && !this.visible()) this.release();
    });
  }

  ionViewDidEnter() {
    this.visible.set(true);
    this.active.set(true);
    this.changeDetector.detectChanges();
  }
  ionViewDidLeave() {
    this.visible.set(false);
    this.release();
  }
  private release() {
    // A quick Back can restore the list route before the outgoing transition ends.
    const route = this.router.routerState.snapshot.root.firstChild;
    if (route?.routeConfig?.path === 'chats/saved' || route?.data['modal'] || route?.data['preserveConversation'])
      return;
    this.active.set(false);
    this.changeDetector.detectChanges();
  }
}
