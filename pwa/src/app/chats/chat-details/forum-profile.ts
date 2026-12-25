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
import { IonIcon } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import {
  chevronDownOutline,
  chevronForwardOutline,
  diamond,
  flower,
  leaf,
  moon,
  planet,
  ribbon,
  star,
  trophy,
} from 'ionicons/icons';
import type { UserGroupTagInfo } from '../../../generated/models';
import type { ProfileMedal, UserProfileResponse } from '../../../generated/rpc-models';
import { LocalDatePipe } from '../../i18n/local-date.pipe';

const symbols = [star, diamond, ribbon, trophy, flower, planet, moon, leaf];

@Component({
  selector: 'app-profile-medal',
  imports: [IonIcon],
  template: `
    @if (image(); as url) {
      <img loading="lazy" [src]="url" referrerpolicy="no-referrer" (error)="image.set(undefined)" />
    } @else {
      <ion-icon [icon]="symbol()" [style.--hue]="hue()" />
    }
  `,
  styles: `
    :host {
      display: grid;
      width: var(--size);
      height: var(--size);
      flex: none;
    }
    img {
      width: 100%;
      height: 100%;
      object-fit: contain;
    }
    ion-icon {
      place-self: center;
      padding: calc(var(--size) * 0.21);
      font-size: calc(var(--size) * 0.58);
      color: white;
      border-radius: 50%;
      background: linear-gradient(145deg, hsl(var(--hue) 88% 72%), hsl(var(--hue) 76% 42%));
      outline: 1px solid rgb(255 255 255 / 70%);
      outline-offset: -3px;
    }
  `,
})
export class ProfileMedalIcon {
  readonly medal = input.required<ProfileMedal>();
  private readonly imageUrl = computed(() => this.medal().imageUrl);
  protected readonly image = linkedSignal(this.imageUrl);
  protected readonly symbol = computed(() => symbols[this.medal().id % symbols.length]);
  protected readonly hue = computed(() => (this.medal().id * 137) % 360);
}

@Component({
  selector: 'app-forum-profile',
  imports: [IonIcon, LocalDatePipe, ProfileMedalIcon, TranslocoPipe],
  templateUrl: './forum-profile.html',
  styleUrl: './forum-profile.scss',
})
export class ForumProfile {
  readonly profile = input<UserProfileResponse>();
  readonly group = input<UserGroupTagInfo>();
  protected readonly icons = { chevronDownOutline, chevronForwardOutline };
  protected readonly bio = computed(() => this.profile()?.bio);
  protected readonly medals = computed(() => this.profile()?.medals ?? []);
  protected readonly bioOpen = linkedSignal({ source: this.bio, computation: () => false });
  protected readonly medalsOpen = linkedSignal({ source: () => this.profile()?.uid, computation: () => false });
  protected readonly visibleMedals = computed(() => (this.medalsOpen() ? this.medals() : this.medals().slice(0, 4)));
  protected readonly longBio = signal(false);
  private readonly text = viewChild<ElementRef<HTMLElement>>('text');

  constructor() {
    afterRenderEffect({
      read: (cleanup) => {
        this.bio();
        const el = this.text()?.nativeElement;
        if (!el || this.bioOpen()) return;
        const measure = () => this.longBio.set(el.scrollHeight > el.clientHeight);
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        cleanup(() => observer.disconnect());
        measure();
      },
    });
  }
}
