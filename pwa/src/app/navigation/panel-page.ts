import { NgComponentOutlet } from '@angular/common';
import {
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  type Type,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { IonButton, IonButtons, IonContent, IonHeader, IonSpinner, IonToolbar } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../generated/rpc-api';
import { FriendRequestDirection, type StickerSummary } from '../../generated/models';
import { ContentScrollbars } from '../scrolling/content-scrollbars';
import { encodeId } from '../api/snowflake-id';
import { ChatDetails, DetailView } from '../chats/chat-details/chat-details';
import { StartChat } from '../chats/start-chat/start-chat';
import { ChatStore } from '../chats/chat-store';
import { ChatListStore } from '../chats/chat-list-store';
import { ConversationPage } from '../conversations/page/conversation.page';
import { ThreadRootStatus } from '../conversations/page/thread';
import { ModalButton } from '../ui/modal-button';
import { MediaViewer, type DraftMediaSelection, type ViewerMedia } from '../messages/media-viewer/media-viewer';
import { StickerPicker } from '../messages/sticker-picker/sticker-picker';
import { panelComponents } from '../panel-routes';
import { hasPanelViews, matchPanel, PanelContent, panelInputs } from './panel-definitions';
import { PanelNavigation, panelIdentity } from './panel-navigation';

@Component({
  selector: 'app-panel-page',
  host: { class: 'ion-page' },
  imports: [
    ContentScrollbars,
    ModalButton,
    NgComponentOutlet,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonSpinner,
    IonToolbar,
    TranslocoPipe,
  ],
  template: `
    @if (content(); as page) {
      @if (!sourcePreviewLost()) {
        @for (entry of [page]; track entry.component === mediaViewer ? entry : entry.component) {
          <ng-container *ngComponentOutlet="entry.component; inputs: inputs()" />
        }
      }
    } @else {
      <ion-header>
        <ion-toolbar>
          @if (panels.showBack() || path() !== identity(path())) {
            <ion-buttons slot="start">
              <app-modal-button back (pressed)="panels.back()" />
            </ion-buttons>
          }
          @if (panels.showClose() || path() !== identity(path())) {
            <ion-buttons slot="end">
              <app-modal-button (pressed)="panels.close()" />
            </ion-buttons>
          }
        </ion-toolbar>
      </ion-header>
      <ion-content appScrollbars>
        @if (failed()) {
          <p class="ion-padding">{{ 'chats.link.failed' | transloco }}</p>
          <ion-button fill="clear" (click)="load()">{{ 'common.retry' | transloco }}</ion-button>
        } @else {
          <div class="loading-status"><ion-spinner /></div>
        }
      </ion-content>
    }
  `,
})
export class PanelPage {
  readonly path = input.required<string>();
  readonly active = input(true);
  readonly source = input<unknown>();
  protected readonly panels = inject(PanelNavigation);
  protected readonly identity = panelIdentity;
  protected readonly mediaViewer = MediaViewer;
  private readonly router = inject(Router);
  private readonly api = inject(RpcApi);
  private readonly chats = inject(ChatStore);
  private readonly lists = inject(ChatListStore);
  private readonly destroy = inject(DestroyRef);
  private readonly outlet = viewChild(NgComponentOutlet);
  private readonly sourcePreviewAvailable = signal<(() => boolean) | undefined>(undefined);
  private loadedMediaState?: Record<string, unknown>;
  protected readonly sourcePreviewLost = computed(() => this.sourcePreviewAvailable()?.() === false);
  protected readonly content = signal<{ component: Type<unknown>; props: Record<string, unknown> } | undefined>(
    undefined,
  );
  protected readonly failed = signal(false);
  private detailsContext(props: Record<string, unknown>) {
    const source = this.source();
    if (!(source instanceof ConversationPage)) return;
    const context = source.detailsContext();
    return context.chatId === props['chatId'] && context.threadId === props['threadId'] ? context : undefined;
  }

  protected readonly inputs = computed<Record<string, unknown>>(() => {
    let props = this.content()?.props ?? {};
    if (this.content()?.component === ChatDetails || this.content()?.component === StartChat)
      props = { ...props, panelPath: panelIdentity(this.path()) };
    if (this.content()?.component === ChatDetails) {
      props = { ...props, panelActive: this.active() };
      const context = this.detailsContext(props);
      if (context) {
        props = {
          ...props,
          threadRoot: context.threadRoot,
          forwardTopic: context.forwardTopic,
        };
        if (context.threadId) {
          props['panelLoading'] = context.rootStatus === ThreadRootStatus.Loading;
          props['threadUnavailable'] = context.rootStatus === ThreadRootStatus.Unavailable;
          if (context.rootStatus === ThreadRootStatus.Failed) props['retryPanel'] = context.retryRoot;
        }
      } else if (this.failed()) props = { ...props, panelLoading: false, retryPanel: () => this.load() };
    }
    const source = this.source();
    if (this.content()?.component === StickerPicker && source instanceof ConversationPage) {
      const chatId = source.id();
      const threadId = source.threadId();
      props = {
        ...props,
        sendToConversation:
          this.active() && source.canSendSticker()
            ? (sticker: StickerSummary) =>
                this.active() &&
                this.source() === source &&
                source.id() === chatId &&
                source.threadId() === threadId &&
                source.sendSticker(sticker)
            : undefined,
      };
    }
    const view = this.router.parseUrl(this.path()).queryParams['view'];
    return view == null || this.content()?.component !== ChatDetails
      ? props
      : { ...props, view: /^\d+$/.test(view) ? Number(view) : view };
  });
  private version = 0;

  constructor() {
    effect(() => {
      if (panelIdentity(this.path()) === '/media') {
        // A history entry can reopen while the previous media panel is still animating out.
        if (this.active() && this.panels.state() !== this.loadedMediaState) untracked(() => void this.load());
        return;
      }
      // A copied panel chain may include a profile the user never visits.
      if (!this.active() && hasPanelViews(this.path())) return;
      // The wrapper survives internal detail-page changes; the inputs update in place.
      if (!untracked(this.content)) untracked(() => void this.load());
    });
    effect(() => {
      if (this.active() && this.sourcePreviewLost() && this.panels.state() === this.loadedMediaState)
        untracked(() => void this.panels.back());
    });
    let wasActive = false;
    let previousComponent: unknown;
    afterRenderEffect(() => {
      const active = this.active();
      const component = this.outlet()?.componentInstance as { panelResume?: () => void } | undefined;
      // Constructors load initially visible pages. Only an already mounted, hidden
      // page needs refreshing, including a parent first mounted from a copied chain.
      if (active && !wasActive && component && component === previousComponent)
        untracked(() => component.panelResume?.());
      wasActive = active && !!component;
      previousComponent = component;
    });
    this.destroy.onDestroy(() => this.version++);
  }

  protected async load() {
    const version = ++this.version;
    this.failed.set(false);
    this.sourcePreviewAvailable.set(undefined);
    const url = this.router.parseUrl(this.path());
    const segments = url.root.children['primary']?.segments.map((segment) => segment.path) ?? [];
    const route = matchPanel(segments);
    try {
      if (!route) throw new Error('Unknown panel');
      const { definition, params } = route;
      const component = panelComponents[definition.content];
      const props: Record<string, unknown> = { ...definition.props, ...panelInputs(definition, params) };
      // Mount the real overview while the route resolves. Keep its controls and scroll container on completion.
      if (component === ChatDetails) {
        props['view'] ??= DetailView.Info;
        if (definition.content === PanelContent.Profile || params['threadId'])
          this.content.set({ component, props: { ...props, panelLoading: true } });
      }
      if (definition.content === PanelContent.Profile) {
        const uid = Number(params['uid'] ?? url.queryParams['uid']);
        if (!uid) throw new Error('User unavailable');
        if (params['requestId']) {
          const id = encodeId(params['requestId']);
          const request = await firstValueFrom(this.lists.friendRequest(id).pipe(takeUntilDestroyed(this.destroy)));
          if (!request) throw new Error('Request unavailable');
          const user = request.direction === FriendRequestDirection.incoming ? request.from : request.to;
          if (user.uid !== uid) throw new Error('Request peer unavailable');
          props['user'] = user;
          props['friendRequest'] = request;
        } else {
          const read = this.chats.getProfile(uid, params['groupId'] ? encodeId(params['groupId']) : undefined);
          props['user'] = await firstValueFrom(read.result.pipe(takeUntilDestroyed(this.destroy)));
          props['profileReadVersion'] = read.version;
          props['membershipPending'] = read.membershipPending;
        }
      } else if (
        definition.content === PanelContent.ChatDetails &&
        params['id'] &&
        params['threadId'] &&
        !this.detailsContext(props)
      ) {
        // Only standalone topic panels own their root request.
        props['threadRoot'] = await firstValueFrom(
          this.api.messages
            .get({ chatId: encodeId(params['id']), messageId: encodeId(params['threadId']) })
            .pipe(takeUntilDestroyed(this.destroy)),
        );
      } else if (definition.content === PanelContent.Media) {
        const history = (this.loadedMediaState = this.panels.state());
        const state = history as {
          media?: ViewerMedia[] | DraftMediaSelection;
          initial?: number;
        };
        if (state.media && !Array.isArray(state.media)) {
          const source = this.source();
          const selection = state.media;
          const preview =
            source instanceof ConversationPage && 'draftAttachmentId' in selection
              ? source.draftAttachmentPreview(selection.draftAttachmentId)
              : undefined;
          this.sourcePreviewAvailable.set(
            preview ? () => this.source() === source && preview.available() : () => false,
          );
          if (!preview) return;
          props['media'] = preview.media;
          props['initial'] = preview.initial;
        } else {
          if (!state.media?.length) {
            this.content.set(undefined);
            throw new Error('Media unavailable');
          }
          props['media'] = state.media;
          props['initial'] = state.initial ?? 0;
        }
      } else if (
        component === StickerPicker &&
        params['stickerId'] &&
        this.panels.state()?.['stickerPreviewPath'] === this.path()
      ) {
        const source = this.source();
        if (source instanceof ConversationPage) {
          const preview = source.stickerPreview(
            encodeId(params['stickerId']),
            params['packId'] ? encodeId(params['packId']) : undefined,
          );
          if (preview) props['initialPreview'] = preview;
        }
      }
      if (version === this.version && !this.destroy.destroyed) this.content.set({ component, props });
    } catch {
      if (version === this.version && !this.destroy.destroyed) this.failed.set(true);
    }
  }
}
