import { Directive, ElementRef, inject, input } from '@angular/core';
import { panelModalAnimation, type PanelMotion } from './panel-animation';

@Directive({ selector: 'ion-modal[appPanelMotion]' })
export class PanelModalMotion {
  readonly appPanelMotion = input.required<PanelMotion>();

  constructor() {
    const modal = inject<ElementRef<HTMLIonModalElement>>(ElementRef).nativeElement;
    modal.enterAnimation = (element) => panelModalAnimation(element, true, this.appPanelMotion());
    modal.leaveAnimation = (element) => panelModalAnimation(element, false, this.appPanelMotion());
  }
}
