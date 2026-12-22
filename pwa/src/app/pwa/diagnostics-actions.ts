import { booleanAttribute, Component, inject, input, signal } from '@angular/core';
import { IonButton, IonIcon, IonItem, IonLabel, ToastController } from '@ionic/angular';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { copyOutline, downloadOutline } from 'ionicons/icons';
import { Diagnostics } from './diagnostics';

@Component({
  selector: 'app-diagnostics-actions',
  imports: [IonButton, IonIcon, IonItem, IonLabel, TranslocoPipe],
  template: `
    @if (rows()) {
      <ion-item [button]="true" [detail]="false" [disabled]="copying()" (click)="copy()">
        <ion-icon slot="start" [icon]="copyIcon" color="primary" />
        <ion-label>{{ 'diagnostics.copy' | transloco }}</ion-label>
      </ion-item>
      <ion-item [button]="true" [detail]="false" [disabled]="downloading()" lines="none" (click)="download()">
        <ion-icon slot="start" [icon]="downloadIcon" color="primary" />
        <ion-label>{{ 'diagnostics.download' | transloco }}</ion-label>
      </ion-item>
    } @else {
      <ion-button fill="clear" size="small" [disabled]="copying()" (click)="copy()">
        {{ 'diagnostics.copy' | transloco }}
      </ion-button>
    }
  `,
})
export class DiagnosticsActions {
  private readonly diagnostics = inject(Diagnostics);
  private readonly toasts = inject(ToastController);
  private readonly i18n = inject(TranslocoService);
  readonly rows = input(false, { transform: booleanAttribute });
  protected readonly copying = signal(false);
  protected readonly downloading = signal(false);
  protected readonly copyIcon = copyOutline;
  protected readonly downloadIcon = downloadOutline;

  constructor() {
    void this.diagnostics.captureWorker().catch(() => {});
  }

  protected async copy() {
    this.copying.set(true);
    let message: string;
    try {
      await this.diagnostics.copy();
      message = 'diagnostics.copied';
    } catch {
      message = 'diagnostics.copyFailed';
    } finally {
      this.copying.set(false);
    }
    await this.notify(message);
  }

  protected async download() {
    this.downloading.set(true);
    try {
      await this.diagnostics.download();
    } catch {
      await this.notify('diagnostics.downloadFailed');
    } finally {
      this.downloading.set(false);
    }
  }

  private async notify(message: string) {
    const toast = await this.toasts.create({
      message: this.i18n.translate(message),
      duration: 3000,
      position: 'bottom',
    });
    await toast.present();
  }
}
