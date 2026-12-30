import { afterRenderEffect, Component, computed, ElementRef, inject, viewChildren } from '@angular/core';
import { IonButton, IonIcon, IonProgressBar, IonSpinner, IonToast } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { alertCircleOutline, chevronUpOutline, downloadOutline, saveOutline } from 'ionicons/icons';
import { ChatStore } from '../../chats/chat-store';
import { formatLocalDate } from '../../i18n/local-date.pipe';
import { Localization } from '../../i18n/localization';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { AttachmentDownloads } from './attachment-download';
import { DownloadingIcon } from './downloading-icon';
import { FileSizePipe } from './file-size.pipe';
import { MediaKind } from './media-kind';
import { attachmentProgress } from './read-attachment';

@Component({
  selector: 'app-download-bar',
  imports: [
    ContentScrollbars,
    DownloadingIcon,
    FileSizePipe,
    IonButton,
    IonIcon,
    IonProgressBar,
    IonSpinner,
    IonToast,
    TranslocoPipe,
  ],
  template: `
    @let tasks = queue.tasks();
    @if (tasks.length) {
      @let collapsed = queue.collapsed();
      <section [class.compact]="collapsed">
        @if (collapsed || tasks.length > 1) {
          @let state = summary();
          <button
            type="button"
            class="heading"
            [title]="
              tasks.length === 1
                ? tasks[0].fileName
                : state.active === tasks.length
                  ? ('messages.media.preparingFiles' | transloco: { count: tasks.length })
                  : ('messages.media.fileTasks' | transloco)
            "
            (click)="queue.collapsed.set(!collapsed)"
          >
            @if (collapsed && state.active) {
              <app-downloading-icon />
            } @else {
              <ion-icon [icon]="collapsed ? icons.downloadOutline : icons.chevronUpOutline" />
            }
            @if (collapsed) {
              <strong>{{ tasks.length }}</strong>
            } @else {
              <strong>{{ 'messages.media.fileTasks' | transloco }} · {{ tasks.length }}</strong>
            }
            @if (state.failed) {
              <ion-icon color="danger" [icon]="icons.alertCircleOutline" />
              @if (!collapsed) {
                {{ state.failed }}
              }
            }
            @if (state.ready) {
              <ion-icon [icon]="icons.saveOutline" />
              @if (!collapsed) {
                {{ state.ready }}
              }
            }
            @if (collapsed && state.active) {
              <span class="bytes">
                @if (state.total != null) {
                  {{ state.received | fileSize }} / {{ state.total | fileSize }}
                } @else {
                  {{ 'messages.media.downloadedSize' | transloco: { size: (state.received | fileSize) } }}
                }
              </span>
              @if (state.percent != null) {
                <span class="percent">{{ state.percent }}%</span>
              }
              <ion-progress-bar
                [type]="state.percent == null ? 'indeterminate' : 'determinate'"
                [value]="(state.percent ?? 0) / 100"
              />
            }
          </button>
        }
        @if (!collapsed) {
          <div class="list" appScrollbars>
            @for (task of tasks; track task) {
              <div #row class="transfer">
                @if (tasks.length === 1) {
                  <button type="button" class="fold" (click)="queue.collapsed.set(true)">
                    <ion-icon [icon]="icons.chevronUpOutline" />
                  </button>
                }
                @let ready = !!task.file();
                @let progress = task.progress();
                @let percent = progress.percent;
                <div class="details">
                  <div class="name" [title]="task.fileName">{{ task.fileName }}</div>
                  @if (sources().get(task); as source) {
                    <span class="source" [title]="source">{{ source }}</span>
                  }
                  @if (task.queued()) {
                    <span>
                      {{ 'messages.media.queued' | transloco }}
                      @if (progress.total != null) {
                        · {{ progress.total | fileSize }}
                      }
                    </span>
                  } @else if (task.saveFailed()) {
                    <span class="failed">{{ 'messages.media.saveFailed' | transloco }}</span>
                  } @else if (task.failed()) {
                    <span class="failed">{{ 'messages.media.preparationFailed' | transloco }}</span>
                  } @else if (ready) {
                    <span>{{
                      (task.kind === Kind.Video ? 'messages.media.videoReady' : 'messages.media.fileReady') | transloco
                    }}</span>
                  } @else {
                    <span class="bytes">
                      @if (progress.total != null) {
                        {{ progress.received | fileSize }} / {{ progress.total | fileSize }}
                      } @else {
                        {{ 'messages.media.downloadedSize' | transloco: { size: (progress.received | fileSize) } }}
                      }
                    </span>
                    @if (percent != null) {
                      <ion-progress-bar [value]="percent / 100" />
                    }
                  }
                </div>
                @if (queue.sharing() === task) {
                  <ion-spinner />
                } @else {
                  @if (task.failed()) {
                    <ion-button fill="clear" (click)="queue.retry(task)">{{ 'common.retry' | transloco }}</ion-button>
                  } @else if (ready) {
                    <ion-button fill="clear" [disabled]="!!queue.sharing()" (click)="queue.save(task)">
                      {{ (task.saveFailed() ? 'messages.media.retrySave' : 'common.save') | transloco }}
                    </ion-button>
                  } @else if (!task.queued() && percent != null) {
                    <span class="percent">{{ percent }}%</span>
                  } @else if (!task.queued()) {
                    <app-downloading-icon />
                  }
                  <ion-button fill="clear" color="medium" (click)="queue.cancel(task)">
                    {{ 'common.cancel' | transloco }}
                  </ion-button>
                }
              </div>
            }
          </div>
        }
      </section>
    }
    @if (queue.notice(); as key) {
      <ion-toast
        [isOpen]="true"
        [message]="key | transloco"
        [duration]="3500"
        (didDismiss)="queue.notice.set(undefined)"
      />
    }
  `,
  styles: `
    section {
      position: fixed;
      z-index: 30000;
      top: calc(var(--ion-safe-area-top, 0px) + 60px);
      inset-inline: calc(var(--ion-safe-area-left, 0px) + 12px) calc(var(--ion-safe-area-right, 0px) + 12px);
      max-width: 22rem;
      margin-inline: auto;
      overflow: hidden;
      border-radius: 12px;
      background: var(--app-received-bubble-background);
      box-shadow: 0 4px 16px rgba(var(--ion-text-color-rgb, 0, 0, 0), 0.16);
      font-size: var(--app-font-compact);
    }
    :host-context(ion-app:has(app-voice-bar .voice-controls)) section {
      top: calc(var(--ion-safe-area-top, 0px) + 108px);
    }
    :host-context(ion-app:has(app-text-file-preview)) section {
      top: auto;
      bottom: calc(var(--ion-safe-area-bottom, 0px) + 12px);
    }
    .compact {
      width: fit-content;
      border-radius: 18px;
      box-shadow: 0 1px 5px rgba(var(--ion-text-color-rgb, 0, 0, 0), 0.17);
    }
    .compact .heading {
      min-height: 32px;
      color: var(--ion-color-primary);
      gap: 5px;
      padding-inline: 10px;
    }
    .compact .bytes {
      margin-inline: 3px;
    }
    .compact .percent {
      min-width: 4ch;
    }
    .fold {
      align-self: stretch;
      display: grid;
      place-items: center;
      margin-inline-start: -14px;
      padding-inline: 10px;
      background: transparent;
    }
    .heading,
    .transfer {
      display: flex;
      align-items: center;
      font-variant-numeric: tabular-nums;
    }
    .heading {
      position: relative;
      width: 100%;
      min-height: 40px;
      padding: 0 14px;
      gap: 8px;
      background: transparent;
      font: inherit;
      color: inherit;
    }
    .heading strong {
      flex: 1;
      text-align: start;
    }
    .fold ion-icon,
    .heading ion-icon,
    .heading app-downloading-icon {
      font-size: 18px;
      color: var(--ion-color-primary);
    }
    .heading ion-progress-bar {
      position: absolute;
      bottom: 0;
      inset-inline: 0;
      height: 3px;
    }
    .list {
      max-height: min(30dvh, 12rem);
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .transfer {
      gap: 4px;
      padding: 2px 8px 2px 14px;
      min-height: 48px;
    }
    .details {
      min-width: 0;
      flex: 1;
      margin-inline-end: 8px;
    }
    .bytes,
    .source,
    .name {
      display: block;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .bytes,
    .details span {
      font-size: var(--app-font-caption);
      color: var(--ion-color-medium);
    }
    .details .failed {
      color: var(--ion-color-danger);
    }
    .percent {
      min-width: 5ch;
      text-align: end;
    }
    .details ion-progress-bar {
      margin-top: 4px;
    }
    .transfer app-downloading-icon {
      font-size: 20px;
    }
    ion-spinner {
      width: 20px;
      height: 20px;
    }
    ion-button {
      height: 40px;
      --padding-start: 6px;
      --padding-end: 6px;
      margin: 0;
      font-size: var(--app-font-secondary);
    }
  `,
})
export class DownloadBar {
  protected readonly queue = inject(AttachmentDownloads);
  protected readonly Kind = MediaKind;
  protected readonly icons = { alertCircleOutline, chevronUpOutline, downloadOutline, saveOutline };
  private readonly chats = inject(ChatStore);
  private readonly localization = inject(Localization);
  private readonly rows = viewChildren<ElementRef<HTMLElement>>('row');

  constructor() {
    afterRenderEffect(() => {
      const task = this.queue.attention();
      if (!task) return;
      const row = this.rows()[this.queue.tasks().indexOf(task)]?.nativeElement;
      if (!row) return;
      const list = row.parentElement!;
      if (list.scrollHeight > list.clientHeight) row.scrollIntoView({ block: 'nearest' });
      this.queue.attention.set(undefined);
    });
  }

  protected readonly sources = computed(() => {
    const tasks = this.queue.tasks();
    const groups = new Map<string, typeof tasks>();
    for (const task of tasks) {
      const group = groups.get(task.fileName);
      if (group) group.push(task);
      else groups.set(task.fileName, [task]);
    }
    const labels = new Map<(typeof tasks)[number], string>();
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const [index, task] of group.entries()) {
        const origin = task.origin();
        const chat = origin?.chatId != null ? this.chats.get(origin.chatId) : undefined;
        const title = chat?.peer?.username ?? chat?.name;
        const time = origin && formatLocalDate(new Date(origin.createdAt), this.localization.locale(), 'monthDayTime');
        const sender = origin?.sender !== title && origin?.sender;
        labels.set(task, [`#${index + 1}`, title, sender, time].filter(Boolean).join(' · '));
      }
    }
    return labels;
  });

  protected readonly summary = computed(() => {
    const tasks = this.queue.tasks();
    const active = tasks.filter((task) => task.pending());
    const status = {
      active: active.length,
      failed: tasks.filter((task) => task.failed() || task.saveFailed()).length,
      ready: tasks.filter((task) => task.file() && !task.saveFailed()).length,
    };
    let received = this.queue.completedBytes();
    let total: number | undefined = received;
    for (const task of active) {
      const progress = task.progress();
      received += progress.received;
      if (progress.total == null) total = undefined;
      else if (total != null) total += progress.total;
    }
    return { ...status, ...attachmentProgress(received, total) };
  });
}
