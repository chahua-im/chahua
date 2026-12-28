import { Component, computed, input, linkedSignal } from '@angular/core';
import { IonIcon, IonItem, IonList } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { chevronDownOutline, chevronForwardOutline } from 'ionicons/icons';
import type { UserGroupTagInfo } from '../../../generated/models';
import type { ProfileMedal } from '../../../generated/rpc-models';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import type { UserProfile } from '../chat-store';
import { ProfileDescription } from './profile-description';

@Component({
  selector: 'app-forum-profile',
  imports: [IonIcon, IonItem, IonList, LocalDatePipe, ProfileDescription, TranslocoPipe],
  templateUrl: './forum-profile.html',
  styleUrl: './forum-profile.scss',
})
export class ForumProfile {
  readonly profile = input<UserProfile>();
  readonly loading = input(false);
  readonly group = input<UserGroupTagInfo>();
  protected readonly icons = { chevronDownOutline, chevronForwardOutline };
  protected readonly signature = computed(() => this.profile()?.signature);
  protected readonly medals = computed(() => this.profile()?.medals ?? []);
  private readonly uid = computed(() => this.profile()?.uid);
  protected readonly medalsOpen = linkedSignal({ source: this.uid, computation: () => false });
  private readonly failedImages = linkedSignal({ source: this.uid, computation: () => new Set<string>() });
  protected readonly gallery = computed(() => {
    const images: ProfileMedal[] = [];
    const tags: ProfileMedal[] = [];
    for (const medal of this.medals()) {
      if (medal.imageUrl && !this.failedImages().has(medal.imageUrl)) images.push(medal);
      else tags.push(medal);
    }
    return { images: this.medalsOpen() ? images : images.slice(0, 4), tags };
  });

  protected imageFailed(url: string) {
    this.failedImages.update((failed) => new Set(failed).add(url));
  }
}
