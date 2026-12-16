import type { MessagePreviewSticker } from '../../generated/models';

export function stickerCaption(sticker: MessagePreviewSticker | undefined) {
  return [sticker?.emoji?.trim(), sticker?.name?.trim()].filter(Boolean).join(' ');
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
