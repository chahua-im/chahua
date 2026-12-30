import { createAnimation, type AnimationBuilder } from '@ionic/angular';

export function reducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

const easing = 'cubic-bezier(0.32, 0.72, 0, 1)';
const pageDuration = 240;

export function commonGroupPage(direction: 'forward' | 'back'): AnimationBuilder {
  return (_base, { enteringEl, leavingEl }) => {
    const forward = direction === 'forward';
    // The panel covers the rest of the screen while the group moves underneath it.
    const animation = createAnimation()
      .addElement(forward ? enteringEl : leavingEl!)
      .duration(pageDuration)
      .easing(easing)
      .fromTo(
        'transform',
        forward ? 'translateX(30%)' : 'translateX(0)',
        forward ? 'translateX(0)' : 'translateX(30%)',
      );
    if (forward) animation.beforeRemoveClass('ion-page-invisible');
    return animation;
  };
}

/** A page covers its parent on entry and reveals it on return. */
export function panelSlide(element: HTMLElement, entering: boolean, backwards: boolean) {
  const edge = entering === backwards ? '-30%' : '100%';
  return createAnimation()
    .addElement(element)
    .duration(200)
    .easing(easing)
    .beforeStyles({ 'pointer-events': 'none', 'z-index': entering === backwards ? '0' : '1' })
    .afterClearStyles(['pointer-events', 'z-index', 'transform'])
    .fromTo(
      'transform',
      entering ? `translateX(${edge})` : 'translateX(0)',
      entering ? 'translateX(0)' : `translateX(${edge})`,
    );
}

const panelEdge = {
  page: 'translateX(100%)',
  task: 'translateY(100%)',
  child: 'translateX(100%)',
  commonGroup: 'translateX(-100%)',
};
export type PanelMotion = keyof typeof panelEdge;

/** Measure the presented wrapper: Ionic also uses viewport height to decide whether a modal is inset. */
export function panelModalAnimation(element: HTMLElement, entering: boolean, motion: PanelMotion) {
  const root = element.shadowRoot!;
  const wrapper = root.querySelector<HTMLElement>('.modal-wrapper')!;
  const centered = wrapper.offsetWidth < element.clientWidth || wrapper.offsetHeight < element.clientHeight;
  const start = centered ? 'scale(0.96)' : panelEdge[motion];
  const end = centered ? 'scale(1)' : 'translate(0)';
  const duration = centered
    ? entering
      ? 180
      : 140
    : motion === 'child' || (motion === 'task' && !entering)
      ? 200
      : pageDuration;
  const animation = createAnimation()
    .addElement(wrapper)
    .duration(reducedMotion() ? 0 : duration)
    .easing(centered ? 'ease-out' : easing)
    .fromTo('transform', entering ? start : end, entering ? end : start);
  if (centered) animation.fromTo('opacity', entering ? '0' : '1', entering ? '1' : '0');
  else animation.beforeStyles({ opacity: '1' });
  const backdrop = root.querySelector('ion-backdrop');
  if (backdrop)
    animation.addAnimation(
      createAnimation()
        .addElement(backdrop)
        .fromTo('opacity', entering ? '0' : 'var(--backdrop-opacity)', entering ? 'var(--backdrop-opacity)' : '0'),
    );
  return animation;
}

/** Animate two retained pages. Leave [hidden] under Angular's control, including during rapid reversals. */
export function switchPages(from: HTMLElement, to: HTMLElement, backwards: boolean, nested = false) {
  if (reducedMotion()) return;
  const direction = backwards ? -1 : 1;
  const options = { duration: nested ? 200 : 180, easing: nested ? easing : 'ease-out' };
  const start = nested && backwards ? -30 : direction * 100;
  const end = nested && !backwards ? -30 : -direction * 100;
  const top = backwards ? from : to;
  from.classList.add('sliding-out');
  if (nested) top.style.zIndex = '1';
  const leaving = from.animate([{ transform: 'translateX(0)' }, { transform: `translateX(${end}%)` }], options);
  const entering = to.animate([{ transform: `translateX(${start}%)` }, { transform: 'translateX(0)' }], options);
  const finish = () => {
    from.classList.remove('sliding-out');
    if (nested) top.style.removeProperty('z-index');
  };
  leaving.onfinish = finish;
  return () => {
    leaving.onfinish = null;
    leaving.cancel();
    entering.cancel();
    finish();
  };
}
