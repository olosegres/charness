/** What a full-width button shows on a phone before it is cut, in letters of a Latin text (a CJK letter and an emoji take two). */
export const phoneButtonWidth = 40;
const wideCharacterRe = /[\p{Extended_Pictographic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFF60]/u;

/** @description How much of {@link phoneButtonWidth} `text` takes. */
export function measureButtonWidth(text: string): number {
  return [...text].reduce((width, character) => width + (wideCharacterRe.test(character) ? 2 : 1), 0);
}
