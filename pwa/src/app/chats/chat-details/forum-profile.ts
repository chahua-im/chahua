import {
  afterRenderEffect,
  Component,
  computed,
  ElementRef,
  input,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { IonItem, IonList } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import type { UserGroupTagInfo } from '../../../generated/models';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import type { UserProfile } from '../chat-store';
import { ProfileDescription } from './profile-description';

@Component({
  selector: 'app-forum-profile',
  imports: [IonItem, IonList, LocalDatePipe, ProfileDescription, TranslocoPipe],
  templateUrl: './forum-profile.html',
  styleUrl: './forum-profile.scss',
})
export class ForumProfile {
  readonly profile = input<UserProfile>();
  readonly loading = input(false);
  readonly group = input<UserGroupTagInfo>();
  protected readonly medals = computed(() => this.profile()?.medals ?? []);
  private readonly uid = computed(() => this.profile()?.uid);
  protected readonly failedImages = linkedSignal({ source: this.uid, computation: () => new Set<string>() });

  protected readonly stacked = signal(false);
  private readonly forum = viewChild<ElementRef<HTMLElement>>('forum');
  private readonly gallery = viewChild<ElementRef<HTMLElement>>('gallery');

  constructor() {
    afterRenderEffect({
      read: (cleanup) => {
        const gallery = this.gallery()?.nativeElement;
        const row = this.forum()?.nativeElement;
        if (!gallery || !row) return;
        // The gallery stretches to its flex line. A taller row means the three items need two lines.
        const measure = () => this.stacked.set(gallery.offsetHeight < row.offsetHeight);
        const observer = new ResizeObserver(measure);
        observer.observe(row);
        cleanup(() => observer.disconnect());
        measure();
      },
    });
  }

  protected imageFailed(url: string) {
    this.failedImages.update((failed) => new Set(failed).add(url));
  }
}
