import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ANSWER_RELEASE_CHARS_VARIABLE,
  ANSWER_RELEASE_VARIABLE,
  answerReleaseSetting,
  parseAnswerReleaseChars,
  resetAnswerReleaseWarningForTests,
} from '../src/slack/answer-release-setting.ts';

test('Slack defaults to host release at 120 settled characters, with or without a platform env', () => {
  assert.deepEqual(answerReleaseSetting(undefined), { holdChars: 120 });
  assert.deepEqual(answerReleaseSetting({}), { holdChars: 120 });
  assert.deepEqual(answerReleaseSetting({ [ANSWER_RELEASE_VARIABLE]: 'host' }), answerReleaseSetting({}));
  assert.deepEqual(answerReleaseSetting({ [ANSWER_RELEASE_VARIABLE]: ' Host ' }), { holdChars: 120 });
  assert.equal(answerReleaseSetting({}, 'Dweb_abcdefghijklmnop'), undefined, 'web chat keeps its default');
});

test('declared and invalid modes require a declaration, even with a valid hold', () => {
  for (const value of ['declared', '', 'on', 'true', 'model', '1', false, null]) {
    assert.equal(answerReleaseSetting({ [ANSWER_RELEASE_VARIABLE]: value }), undefined, String(value));
    assert.equal(answerReleaseSetting({ [ANSWER_RELEASE_VARIABLE]: value, [ANSWER_RELEASE_CHARS_VARIABLE]: '650' }), undefined);
  }
});

test('the hold override works with and without an explicit host mode', () => {
  assert.deepEqual(answerReleaseSetting({ [ANSWER_RELEASE_CHARS_VARIABLE]: '650' }), { holdChars: 650 });
  assert.deepEqual(
    answerReleaseSetting({ [ANSWER_RELEASE_VARIABLE]: 'host', [ANSWER_RELEASE_CHARS_VARIABLE]: '650' }),
    { holdChars: 650 },
  );
  assert.equal(
    answerReleaseSetting({ [ANSWER_RELEASE_VARIABLE]: 'host', [ANSWER_RELEASE_CHARS_VARIABLE]: '40O' }),
    undefined,
    'a hold the deploy refuses turns host release off',
  );
});

test('the hold parser takes whole numbers from 100 to 4000 and refuses the rest', () => {
  assert.equal(parseAnswerReleaseChars(undefined), 120);
  assert.equal(parseAnswerReleaseChars(''), 120);
  assert.equal(parseAnswerReleaseChars('100'), 100);
  assert.equal(parseAnswerReleaseChars(4_000), 4_000);
  for (const value of ['0', '99', '4001', '400.5', '-400', '4e2', 'four hundred', ' 400']) {
    assert.throws(() => parseAnswerReleaseChars(value), new RegExp(ANSWER_RELEASE_CHARS_VARIABLE), value);
  }
});

// Defects caught: a refused hold turning host release off without a word, a
// warning on every turn instead of once per isolate, and a warning that
// carries the value.
test('a refused hold turns host release off and logs why, once per isolate', (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  const hosted = (chars: string) =>
    answerReleaseSetting({ [ANSWER_RELEASE_VARIABLE]: 'host', [ANSWER_RELEASE_CHARS_VARIABLE]: chars });
  const refused = (reason: string) => [{ component: 'slack', event: 'answer_release_hold_refused', reason }];

  resetAnswerReleaseWarningForTests();
  assert.equal(answerReleaseSetting({ [ANSWER_RELEASE_CHARS_VARIABLE]: '4001' }), undefined);
  assert.equal(hosted('4001'), undefined);
  assert.equal(hosted('40O'), undefined);
  assert.equal(hosted('99'), undefined);
  assert.deepEqual(warned.mock.calls.map((call) => call.arguments), [refused('out_of_range')]);

  resetAnswerReleaseWarningForTests();
  assert.equal(hosted('400.5'), undefined);
  assert.deepEqual(warned.mock.calls.at(-1)?.arguments, refused('not_whole_number'));

  warned.mock.resetCalls();
  resetAnswerReleaseWarningForTests();
  assert.equal(answerReleaseSetting({ [ANSWER_RELEASE_VARIABLE]: 'declared', [ANSWER_RELEASE_CHARS_VARIABLE]: '4001' }), undefined);
  assert.deepEqual(hosted('650'), { holdChars: 650 });
  assert.equal(warned.mock.callCount(), 0, 'release off, or a hold it takes, logs nothing');
});
