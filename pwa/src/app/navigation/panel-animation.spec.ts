import { commonGroupPage, panelModalAnimation, switchPages } from './panel-animation';

function modal(width: number, height: number, panelWidth: number, panelHeight: number) {
  const host = document.createElement('div');
  Object.defineProperties(host, { clientWidth: { value: width }, clientHeight: { value: height } });
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<ion-backdrop></ion-backdrop><div class="modal-wrapper"></div>';
  Object.defineProperties(root.querySelector('.modal-wrapper')!, {
    offsetWidth: { value: panelWidth },
    offsetHeight: { value: panelHeight },
  });
  return host;
}

describe('Panel motion', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [600, 900],
    [1200, 600],
    [600, 600],
  ])('scales dialogs inset on either axis (%i × %i in 1200 × 900)', (width, height) => {
    const host = modal(1200, 900, width, height);
    for (const kind of ['page', 'task', 'child'] as const) {
      const enter = panelModalAnimation(host, true, kind);
      const leave = panelModalAnimation(host, false, kind);
      expect(enter.getDuration()).toBe(180);
      expect(leave.getDuration()).toBe(140);
      expect(enter.getKeyframes()[0]).toMatchObject({ transform: 'scale(0.96)', opacity: '0' });
      expect(leave.getKeyframes()[1]).toMatchObject({ transform: 'scale(0.96)', opacity: '0' });
    }
  });

  it.each([
    ['task', 'Y', 240],
    ['child', 'X', 200],
    ['page', 'X', 240],
  ] as const)('pairs full screen %s motion with the same exit edge even in short windows', (kind, axis, duration) => {
    const host = modal(1280, 550, 1280, 550);
    const enter = panelModalAnimation(host, true, kind);
    const leave = panelModalAnimation(host, false, kind);
    expect(enter.getDuration()).toBe(duration);
    expect(enter.getKeyframes()[0]['transform']).toBe(`translate${axis}(100%)`);
    expect(leave.getKeyframes()[1]['transform']).toBe(enter.getKeyframes()[0]['transform']);
    expect(leave.getDuration()).toBe(kind === 'page' ? 240 : 200);
  });

  it('skips page movement and dialog zoom with reduced motion', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const host = modal(1024, 800, 600, 600);
    expect(panelModalAnimation(host, true, 'page').getDuration()).toBeLessThanOrEqual(1);
    expect(switchPages(host, document.createElement('div'), false)).toBeUndefined();
    expect(host.classList.contains('sliding-out')).toBe(false);
  });

  it.each(['forward', 'back'] as const)('moves the common list and the group together on %s', (direction) => {
    const host = modal(390, 844, 390, 844);
    const enteringEl = document.createElement('div');
    const leavingEl = document.createElement('div');
    const list = panelModalAnimation(host, direction === 'back', 'commonGroup');
    const group = commonGroupPage(direction)(host, { enteringEl, leavingEl });
    const edge = direction === 'forward' ? 1 : 0;
    expect(list.getKeyframes()[edge]['transform']).toBe('translateX(-100%)');
    expect(group.getKeyframes()[1 - edge]['transform']).toBe('translateX(30%)');
    expect(group.elements).toEqual([direction === 'forward' ? enteringEl : leavingEl]);
    expect(group.getDuration()).toBe(list.getDuration());
    expect(group.getEasing()).toBe(list.getEasing());
  });
});
