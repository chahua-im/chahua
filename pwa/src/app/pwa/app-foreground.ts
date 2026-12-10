export function isAppForeground(document: Document): boolean {
  return !document.hidden && document.hasFocus();
}
