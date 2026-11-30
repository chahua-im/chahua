import {
  afterNextRender,
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  output,
  signal,
  TemplateRef,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { IonContent } from '@ionic/angular';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TranslocoPipe } from '@jsverse/transloco';
import type { GroupKind, SnowflakeID } from '../../../generated/models';
import { ChatAvatar } from '../../chats/chat-avatar/chat-avatar';
import {
  messageRows,
  showMessageDetails,
  stickyAvatarOffset,
  viewportBottomRow,
} from '../../conversations/message-rows';
import { scrollActivity } from '../../scrolling/scroll-activity';
import { SessionStore } from '../../session/session-store';
import { Preferences } from '../../settings/preferences';
import { MessageDatePipe } from '../message-date.pipe';
import { Message, type MessageContent } from '../message/message';

export type RecordMessage = MessageContent & { redacted?: boolean; internalReply?: boolean };

@Component({
  selector: 'app-record-message-list',
  templateUrl: './record-message-list.html',
  styleUrl: '../../conversations/sticky-avatar.scss',
  imports: [ChatAvatar, Message, MessageDatePipe, TranslocoPipe],
  styles: `
    :host {
      display: block;
    }
    .sticky-avatar {
      display: grid;
      place-items: center;
      pointer-events: none;
    }
    .redacted {
      margin: 4px 50px;
      color: var(--ion-color-medium);
      font-size: var(--app-font-compact);
    }
  `,
})
export class RecordMessageList {
  readonly messages = input.required<readonly RecordMessage[]>();
  readonly recentChatKind = input<GroupKind>();
  readonly preview = input(false);
  readonly active = input(true);
  readonly hideMessages = input(false);
  readonly fixed = viewChild<TemplateRef<unknown>>('fixed');
  readonly jump = output<SnowflakeID>();
  readonly bundleOpened = output<RecordMessage>();
  protected readonly preferences = inject(Preferences);
  protected readonly session = inject(SessionStore);
  protected readonly rows = computed(() => messageRows(this.messages()));
  protected readonly showDetails = computed(() => showMessageDetails(this.recentChatKind(), this.preferences));
  protected readonly stickyEnabled = computed(
    () => !this.hideMessages() && this.showDetails() && !this.preferences.showAllAvatars(),
  );
  private readonly destroyRef = inject(DestroyRef);
  private readonly content = inject(IonContent);
  private readonly messageList = viewChild<ElementRef<HTMLElement>>('messageList');
  private readonly messageElements = viewChildren(Message, { read: ElementRef<HTMLElement> });
  private readonly floatingDate = viewChild<ElementRef<HTMLElement>>('floatingDate');
  private readonly dateSeparators = viewChildren<ElementRef<HTMLElement>>('dateSeparator');
  protected readonly scrolling = scrollActivity();
  protected readonly visibleDate = signal<string | undefined>(undefined);
  protected readonly dateColliding = signal(false);
  protected readonly hiddenDateRow = signal<number | undefined>(undefined);
  protected readonly stickySender = signal<MessageContent['sender'] | undefined>(undefined);
  protected readonly stickyRow = signal<number | undefined>(undefined);
  protected readonly stickyOffset = signal(0);
  constructor() {
    this.content.ionScroll.pipe(takeUntilDestroyed()).subscribe(() => void this.trackScroll());
    this.content.ionScrollStart.pipe(takeUntilDestroyed()).subscribe(() => this.scrolling.scrollStart());
    this.content.ionScrollEnd.pipe(takeUntilDestroyed()).subscribe(() => this.scrolling.scrollEnd());
    afterNextRender(() => void this.observeResize());
    afterRenderEffect(() => {
      this.rows();
      this.stickyEnabled();
      this.messageElements();
      this.floatingDate();
      if (this.active()) untracked(() => void this.trackScroll());
      else this.scrolling.reset();
    });
  }
  private async observeResize() {
    const scroll = await this.content.getScrollElement();
    if (!scroll || this.destroyRef.destroyed) return;
    const resize = new ResizeObserver(() => void this.trackScroll());
    resize.observe(scroll);
    resize.observe(this.messageList()!.nativeElement);
    this.destroyRef.onDestroy(() => resize.disconnect());
  }
  protected async trackScroll() {
    const scroll = await this.content.getScrollElement();
    if (!scroll || this.destroyRef.destroyed || !this.active()) return;
    const viewport = scroll.getBoundingClientRect();
    const elements = this.messageElements();
    const rows = this.rows();
    const low = viewportBottomRow(elements, viewport.bottom);
    const row = rows[low];
    const offset =
      this.stickyEnabled() && row
        ? stickyAvatarOffset(elements[low]?.nativeElement, viewport.bottom, row.first)
        : undefined;
    if (offset != null) this.stickySender.set(row.message.sender);
    this.stickyRow.set(offset != null ? low : undefined);
    this.stickyOffset.set(offset ?? 0);

    let first = 0,
      last = elements.length - 1;
    while (first < last) {
      const middle = (first + last) >>> 1;
      if (elements[middle].nativeElement.getBoundingClientRect().bottom <= viewport.top) first = middle + 1;
      else last = middle;
    }
    this.visibleDate.set(rows[first]?.message.createdAt);
    const floating = this.floatingDate()?.nativeElement;
    if (!floating) return;
    const floatingTop = viewport.top + floating.offsetTop;
    const floatingBottom = floatingTop + floating.offsetHeight;
    const overlapMargin = 1;
    const dates = this.dateSeparators();
    let dateLow = 0,
      dateHigh = dates.length;
    while (dateLow < dateHigh) {
      const middle = (dateLow + dateHigh) >>> 1;
      if (dates[middle].nativeElement.getBoundingClientRect().bottom < floatingTop - overlapMargin)
        dateLow = middle + 1;
      else dateHigh = middle;
    }
    const nextDate = dates[dateLow]?.nativeElement.getBoundingClientRect();
    this.dateColliding.set(!!nextDate && nextDate.top <= floatingBottom + overlapMargin);
    let dateRow = first;
    while (dateRow > 0 && !rows[dateRow]?.dateBreak) dateRow--;
    this.hiddenDateRow.set(dateRow);
  }
}
