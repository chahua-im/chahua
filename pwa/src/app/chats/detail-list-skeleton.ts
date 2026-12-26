import { Component, input } from '@angular/core';
import { IonItem, IonLabel, IonList } from '@ionic/angular';

@Component({
  selector: 'app-detail-list-skeleton',
  imports: [IonItem, IonLabel, IonList],
  template: `
    <ion-list>
      @for (row of [0, 1, 2, 3, 4, 5, 6, 7]; track row) {
        <ion-item [class.chat-entry]="topics()">
          <span slot="start" class="skeleton-block avatar"></span>
          <ion-label>
            @if (topics()) {
              <h3><span class="skeleton-line" style="width: 68%"></span></h3>
              <p><span class="skeleton-line" style="width: 46%"></span></p>
            } @else {
              <span class="skeleton-line" [style.width.%]="row % 3 === 1 ? 32 : 44"></span>
            }
          </ion-label>
          @if (topics()) {
            <span slot="end" class="skeleton-line" style="width: 34px"></span>
          }
        </ion-item>
      }
    </ion-list>
  `,
  styleUrl: './chat-list-item/chat-list-layout.scss',
  styles: `
    .avatar {
      flex: none;
      width: 40px;
      aspect-ratio: 1;
      border-radius: 50%;
    }
    .chat-entry .avatar {
      width: var(--app-chat-avatar-size);
    }
  `,
})
export class DetailListSkeleton {
  readonly topics = input(false);
}
