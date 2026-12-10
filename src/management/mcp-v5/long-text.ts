import { applyPassageEdits, type PassageEdit } from '../passage-edits.ts';
import { fail } from './conventions.ts';

/**
 * A long text as a write takes it: the whole text in `field`, or the current
 * text with `edits` applied, each find matching exactly once (passage-edits.ts).
 * Nothing when the call sends neither. The result keeps to the whole text's
 * size limit, so an edit cannot grow a text past what the field itself takes.
 */
export function editedText(
  text: { what: string; field: string; max: number },
  current: string,
  whole: string | undefined,
  edits: readonly PassageEdit[] | undefined,
): string | undefined {
  if (whole !== undefined && edits !== undefined) {
    fail('invalid_input', `Send ${text.field} or edits, not both, so nothing changed.`, {
      nextStep: `Send edits for a change to passages of the ${text.what}, or ${text.field} for the whole new text.`,
    });
  }
  if (edits === undefined) return whole;
  const edited = applyPassageEdits(current, edits, text.what);
  if (edited.length > text.max) {
    fail('invalid_input', `The ${text.what} would be ${edited.length.toLocaleString('en-US')} characters, over the ${text.max.toLocaleString('en-US')} limit, so nothing changed.`, {
      nextStep: 'Shorten what the edits add, or remove a passage in the same call.',
    });
  }
  return edited;
}
