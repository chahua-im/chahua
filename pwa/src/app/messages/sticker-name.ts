export function stickerName(names: Record<string, string> | string | undefined, locale: string) {
  // Older locally cached messages store the name as a single string.
  if (!names || typeof names === 'string') return names;
  return (
    names[locale] ?? names[locale.split('-')[0]] ?? names['zh-CN'] ?? names['en'] ?? names[Object.keys(names).sort()[0]]
  );
}
