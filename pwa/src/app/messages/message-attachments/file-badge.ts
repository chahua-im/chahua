import { Component, input } from '@angular/core';
import { IonIcon } from '@ionic/angular';
import { documentOutline } from 'ionicons/icons';

export function fileExtension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

@Component({
  selector: 'app-file-badge',
  imports: [IonIcon],
  host: {
    class: 'badge',
    '[attr.data-type]': "kind().startsWith('audio/') ? 'audio' : extension().toLowerCase()",
  },
  template: `
    @if (extension() && extension().length <= 5) {
      {{ extension() }}
    } @else if (kind()) {
      <ion-icon [icon]="icon" />
    }
  `,
  styles: `
    :host {
      flex: none;
      display: grid;
      place-items: center;
      width: var(--file-badge-size, 44px);
      height: var(--file-badge-size, 44px);
      border-radius: 10px;
      font-size: var(--app-font-micro);
      font-weight: 700;
      text-transform: uppercase;
      ion-icon {
        font-size: 22px;
      }
      --accent: var(--ion-color-medium);
      &[data-type='pdf'] {
        --accent: var(--ion-color-danger);
      }
      &[data-type='doc'],
      &[data-type='docx'] {
        --accent: var(--ion-color-primary);
      }
      &[data-type='xls'],
      &[data-type='xlsx'],
      &[data-type='csv'] {
        --accent: var(--ion-color-success);
      }
      &[data-type='ppt'],
      &[data-type='pptx'] {
        --accent: var(--ion-color-warning);
      }
      &[data-type='zip'],
      &[data-type='7z'],
      &[data-type='rar'],
      &[data-type='gz'],
      &[data-type='tar'] {
        --accent: var(--ion-color-tertiary);
      }
      &[data-type='audio'] {
        --accent: var(--ion-color-secondary);
      }
      &:not(.skeleton-block) {
        background: color-mix(in srgb, var(--accent) 14%, transparent);
        color: color-mix(in srgb, var(--accent) 70%, light-dark(black, white));
      }
    }
  `,
})
export class FileBadge {
  readonly extension = input('');
  readonly kind = input('');
  protected readonly icon = documentOutline;
}
