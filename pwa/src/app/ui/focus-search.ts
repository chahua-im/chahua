import { afterNextRender, Directive, ElementRef, inject } from '@angular/core';

// Ionic may still be creating the native input when Angular finishes rendering the bar.
export async function focusSearch(bar: HTMLIonSearchbarElement) {
  await bar.getInputElement();
  if (bar.isConnected) await bar.setFocus();
}

@Directive({ selector: 'ion-searchbar[appFocusSearch]' })
export class FocusSearch {
  constructor() {
    const bar = inject<ElementRef<HTMLIonSearchbarElement>>(ElementRef);
    afterNextRender(() => void focusSearch(bar.nativeElement));
  }
}
