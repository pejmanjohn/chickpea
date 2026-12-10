import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyPassageEdits, countMatches, PassageEditError } from '../src/management/passage-edits.ts';

const TEXT = '# Rules\n\nCite two sources.\nAnswer in English.\n\n## Tone\n\nBe brief.\n';

test('edits apply in order, each to the text the one before it left', () => {
  const edited = applyPassageEdits(TEXT, [
    { find: 'Cite two sources.', replace: 'Cite three sources.' },
    // Matches only after the first edit, so the order is the one the client sent.
    { find: 'three sources.\nAnswer in English.', replace: 'three sources.\nAnswer in French.' },
    { find: '\n\n## Tone\n\nBe brief.\n', replace: '\n' },
  ], 'instructions');
  assert.equal(edited, '# Rules\n\nCite three sources.\nAnswer in French.\n');
});

function refused(run: () => string): PassageEditError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof PassageEditError, String(error));
    return error;
  }
  assert.fail('the edits applied');
}

test('an edit that matches nothing, or several places, is refused by its index and the text is unchanged', () => {
  const missing = refused(
    () => applyPassageEdits(TEXT, [{ find: 'Be brief.', replace: 'Be terse.' }, { find: 'Cite four', replace: 'x' }], 'memory'),
  );
  assert.deepEqual([missing.index, missing.matches, missing.message], [1, 0, 'edits[1] matches nothing in the memory, so nothing changed.']);
  const several = refused(() => applyPassageEdits(TEXT, [{ find: 'e', replace: 'E' }], 'cite skill'));
  assert.equal(several.index, 0);
  assert.ok(several.matches > 1);
  assert.equal(several.message, `edits[0] matches ${several.matches} places in the cite skill, so nothing changed.`);
});

test('matches overlap, so a find inside a longer run of itself is ambiguous', () => {
  assert.equal(countMatches('aaa', 'aa'), 2);
  assert.equal(countMatches('abc', ''), 0);
  assert.throws(() => applyPassageEdits('aaa', [{ find: 'aa', replace: 'b' }], 'instructions'), PassageEditError);
});

test('an empty replace removes the passage, and no edits leave the text as it is', () => {
  assert.equal(applyPassageEdits('one two three', [{ find: ' two', replace: '' }], 'instructions'), 'one three');
  assert.equal(applyPassageEdits(TEXT, [], 'instructions'), TEXT);
});
