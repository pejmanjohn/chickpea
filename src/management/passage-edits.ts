import { NamedError } from '../core-error.ts';
/**
 * A change to passages of a long text, instead of the whole text sent again.
 * An Agent's instructions, its memory and a skill's text are each edited this
 * way, so a client changing one paragraph of a 20,000-character text never
 * copies the rest back and drops or mangles a passage it meant to keep. Pure,
 * with no wording of any surface beyond the error's facts.
 */

export interface PassageEdit {
  /** A passage copied exactly from the current text. It must appear there exactly once. */
  find: string;
  /** What takes its place; "" removes the passage. */
  replace: string;
}

/**
 * An edit whose `find` is not in the text exactly once. `matches` is 0 or the
 * number of places it appears; `index` is the edit's place in the list sent.
 */
export class PassageEditError extends NamedError {
  readonly index: number;
  readonly matches: number;

  /** `what` is the text as the client names it: "instructions", "memory", "cite skill". */
  constructor(index: number, matches: number, what: string) {
    super(matches === 0
      ? `edits[${index}] matches nothing in the ${what}, so nothing changed.`
      : `edits[${index}] matches ${matches} places in the ${what}, so nothing changed.`);
    this.index = index;
    this.matches = matches;
  }
}

/**
 * The text after each edit, applied in order: each `find` is looked up in the
 * text the edits before it left. Throws `PassageEditError` for the first edit
 * that does not match exactly once; the text is then unchanged.
 */
export function applyPassageEdits(text: string, edits: readonly PassageEdit[], what: string): string {
  let current = text;
  edits.forEach(({ find, replace }, index) => {
    const matches = countMatches(current, find);
    if (matches !== 1) throw new PassageEditError(index, matches, what);
    const at = current.indexOf(find);
    current = `${current.slice(0, at)}${replace}${current.slice(at + find.length)}`;
  });
  return current;
}

/** Every place `find` starts in `text`, overlapping ones included, so "aa" is in "aaa" twice. */
export function countMatches(text: string, find: string): number {
  if (!find) return 0;
  let count = 0;
  for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + 1)) count += 1;
  return count;
}
