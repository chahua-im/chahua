import { Component, input, type AnimationCallbackEvent } from '@angular/core';
import { createAnimation } from '@ionic/angular';
import { reducedMotion } from '../navigation/panel-animation';

function slide(element: HTMLElement, entering: boolean) {
  return createAnimation()
    .addElement(element)
    .duration(reducedMotion() ? 0 : 200)
    .easing('ease-out')
    .beforeStyles({ opacity: '1' })
    .fromTo(
      'transform',
      entering ? 'translateX(100%)' : 'translateX(0)',
      entering ? 'translateX(0)' : 'translateX(100%)',
    );
}

function expand(element: HTMLElement, entering: boolean) {
  const height = `${element.offsetHeight}px`;
  return createAnimation()
    .addElement(element)
    .duration(entering ? 200 : 160)
    .easing('ease-out')
    .beforeStyles({ overflow: 'clip', 'pointer-events': 'none' })
    .afterClearStyles(['height', 'overflow', 'pointer-events'])
    .fromTo('height', entering ? '0px' : height, entering ? height : '0px');
}

/** Shared right-column surface; Ionic owns the lifecycle when hosted in a modal. */
@Component({
  selector: 'app-sidebar-frame',
  template: '<ng-content />',
  styleUrl: './sidebar-frame.scss',
  host: {
    '[class.docked]': 'docked()',
    '[class.overlay]': 'overlay()',
    '(animate.enter)': 'animate($event, true)',
    '(animate.leave)': 'animate($event, false)',
  },
})
export class SidebarFrame {
  readonly docked = input(false);
  readonly overlay = input(false);
  static readonly enterModal = (element: HTMLElement) =>
    slide(element.shadowRoot!.querySelector('.modal-wrapper')!, true);
  static readonly leaveModal = (element: HTMLElement) =>
    slide(element.shadowRoot!.querySelector('.modal-wrapper')!, false);
  private finishAnimation?: () => void;
  private skipNext = false;
  // Projected directives can be destroyed while Angular still displays the leaving DOM.
  afterLeave?: () => void;

  // An open sticker grid moving between chat pages stays in the same screen position.
  skipNextAnimation() {
    this.finishAnimation?.();
    this.skipNext = true;
  }

  protected animate(event: AnimationCallbackEvent, entering: boolean) {
    this.finishAnimation?.();
    const complete = () => {
      event.animationComplete();
      if (!entering) this.afterLeave?.();
    };
    if (this.skipNext || this.overlay() || reducedMotion()) {
      this.skipNext = false;
      complete();
      return;
    }
    const element = event.target as HTMLElement;
    const animation = this.docked() ? slide(element, entering) : expand(element, entering);
    this.finishAnimation = () => {
      animation.destroy();
      this.finishAnimation = undefined;
      complete();
    };
    animation.onFinish(this.finishAnimation, { oneTimeCallback: true });
    void animation.play();
  }
}
