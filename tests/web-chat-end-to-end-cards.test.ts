import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SLACK_DISPLAY_COMPONENTS_DATA_NAME } from '../src/slack/ui/display-tools.ts';
import { buttons, opened, said, texts, withLane, type Json } from './helpers/web-chat-lane.ts';

/** The request buttons on the cards of a presented card set. */
const cardButtons = (message: Json): Json[] => (message.blocks as Json[])
  .flatMap((block) => block.type === 'carousel' ? block.elements : []).flatMap((card: Json) => card.actions ?? []);
const SLACK_WRITE = /^(chat|files|reactions|assistant|agents|views|pins|canvases)\./;

// Defect caught: a web turn's own cards hidden from it by the surface store, so the Agent's question was never posted.
test('the Agent asks a question with buttons in web chat, the person presses one, and the turn continues', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    let acknowledged = '';
    lane.models.push(async (turn) => {
      acknowledged = await turn.card('ask_user', {
        question: 'Which week should I plan?', options: [{ label: 'This week' }, { label: 'Next week' }],
      });
      return 'One question first.';
    });
    const asked = await said(lane, conversation, 'Plan my week.');
    assert.match(acknowledged, /^Question posted as buttons/);
    assert.deepEqual(texts(asked).slice(0, 2), ['Plan my week.', 'One question first.']);
    const card = (asked.messages as Json[]).at(-1)!;
    assert.deepEqual(buttons(card).map((button) => button.text.text), ['This week', 'Next week', 'Something else…']);
    assert.match(JSON.stringify(card), /Which week should I plan\?/);

    let heard = '';
    lane.models.push((turn) => {
      heard = turn.said;
      return 'Planning next week.';
    });
    const press = { conversation, message: card.key, messageRevision: card.revision, control: buttons(card)[1]!.token };
    const pressed = await lane.request('owner', '/press', { key: 'press-1', body: press });
    assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
    const answered = await lane.settled('owner', conversation);
    assert.match(heard, /Next week/, 'the press reaches the Agent as the answer');
    assert.equal(texts(answered).at(-1), 'Planning next week.');
    const redrawn = (answered.messages as Json[]).find((message) => message.key === card.key)!;
    assert.deepEqual(buttons(redrawn), [], 'the answered question offers no button');
    assert.deepEqual(await lane.request('owner', '/press', { key: 'press-2', body: press }), { status: 409, body: { error: 'stale_control' } });
    assert.equal(lane.ran.length, 2);
    assert.deepEqual(lane.sentToSlack().filter((method) => SLACK_WRITE.test(method)), []);
  });
});

// Defect caught: an earlier question left live when the Agent asks again, and next-step buttons or a form never posted.
test('a later question closes the earlier one, and next-step buttons and a form are posted in web chat', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    lane.models.push(async (turn) => {
      await turn.card('ask_user', { question: 'Which week?', options: [{ label: 'This week' }, { label: 'Next week' }] });
      return 'First, which week?';
    });
    const first = (await said(lane, conversation, 'Plan my week.')).messages.at(-1) as Json;
    assert.equal(buttons(first).length, 3);

    lane.models.push(async (turn) => {
      await turn.card('offer_actions', { actions: [{ label: 'Plan next week' }] });
      return 'I can plan next week.';
    });
    const second = await said(lane, conversation, 'Never mind, what can you do?');
    assert.deepEqual(buttons((second.messages as Json[]).find((message) => message.key === first.key)!), [], 'the earlier question is closed');
    assert.deepEqual(buttons((second.messages as Json[]).at(-1)!).map((button) => button.text.text), ['Plan next week']);

    lane.models.push(async (turn) => {
      await turn.card('request_form', {
        title: 'Trip details',
        fields: [
          { key: 'from', label: 'From', type: 'text', required: true },
          { key: 'to', label: 'To', type: 'text', required: true },
          { key: 'when', label: 'When', type: 'date' },
        ],
      });
      return 'A few details, please.';
    });
    const third = await said(lane, conversation, 'Book a trip.');
    assert.match(JSON.stringify((third.messages as Json[]).at(-1)), /Trip details/, 'the form\'s card is posted');
  });
});

// Defect caught: update_card finding no card set in a web conversation.
test('a card the Agent presented in web chat takes an outcome from update_card', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    lane.models.push(() => ({
      text: 'Two budgets need a look.',
      data: {
        [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [{
          kind: 'cards',
          spec: { cards: [{ title: 'Search', body: '$30 a day', actions: [{ label: 'Raise it' }] }, { title: 'Display', body: '$10 a day' }] },
        }],
      },
    }));
    const presented = await said(lane, conversation, 'Which budgets need a look?');
    const answer = (presented.messages as Json[]).at(-1)!;
    assert.match(JSON.stringify(answer), /Search/);
    assert.deepEqual(cardButtons(answer).map((button) => button.text.text), ['Raise it']);
    const ref = String(lane.db.get("SELECT id FROM ui_surfaces WHERE json_extract(spec_json, '$.kind') = 'cards'")!.id).slice(0, 8);

    let updated = '';
    lane.models.push(async (turn) => {
      updated = await turn.card('update_card', { cards: `cards ${ref}`, card: 'Search', tone: 'done', text: 'Raised to $40 a day' });
      return 'Done.';
    });
    const after = await said(lane, conversation, 'Raise the Search budget to $40.');
    assert.match(updated, /^Outcome shown on card 1, "Search"/);
    const redrawn = (after.messages as Json[]).find((message) => message.key === answer.key)!;
    assert.ok(redrawn.revision > answer.revision, 'the answer is redrawn');
    assert.match(JSON.stringify(redrawn), /Raised to \$40 a day/);
    assert.deepEqual(cardButtons(redrawn), [], 'and the card\'s request button is gone');
    assert.deepEqual(lane.sentToSlack().filter((method) => SLACK_WRITE.test(method)), []);
  });
});
