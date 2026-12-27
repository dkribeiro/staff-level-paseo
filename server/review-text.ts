// Text that a person can read as it is: what they accept is what an agent gets.

// Control, format, unassigned and private characters, line and paragraph separators, and the ones that
// show as nothing (variation selectors, joiners, tags, fillers, the blank braille cell).
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const LINE_BREAKS_AND_TABS = /[\n\r\t]/g;

/** Whether the text has a character that hides or cannot be seen. Line breaks and tabs count too. */
export function hasHiddenText(text: string): boolean {
  return HIDDEN.test(text);
}

/** The same, for a text of more than one line. */
export function hasHiddenTextInLines(text: string): boolean {
  return HIDDEN.test(text.replace(LINE_BREAKS_AND_TABS, ""));
}
