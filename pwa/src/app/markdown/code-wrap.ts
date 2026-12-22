import type { Renderer2 } from '@angular/core';

// Spaces are already break opportunities. For compact expressions prefer a
// break after a separator or before a member access or binary operator.
const punctuation = /[,;]|\?\.|\.(?=[$_\p{ID_Start}])|::|->|&&|\|\||\?\?|[!=<>]=+|[+*/%-]=?|=/gu;

function* breakPoints(text: string) {
  for (const { 0: op, index } of text.matchAll(punctuation)) {
    if (op === ',' || op === ';') {
      if (/[^\s,;]/.test(text.charAt(index + 1))) yield index + 1;
    } else if (/[\p{ID_Continue}$)\]}]/u.test(text.charAt(index - 1))) {
      if ((op === '+' || op === '-') && text[index + 1] === op) continue;
      yield index;
    }
  }
}

function indentColumns(spaces: string) {
  let columns = 0;
  for (const char of spaces) columns += char === '\t' ? 8 - (columns % 8) : 1;
  return columns;
}

/** Split the highlighted DOM into logical lines without losing the original newlines. */
export function wrapCodeLines(code: HTMLElement, renderer: Renderer2) {
  const result = code.ownerDocument.createDocumentFragment();
  const tokens = new Map<HTMLElement, HTMLElement>();

  // Reopen nested highlight.js spans on each line of a multiline token.
  function tokenFor(original: HTMLElement): HTMLElement {
    const existing = tokens.get(original);
    if (existing) return existing;
    const span: HTMLElement = renderer.createElement('span');
    span.className = original.className;
    tokenFor(original.parentElement!).append(span);
    tokens.set(original, span);
    return span;
  }

  // Break points refer to the full source, independent of token boundaries.
  const walker = code.ownerDocument.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text;
  let offset = 0;
  let position = 0;
  function appendUntil(end: number, indent?: HTMLElement) {
    while (position < end) {
      const count = Math.min(node.length - offset, end - position);
      const parent = indent ?? tokenFor(node.parentElement!);
      parent.append(renderer.createText(node.data.slice(offset, offset + count)));
      offset += count;
      position += count;
      if (offset === node.length) {
        node = walker.nextNode() as Text;
        offset = 0;
      }
    }
  }

  for (const { 0: text, index } of code.textContent.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line: HTMLElement = renderer.createElement('span');
    line.className = 'code-line';
    result.append(line);
    tokens.clear();
    tokens.set(code, line);
    const spaces = /^[ \t]+/.exec(text)?.[0];
    if (spaces) {
      const indent: HTMLElement = renderer.createElement('span');
      indent.className = 'code-indent';
      line.style.setProperty('--indent', indentColumns(spaces) + 'ch');
      line.append(indent);
      appendUntil(index + spaces.length, indent);
    }
    for (const point of breakPoints(text)) {
      appendUntil(index + point);
      tokenFor(node.parentElement!).append(renderer.createElement('wbr'));
    }
    appendUntil(index + text.length);
  }
  code.replaceChildren(result);
}
