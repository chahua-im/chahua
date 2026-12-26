import type { BlockedGroup, NoticeGroup } from '../../conversations/message-rows';
import { profileRoute } from '../../navigation/profile-route';
import { NgTemplateOutlet } from '@angular/common';
import { Router } from '@angular/router';
import {
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  output,
  signal,
  viewChild,
  type Signal,
} from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import { IonBadge, IonIcon, IonSpinner } from '@ionic/angular';
import { alertCircleOutline, arrowUndoOutline, chatbubbles, chevronDown, chevronUp } from 'ionicons/icons';
import { ForwardedLabel } from '../forwarded-label';
import { ForwardedCard } from '../forwarded-card';
import { showsForwardOrigin } from '../forwarding';
import { MessageType, type MessageResponse, type MessagePreview as Quote } from '../../../generated/models';
import { decodeId, type SnowflakeID } from '../../api/snowflake-id';
import { ChatAvatar } from '../../chats/chat-avatar/chat-avatar';
import { InviteCard, type InviteCardResult } from '../invite-card/invite-card';
import { mediaOverlay } from '../media-overlay';
import { MessageAttachments, type MessageAttachmentSource } from '../message-attachments/message-attachments';
import { MessageAuthor } from '../message-author/message-author';
import { MessageDelivery } from '../message-delivery';
import { MessagePreview } from '../message-preview/message-preview';
import { MessageLinkPreviews } from '../message-link-previews';
import { visibleReactions } from '../reaction-state';
import { MessageReactions } from '../message-reactions/message-reactions';
import { MessageStatus } from '../message-status/message-status';
import { MessageText } from '../message-text/message-text';
import { MessageThread } from '../message-thread/message-thread';
import { ThreadNotice } from './thread-notice';
import { isPinNotice, isThreadNotice } from '../system-message';
import { UploadStatus, type AttachmentUpload } from '../upload';
import { userColors } from '../user-colors';
import { ContextPress } from '../../ui/context-press';
import { MessageReplyPreview } from './message-reply-preview';
import { MessageSelectionMark } from './message-selection-mark';
import { MessageSwipeReply } from './message-swipe-reply';

export type MessageContent = MessageAttachmentSource &
  Pick<MessageResponse, 'sender' | 'message'> &
  Partial<
    Pick<
      MessageResponse,
      | 'forwardedFrom'
      | 'canJumpToOriginalReply'
      | 'forwardedBundleId'
      | 'forwardedPreview'
      | 'forwardedThreadReplyCount'
      | 'id'
      | 'isEdited'
      | 'mentions'
      | 'metadata'
      | 'pinTargetPreview'
      | 'systemKind'
      | 'systemLinks'
      | 'isDeleted'
      | 'reactions'
      | 'threadInfo'
      | 'threadTargetPreview'
    >
  > & { replyToMessage?: Omit<Quote, 'clientGeneratedId'>; recalledReply?: true };

export interface MessageMenuSelection {
  messageId?: SnowflakeID;
  clientGeneratedId?: string;
  inviteResult?: Signal<InviteCardResult>;
  element: HTMLElement;
  rect: DOMRect;
  point?: { x: number; y: number };
  own: boolean;
}

@Component({
  selector: 'app-message',
  templateUrl: './message.html',
  styleUrls: ['./message-layout.scss', './message.scss', './message-bubble.scss', './message-body.scss'],
  imports: [
    NgTemplateOutlet,
    ContextPress,
    ForwardedLabel,
    ForwardedCard,
    ChatAvatar,
    InviteCard,
    LocalDatePipe,
    TranslocoPipe,
    IonBadge,
    IonIcon,
    IonSpinner,
    MessageAttachments,
    MessageText,
    MessageAuthor,
    MessagePreview,
    MessageLinkPreviews,
    MessageReactions,
    MessageThread,
    ThreadNotice,
    MessageStatus,
    MessageReplyPreview,
    MessageSelectionMark,
    MessageSwipeReply,
  ],
  host: {
    '[class.selecting]': 'selecting()',
    '[class.selected]': 'selected()',
    '[class.unselectable]': 'selecting() && !selectable()',
    '[attr.data-message-id]': 'messageId()',
    '[style.--sender-light]': 'senderColors().light',
    '[style.--sender-dark]': 'senderColors().dark',
  },
})
export class Message<T extends MessageContent = MessageResponse> {
  private readonly router = inject(Router);
  protected async profile() {
    if (!this.canInteract() || this.record()) return;
    const sender = this.message().sender;
    await this.router.navigate(profileRoute(sender.uid, this.groupId()));
  }
  protected readonly messageId = computed(() => {
    const id = this.message().id;
    return id != null ? decodeId(id) : undefined;
  });
  readonly message = input.required<T>();
  // Timelines control expansion. The message menu always passes false.
  readonly textExpanded = input<boolean>();
  readonly toggleText = output<void>();
  protected readonly foldable = computed(
    () =>
      this.textExpanded() != null &&
      this.message().messageType === MessageType.text &&
      !this.message().isDeleted &&
      !!this.message().message,
  );
  protected readonly textRows = 30;
  protected readonly longText = signal(false);
  private readonly bodyContainer = viewChild<ElementRef<HTMLElement>>('messageBody');
  private readonly bodyText = viewChild<MessageText, ElementRef<HTMLElement>>(MessageText, { read: ElementRef });
  readonly blockedGroup = input<BlockedGroup>();
  readonly blockedReactors = input<ReadonlySet<number>>();
  readonly toggleBlocked = output<BlockedGroup>();
  readonly noticeGroup = input<NoticeGroup>();
  readonly toggleNotices = output<void>();
  protected readonly down = chevronDown;
  protected readonly up = chevronUp;
  readonly groupId = input<SnowflakeID>();
  protected readonly isThreadNotice = isThreadNotice;
  protected readonly system = MessageType.system;
  protected readonly isPinNotice = isPinNotice;
  protected readonly Type = MessageType;
  protected async invite(event: Event) {
    event.stopPropagation();
    if (!this.canInteract()) return;
    await this.router.navigate(['/chats/join', this.message().message ?? '']);
  }
  protected async sticker(event: Event) {
    if (!this.isSticker() || !this.canInteract() || this.record()) return;
    event.stopPropagation();
    await this.router.navigate(['/sticker', decodeId(this.message().sticker!.id)]);
  }
  readonly selecting = input(false);
  readonly selected = input(false);
  readonly selectable = input(true);
  readonly toggleSelected = output<void>();
  readonly record = input(false);
  readonly savedId = input<SnowflakeID>();
  readonly bundleOpened = output<void>();
  protected readonly origin = computed(() =>
    showsForwardOrigin(this.message()) ? this.message().forwardedFrom : undefined,
  );
  protected openBundle() {
    const message = this.message();
    if (!this.canOpenBundle()) return;
    if (this.record()) {
      if (this.preview() || message.forwardedBundleId != null) this.bundleOpened.emit();
    } else if (this.savedId() != null) {
      void this.router.navigate(['/chats/saved', decodeId(this.savedId()!), 'forwarded']);
    } else if (this.canInteract() && message.id != null) {
      void this.router.navigate([
        '/chats/chat',
        decodeId(message.chatId),
        'message',
        decodeId(message.id),
        'forwarded',
      ]);
    }
  }
  readonly own = input.required<boolean>();
  readonly first = input(true);
  readonly last = input(true);
  protected readonly showAvatar = computed(() => this.last() || this.showAllAvatars());
  readonly showAllAvatars = input(false);
  readonly showDetails = input(true);
  readonly stickyAvatar = input(false);
  readonly preview = input(false);
  readonly allowPreviewBundle = input(false);
  protected readonly canOpenBundle = computed(
    () =>
      !this.selecting() &&
      (this.preview()
        ? this.record() && this.allowPreviewBundle()
        : this.canInteract() || this.savedId() != null || this.record()),
  );
  readonly interactive = input(true);
  readonly contextMenu = input(false);
  readonly inviteResult = input<InviteCardResult>();
  private readonly inviteCard = viewChild(InviteCard);
  readonly outgoingId = input<string>();
  protected readonly canInteract = computed(
    () => this.interactive() && !this.preview() && !this.selecting() && this.message().id != null,
  );
  protected readonly canMenu = computed(
    () =>
      !this.preview() &&
      !this.selecting() &&
      !this.record() &&
      (this.contextMenu() ||
        (this.message().messageType !== MessageType.system && (this.canInteract() || !!this.outgoingId()))),
  );
  readonly delivery = input<MessageDelivery>();
  /** The active DM scope's authorized peer receipt covers this confirmed outgoing message. */
  readonly read = input(false);
  readonly busy = input(false);
  readonly uploads = input<readonly AttachmentUpload[]>([]);
  protected readonly hasUploadFailure = computed(() => this.uploads().some((upload) => !!upload.state().error));
  readonly retryUpload = output<AttachmentUpload>();
  readonly removeUpload = output<AttachmentUpload>();
  readonly retry = output<void>();
  protected readonly Delivery = MessageDelivery;
  protected readonly status = computed(() => {
    if (!this.own() || this.record()) return;
    const delivery = this.delivery() ?? (this.message().id != null ? MessageDelivery.Sent : undefined);
    if (delivery !== MessageDelivery.Sending) return delivery;
    return this.uploads().some((upload) => {
      const status = upload.state().status;
      return status === UploadStatus.Processing || status === UploadStatus.Uploading;
    })
      ? MessageDelivery.Uploading
      : MessageDelivery.Sending;
  });
  readonly canReply = input(true);
  readonly pendingCreate = input(false);
  readonly localRecallRetry = input(false);
  readonly retryDisabled = input(false);
  readonly groupChatWriteDisabled = input(false);
  readonly canMention = input(false);
  readonly mention = output<MessageContent['sender']>();
  readonly canOpenThread = input(false);
  readonly reply = output<T>();
  readonly allowOriginalReplyJump = input(false);
  readonly jumpDisabled = input(false);
  readonly jump = output<SnowflakeID>();
  readonly openThread = output<SnowflakeID>();
  readonly menu = output<MessageMenuSelection>();
  readonly react = output<string>();
  private press?: { pointerId: number; x: number; y: number; timer: ReturnType<typeof setTimeout> };
  private longPressed = false;
  protected readonly swipe = signal(0);
  protected readonly dragging = signal(false);
  protected readonly burst = signal(false);
  protected readonly progress = computed(() => Math.min(this.swipe() / 60, 1));
  // Fill only starts after 50% of the threshold — maps progress [0.5,1] → [0,1]
  protected readonly fillProgress = computed(() => Math.max(0, this.progress() * 2 - 1));
  private touch?: { x: number; y: number; horizontal: boolean };
  protected startSwipe(event: PointerEvent) {
    if (
      event.pointerType !== 'touch' ||
      !event.isPrimary ||
      !this.canReply() ||
      !this.canInteract() ||
      this.message().isDeleted
    )
      return;
    if ((event.target as HTMLElement).closest('audio, video')) return;
    this.longPressed = false;
    this.touch = { x: event.clientX, y: event.clientY, horizontal: false };
  }
  protected moveSwipe(event: PointerEvent) {
    this.movePress(event);
    const touch = this.touch;
    if (!touch) return;
    const dx = touch.x - event.clientX;
    const dy = Math.abs(event.clientY - touch.y);
    if (!touch.horizontal) {
      if (dy > 10 && dy >= Math.abs(dx)) {
        this.touch = undefined;
        return;
      }
      if (dx < 10 || dx <= dy) return;
      touch.horizontal = true;
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
      this.cancelPress();
      this.dragging.set(true);
    }
    const offset = Math.max(0, Math.min(dx, 80));
    if (offset >= 60 && this.swipe() < 60) this.burst.set(true);
    this.swipe.set(offset);
  }
  protected endSwipe(cancelled = false) {
    this.cancelPress();
    if (this.touch?.horizontal) {
      this.longPressed = true;
      if (!cancelled && this.canInteract() && this.swipe() >= 60) this.reply.emit(this.message());
    }
    this.touch = undefined;
    this.dragging.set(false);
    this.swipe.set(0);
  }
  protected readonly name = computed(() => this.message().sender.name ?? String(this.message().sender.uid));
  protected readonly senderColors = computed(() => userColors(this.name()));
  protected readonly hasMedia = computed(() => {
    const message = this.message();
    return !message.isDeleted && (message.attachments.length > 0 || !!message.sticker);
  });
  protected readonly isSticker = computed(
    () => !this.message().isDeleted && this.message().messageType === MessageType.sticker,
  );
  protected readonly forwardedReplyCount = computed(() => {
    const message = this.message();
    return message.isDeleted ? undefined : message.forwardedThreadReplyCount;
  });
  protected readonly mediaOverlay = computed(
    () => this.hasMedia() && this.forwardedReplyCount() == null && mediaOverlay(this.message()),
  );
  // Voice bars are transparent controls: they carry the overlaid time but keep the bubble's own padding and tail.
  protected readonly mediaOnly = computed(
    () => this.mediaOverlay() && !this.origin() && this.message().messageType !== MessageType.audio,
  );
  protected readonly reactions = computed(() => {
    const message = this.message();
    return message.isDeleted || !message.reactions?.length
      ? []
      : visibleReactions(message.reactions, this.blockedReactors());
  });
  protected readonly threadInfo = computed(() => {
    const message = this.message();
    return this.canOpenThread() && message.id != null && !message.replyRootId ? message.threadInfo : undefined;
  });
  protected readonly quoted = computed(() => {
    const message = this.message();
    return message.isDeleted ? undefined : message.replyToMessage;
  });
  protected readonly replyIcon = arrowUndoOutline;
  protected readonly retryIcon = alertCircleOutline;
  protected readonly topicIcon = chatbubbles;

  constructor() {
    // Keep short text inline beside its timestamp. Observe its container until
    // folded, then also measure the full block inside the clipped wrapper.
    afterRenderEffect({
      read: (cleanup) => {
        const body = this.foldable() && this.bodyText()?.nativeElement;
        if (!body) {
          this.longText.set(false);
          return;
        }
        const measure = () => {
          const limit = parseFloat(getComputedStyle(body).lineHeight) * this.textRows;
          this.longText.set(body.getBoundingClientRect().height > limit + 0.5);
        };
        const observer = new ResizeObserver(measure);
        observer.observe(this.bodyContainer()!.nativeElement);
        observer.observe(body);
        cleanup(() => observer.disconnect());
        measure();
      },
    });
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const suppressClick = (event: MouseEvent) => {
      if (this.selecting()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (this.selectable()) this.toggleSelected.emit();
        return;
      }
      if (this.preview() && (event.target as Element).closest('.message-text')) return;
      if (this.preview() || (this.longPressed && event.detail > 0)) {
        this.longPressed = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    host.addEventListener('click', suppressClick, true);
    inject(DestroyRef).onDestroy(() => {
      this.cancelPress();
      host.removeEventListener('click', suppressClick, true);
    });
  }

  protected showThread() {
    const id = this.message().id;
    if (this.canInteract() && id != null) this.openThread.emit(id);
  }

  protected showMenu(event: Event, element: HTMLElement) {
    if (!this.canMenu()) return;
    event.preventDefault();
    this.cancelPress();
    if (!this.longPressed) this.emitMenu(element, event instanceof MouseEvent ? event : undefined);
  }

  protected startPress(event: PointerEvent, element: HTMLElement) {
    this.cancelPress();
    this.longPressed = false;
    if (!this.canMenu() || event.pointerType !== 'touch' || !event.isPrimary) return;
    this.press = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        this.press = undefined;
        this.longPressed = true;
        this.emitMenu(element, event);
      }, 350),
    };
  }

  protected movePress(event: PointerEvent) {
    const press = this.press;
    if (
      press?.pointerId === event.pointerId &&
      (Math.abs(event.clientX - press.x) > 10 || Math.abs(event.clientY - press.y) > 10)
    ) {
      this.cancelPress();
    }
  }

  protected cancelPress() {
    clearTimeout(this.press?.timer);
    this.press = undefined;
  }

  private emitMenu(element: HTMLElement, event?: MouseEvent) {
    const message = this.message();
    if (!this.canMenu()) return;
    this.menu.emit({
      messageId: message.id,
      clientGeneratedId: this.outgoingId(),
      inviteResult: this.inviteCard()?.state,
      element,
      rect: element.getBoundingClientRect(),
      point: event ? { x: event.clientX, y: event.clientY } : undefined,
      own: this.own(),
    });
  }
}
