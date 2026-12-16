export function stickerName(names: Record<string, string> | string | undefined, locale: string) {
  // Older locally cached messages store the name as a single string.
  if (!names || typeof names === 'string') return names;
  return (
    names[locale] ?? names[locale.split('-')[0]] ?? names['zh-CN'] ?? names['en'] ?? names[Object.keys(names).sort()[0]]
  );
}

export function stickerCaption(sticker: { emoji?: string; name?: Record<string, string> } | undefined, locale: string) {
  return [sticker?.emoji?.trim(), stickerName(sticker?.name, locale)?.trim()].filter(Boolean).join(' ');
}

const wide =
  /[\p{Unified_Ideograph}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

export function stickerNameWidth(text: string): number | undefined {
  let width = 0;
  for (const char of text) {
    if (char >= ' ' && char <= '~') width++;
    else if (/\p{Default_Ignorable_Code_Point}/u.test(char)) return undefined;
    else if ((char >= '！' && char <= '～') || wide.test(char)) width += 2;
    else return undefined;
  }
  return width;
}
