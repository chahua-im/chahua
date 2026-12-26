import { DestroyRef, Directive, ElementRef, inject, input, output } from '@angular/core';

@Directive({
  selector: '[appContextPress]',
  host: {
    '(contextmenu)': 'contextMenu($event)',
    '[style.-webkit-touch-callout]': "appContextPress() ? 'none' : null",
    '[style.user-select]': "appContextPress() ? 'none' : null",
    '(pointerdown)': 'start($event)',
    '(pointermove)': 'move($event)',
    '(pointerup)': 'cancel()',
    '(touchend)': 'finishTouch($event)',
    '(pointercancel)': 'cancel()',
    '(pointerleave)': 'cancel()',
    '(dragstart)': 'cancel()',
  },
})
export class ContextPress {
  readonly appContextPress = input(false);
  readonly contextPress = output<MouseEvent>();
  private press?: { x: number; y: number; timer: ReturnType<typeof setTimeout> };
  private handled = false;

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const suppressClick = (event: MouseEvent) => {
      if (!this.handled) return;
      this.handled = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    host.addEventListener('click', suppressClick, true);
    inject(DestroyRef).onDestroy(() => {
      this.cancel();
      host.removeEventListener('click', suppressClick, true);
    });
  }

  protected contextMenu(event: MouseEvent) {
    if (!this.appContextPress()) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
    if (!this.handled) this.contextPress.emit(event);
    this.handled = true;
  }

  protected start(event: PointerEvent) {
    this.cancel();
    this.handled = false;
    if (!this.appContextPress() || !event.isPrimary || event.button !== 0) return;
    // The host owns this press, even when nested in a swipeable message.
    event.stopPropagation();
    if (event.pointerType !== 'touch') return;
    this.press = {
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        this.press = undefined;
        if (!this.appContextPress()) return;
        this.handled = true;
        this.contextPress.emit(event);
      }, 350),
    };
  }

  protected move(event: PointerEvent) {
    if (this.press && (Math.abs(event.clientX - this.press.x) > 10 || Math.abs(event.clientY - this.press.y) > 10))
      this.cancel();
  }

  protected finishTouch(event: TouchEvent) {
    // A popover can appear under the finger before release. Its backdrop would receive the synthetic click.
    if (this.handled) event.preventDefault();
  }

  protected cancel() {
    clearTimeout(this.press?.timer);
    this.press = undefined;
  }
}
