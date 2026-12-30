import {
  ApplicationRef,
  type ComponentRef,
  computed,
  createComponent,
  DestroyRef,
  Directive,
  effect,
  ElementRef,
  EnvironmentInjector,
  inject,
  input,
  output,
  Service,
  signal,
  untracked,
} from '@angular/core';
import type { StickerSummary } from '../../../generated/models';
import { SidebarFrame } from '../../layout/sidebar-frame';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { SessionStore } from '../../session/session-store';
import { StickerPicker } from '../sticker-picker/sticker-picker';

/** Ionic can keep several composers alive. Only the current one hosts the open library. */
@Service()
class OpenStickerLibrary {
  private readonly app = inject(ApplicationRef);
  private readonly injector = inject(EnvironmentInjector);
  private readonly panels = inject(PanelNavigation);
  private readonly session = inject(SessionStore);
  readonly uid = computed(() => this.session.user()?.uid);
  private account?: number;
  private view?: ComponentRef<StickerPicker>;
  private owner?: StickerLibrary;
  private frame?: SidebarFrame;
  private readonly suspendedFor = signal<string | undefined>(undefined);
  private readonly keep = computed(
    () =>
      this.panels.stickersOpen() || (this.suspendedFor() != null && this.suspendedFor() === this.panels.conversation()),
  );

  constructor() {
    effect(() => {
      const keep = this.keep();
      if (this.uid() !== this.account || (!keep && !this.frame)) this.dispose();
    });
    inject(DestroyRef).onDestroy(() => this.dispose());
  }

  attach(owner: StickerLibrary, host: HTMLElement, grouped: boolean, uid: number) {
    if (this.account !== uid) this.dispose();
    this.suspendedFor.set(undefined);
    const moved = !!this.view && this.owner !== owner;
    if (this.view) {
      // A new host or layout invalidates the menu position and any pending gesture.
      this.view.instance.resetLibraryInteraction();
    } else {
      this.account = uid;
      this.view = createComponent(StickerPicker, { environmentInjector: this.injector });
      this.view.setInput('embedded', true);
      this.view.instance.interacted.subscribe(() => {
        if (this.owner) this.panels.useStickerLibrary();
      });
      this.view.instance.selected.subscribe((sticker) => this.owner?.selected.emit(sticker));
      this.app.attachView(this.view.hostView);
    }
    this.view.setInput('grouped', grouped);
    if (this.owner !== owner) {
      if (moved) {
        this.frame?.skipNextAnimation();
        owner.frame.skipNextAnimation();
        this.view.instance.resumeLibrary();
      }
      this.owner = owner;
      this.frame = owner.frame;
      host.append(this.view.location.nativeElement);
    }
    return this.view.instance;
  }

  release(owner: StickerLibrary) {
    if (this.owner !== owner) return;
    this.owner = undefined;
    this.view?.instance.suspendLibrary();
    const frame = owner.frame;
    // A default sidebar disappears at the breakpoint. Keep its loaded grid offscreen
    // until this chat is left or the user opens it again.
    if (frame.docked() && !this.panels.largeScreen()) {
      this.suspendedFor.set(this.panels.conversation());
      frame.skipNextAnimation();
    }
    const finish = () => {
      if (this.frame !== frame) return;
      this.frame = undefined;
      if (!this.keep()) this.dispose();
    };
    // Without leave animations Angular has already removed the frame.
    if (this.view?.location.nativeElement.isConnected) frame.afterLeave = finish;
    else finish();
  }

  private dispose() {
    this.suspendedFor.set(undefined);
    this.view?.destroy();
    this.view = undefined;
    this.owner = undefined;
    this.frame = undefined;
  }
}

@Directive({ selector: '[appStickerLibrary]' })
export class StickerLibrary {
  readonly frame = inject(SidebarFrame);
  readonly grouped = input.required<boolean>();
  readonly selected = output<StickerSummary>();
  picker?: StickerPicker;

  constructor() {
    const library = inject(OpenStickerLibrary);
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    effect(() => {
      const grouped = this.grouped();
      const uid = library.uid();
      this.picker = uid == null ? undefined : untracked(() => library.attach(this, host, grouped, uid));
    });
    inject(DestroyRef).onDestroy(() => library.release(this));
  }
}
