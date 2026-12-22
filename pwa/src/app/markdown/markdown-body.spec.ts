import { vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { MarkdownBody } from './markdown-body';
import { renderMarkdownText } from './nodes';

describe('MarkdownBody presentation', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  function render(text: string) {
    const fixture = TestBed.createComponent(MarkdownBody);
    fixture.componentRef.setInput('nodes', renderMarkdownText(text));
    fixture.detectChanges();
    return fixture;
  }

  it('applies component styles to dynamically rendered descendants', () => {
    const fixture = render('> **quote**\n\n```\ncode\n```');
    const host = fixture.nativeElement as HTMLElement;
    const scope = host
      .querySelector('p')!
      .getAttributeNames()
      .find((name) => name.startsWith('_ngcontent-'));
    expect(scope).toBeDefined();
    for (const element of host.querySelectorAll('*')) expect(element.hasAttribute(scope!)).toBe(true);
  });

  it('highlights a language alias while preserving code text and escaping HTML', () => {
    const code = 'const html = "<img src=x onerror=alert(1)>";\n';
    const fixture = render('```js\n' + code + '```');
    const element = (fixture.nativeElement as HTMLElement).querySelector('pre code')!;
    expect(element.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(element.textContent).toBe(code);
    expect(element.querySelector('img')).toBeNull();

    fixture.componentRef.setInput('nodes', renderMarkdownText('```rust\nlet value = 42;\n```'));
    fixture.detectChanges();
    const updated = (fixture.nativeElement as HTMLElement).querySelector('pre code')!;
    expect(updated.querySelector('.hljs-keyword')?.textContent).toBe('let');
    expect(updated.textContent).toBe('let value = 42;\n');
  });

  it.each(['', 'unknown-language', 'text'])('keeps %s code blocks plain', (language) => {
    const fixture = render('```' + language + '\nconst value = 42;\n```');
    const code = (fixture.nativeElement as HTMLElement).querySelector('pre code')!;
    expect(code.querySelector('[class^="hljs-"]')).toBeNull();
    expect(code.textContent).toBe('const value = 42;\n');
  });

  it('offers code breaks across tokens and preserves multiline highlighting and whitespace', () => {
    const source = '\tuser?.profile.get(id,other)&&count>=3.14;\n\n/* start\n  end */\n';
    const fixture = render('```js\n' + source + '```');
    const code = (fixture.nativeElement as HTMLElement).querySelector('pre code')!;
    const lines = code.querySelectorAll<HTMLElement>('.code-line');
    expect(lines).toHaveLength(4);
    expect(lines[0].style.getPropertyValue('--indent')).toBe('8ch');
    expect(lines[1].textContent).toBe('\n');
    expect(lines[2].querySelector('.hljs-comment')?.textContent).toBe('/* start\n');
    expect(lines[3].querySelector('.hljs-comment')?.textContent).toBe('end */');
    expect(code.textContent).toBe(source);
    const marked = lines[0].cloneNode(true) as HTMLElement;
    for (const hint of marked.querySelectorAll('wbr')) hint.replaceWith('|');
    expect(marked.textContent).toBe('\tuser|?.profile|.get(id,|other)|&&count|>=3.14;\n');
  });

  const hasLayout = document.documentElement.clientWidth > 0;

  function renderMethodCall() {
    const fixture = render('```\n    userService.getUserProfile(id)\n```');
    const code = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('pre code')!;
    const hint = code.querySelector('wbr')!;
    return { code, hint };
  }

  it('preserves indentation and inserts a break before a method call', () => {
    const { code, hint } = renderMethodCall();
    expect(code.querySelector<HTMLElement>('.code-line')!.style.getPropertyValue('--indent')).toBe('4ch');
    expect(code.querySelector('.code-indent')?.textContent).toBe('    ');
    expect(hint.nextSibling?.textContent).toBe('.getUserProfile(id)\n');
  });

  it.runIf(hasLayout)('indents a wrapped method call two columns beyond its source indentation', () => {
    const { code, hint } = renderMethodCall();
    code.style.width = '26ch';
    const range = document.createRange();
    range.selectNodeContents(hint.previousSibling!);
    const start = range.getBoundingClientRect();
    range.selectNodeContents(hint.nextSibling!);
    const continuation = range.getBoundingClientRect();
    expect(continuation.top).toBeGreaterThan(start.top);
    expect(continuation.left - start.left).toBeCloseTo((2 * code.getBoundingClientRect().width) / 26, 0);
  });

  function renderLongLines() {
    const source = 'const value = "' + 'a'.repeat(160) + '";\n';
    const fixture = render('```js\n' + source + '```\n```\nsecond\n```');
    fixture.componentRef.setInput('blocks', true);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    host.style.width = '220px';
    const [first, second] = host.querySelectorAll('pre');
    const wrap = host.querySelector<HTMLButtonElement>('.code-wrap')!;
    return { source, host, first, second, wrap };
  }

  it.runIf(hasLayout)('scrolls horizontally only while wrapping is disabled', () => {
    const { first, wrap } = renderLongLines();
    expect(first.clientWidth).toBeGreaterThan(0);
    expect(first.scrollWidth).toBe(first.clientWidth);
    wrap.click();
    expect(first.scrollWidth).toBeGreaterThan(first.clientWidth);
    first.scrollLeft = 80;
    expect(first.scrollLeft).toBe(80);
    wrap.click();
    expect(first.scrollWidth).toBe(first.clientWidth);
    expect(first.scrollLeft).toBe(0);
  });

  it('wraps long lines by default and toggles only the selected block in place', () => {
    const { host, source, first, second, wrap } = renderLongLines();
    const keyword = first.querySelector('.hljs-keyword')!;
    const outer = vi.fn();
    for (const type of ['pointerdown', 'contextmenu', 'click']) host.addEventListener(type, outer);
    expect(getComputedStyle(first).whiteSpace).toBe('pre-wrap');
    expect(getComputedStyle(first).overflowWrap).toBe('anywhere');
    expect(wrap.title).toBe('关闭自动换行');

    wrap.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    wrap.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    wrap.click();
    expect(outer).not.toHaveBeenCalled();
    expect(wrap.title).toBe('开启自动换行');
    expect(getComputedStyle(first).whiteSpace).toBe('pre');
    expect(getComputedStyle(second).whiteSpace).toBe('pre-wrap');
    wrap.click();
    expect(getComputedStyle(first).whiteSpace).toBe('pre-wrap');
    expect(first.querySelector('.hljs-keyword')).toBe(keyword);
    expect(first.querySelector('code')?.textContent).toBe(source);
  });

  it('copies only the chosen block verbatim without opening the message menu', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const code = '\tconst html = view.render("<b>raw</b>",options);  \n\n// **literal** @[uid:2]\n';
    const fixture = render('```js\n' + code + '```\n```\nsecond\n```');
    const host = fixture.nativeElement as HTMLElement;
    const outerClick = vi.fn();
    const outerPointer = vi.fn();
    host.addEventListener('click', outerClick);
    host.addEventListener('pointerdown', outerPointer);
    const buttons = host.querySelectorAll<HTMLButtonElement>('.code-copy');
    host.querySelector<HTMLButtonElement>('.code-wrap')!.click();
    buttons[0].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    buttons[0].click();
    expect(writeText).toHaveBeenCalledWith(code);
    await vi.waitFor(() => expect(buttons[0].disabled).toBe(false), { interval: 1 });
    buttons[1].click();
    expect(writeText).toHaveBeenLastCalledWith('second\n');
    expect(outerClick).not.toHaveBeenCalled();
    expect(outerPointer).not.toHaveBeenCalled();
  });

  it('allows retry after clipboard failure and confirms only a successful write', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const fixture = render('```text\nretry\n```');
    const button = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.code-copy')!;
    button.click();
    await vi.waitFor(() => expect(button.disabled).toBe(false), { interval: 1 });
    const failureIcon = button.querySelector('path')!.getAttribute('d');
    button.click();
    await vi.waitFor(() => expect(button.disabled).toBe(false), { interval: 1 });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(button.querySelector('path')!.getAttribute('d')).not.toBe(failureIcon);
  });

  it('disables both code actions in an inactive preview', () => {
    const fixture = render('```js\ncode\n```');
    fixture.componentRef.setInput('codeActionsEnabled', false);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.code-wrap:disabled')).not.toBeNull();
    expect(host.querySelector('.code-copy:disabled')).not.toBeNull();
  });
  it('keeps inline code plain', () => {
    const fixture = render('`const value = 42;`');
    expect((fixture.nativeElement as HTMLElement).querySelector('.hljs')).toBeNull();
  });

  it('breaks bare URLs more freely while preserving link labels, code and the original address', () => {
    const url = 'https://example.com/longpathname?token=abcdefghijklmnopqrstuvwxyz&view=full#details';
    const fixture = render(`看看这个链接：${url}\n[查看文档](${url})\n\`${url}\`\n\n\`\`\`\n${url}\n\`\`\``);
    const host = fixture.nativeElement as HTMLElement;
    const [raw, labeled] = host.querySelectorAll('a');
    expect(getComputedStyle(raw).wordBreak).toBe('break-all');
    expect(raw.textContent).toBe(url);
    expect(raw.getAttribute('href')).toBe(url);
    expect(getComputedStyle(labeled).wordBreak).not.toBe('break-all');
    expect(labeled.textContent).toBe('查看文档');
    expect(labeled.getAttribute('href')).toBe(url);
    expect(host.querySelectorAll('.raw-url')).toHaveLength(1);
    expect(host.querySelector('code')?.textContent).toBe(url);
    expect(host.querySelector('pre code')?.textContent).toBe(url + '\n');
  });

  it('reveals a hidden link before allowing navigation', () => {
    const fixture = render('||[secret](https://example.com/secret)||');
    const host = fixture.nativeElement as HTMLElement;
    const spoiler = host.querySelector('.spoiler')!;
    const link = host.querySelector('a')!;
    let followed = 0;
    link.addEventListener('click', (event) => {
      event.preventDefault();
      followed++;
    });
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(spoiler.classList.contains('revealed')).toBe(true);
    expect(followed).toBe(0);
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(followed).toBe(1);
    spoiler.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(spoiler.classList.contains('revealed')).toBe(false);
  });
});
