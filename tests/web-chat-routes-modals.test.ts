import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { AGENT, PUBLIC_AGENT, TEAM, type Json, type World, post, world } from './helpers/web-chat-routes-world.ts';

const SURFACE = 'f'.repeat(32);
const block = (index: number) => `chickpea.ui.v1.${SURFACE}.${index}`;
const field = (index: number) => `chickpea.ui.v1.field.${index}`;
const plain = (text: string) => ({ type: 'plain_text', text });
const VIEW = {
  type: 'modal', callback_id: 'chickpea.ui.v1.form', private_metadata: SURFACE,
  title: plain('Trip details'), submit: plain('Book'), close: plain('Not now'),
  blocks: [
    { type: 'section', text: { type: 'mrkdwn', text: 'Ask <@U_TEAMMATE1> before you book.' } },
    { type: 'input', block_id: block(1), label: plain('From'), element: { type: 'plain_text_input', action_id: field(0) } },
    {
      type: 'input', block_id: block(2), label: plain('Class'), optional: true,
      element: { type: 'static_select', action_id: field(1), options: [{ value: 'economy', text: plain('Economy') }, { value: 'business', text: plain('Business') }] },
    },
    { type: 'input', block_id: block(3), label: plain('Tell'), optional: true, element: { type: 'conversations_select', action_id: field(2) } },
    { type: 'input', block_id: block(4), label: plain('Loyalty number'), optional: true, element: { type: 'plain_text_input', action_id: field(3) } },
  ],
};
/** Split so no scanner reads the test's secret as a real one. */
const SECRET = ['sk', 'modal', '9d2c7e41b8a35f06'].join('-');
const invalid = { status: 400, body: { error: 'invalid_request' } };
const stale = { status: 409, body: { error: 'stale_control' } };

/** Opens `view` as the modal of the Owner's conversation, as a press that opens one leaves it. */
function open(w: World, view: Json = VIEW, channelId = w.channel()) {
  const opened = w.logic.execute({ op: 'open_modal', workspaceId: TEAM, channelId, triggerId: w.logic.issueTrigger(TEAM, channelId)!, view });
  assert.ok(opened.ok && opened.modal);
  return opened.modal;
}

/** The modal as the Owner's panel reads it, with its fields' tokens and a press addressed to it. */
async function drawn(w: World, as = 'owner', agent = AGENT) {
  const { body } = await w.request(as, '', { agent });
  const modal = body.modal as Json;
  const tokens = (modal?.blocks as Json[] ?? []).filter(({ type }) => type === 'input').map(({ element }) => element.token as string);
  const address = { conversation: body.conversation, message: modal?.key, messageRevision: modal?.revision };
  const press = (key: string, extra: Json, who = as) =>
    w.request(who, '/press', { method: 'POST', key, body: { ...address, ...extra }, agent });
  return {
    body, modal, tokens, press,
    submit: (key: string, values: Json = {}, extra: Json = {}) => press(key, { control: modal.token, values, ...extra }),
    dismiss: (key: string, extra: Json = {}) => press(key, { dismiss: true, ...extra }),
  };
}

function everyRow(w: World): string {
  return w.db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map(({ name }) => `${String(name)}: ${JSON.stringify(w.db.all(`SELECT * FROM "${String(name)}"`))}`)
    .join('\n');
}

test('a read gives the open modal as a display model: its labels, its fields by token, and nothing Slack or internal', async (t) => {
  const w = await world(t);
  assert.equal((await w.request('owner', '')).body.modal, null, 'no modal is open');
  const stored = open(w);
  const { body, modal, tokens } = await drawn(w);

  assert.deepEqual(Object.keys(modal).sort(), ['blocks', 'close', 'key', 'names', 'revision', 'submit', 'title', 'token']);
  assert.deepEqual([modal.title, modal.submit, modal.close], [plain('Trip details'), plain('Book'), plain('Not now')]);
  assert.equal(modal.revision, Number(stored.hash));
  assert.equal(modal.revision, body.revision, 'the revision is the conversation\'s when the modal was drawn');
  assert.deepEqual(modal.blocks.map(({ type, label, element, optional }: Json) => [type, label?.text, element?.type, optional]), [
    ['section', undefined, undefined, undefined],
    ['input', 'From', 'plain_text_input', undefined],
    ['input', 'Class', 'static_select', true],
    ['input', 'Tell', 'conversations_select', true],
    ['input', 'Loyalty number', 'plain_text_input', true],
  ]);
  assert.equal(modal.blocks[0].text.text, 'Ask <@0> before you book.');
  assert.deepEqual(modal.names, [{ kind: 'user', name: 'Robin Vale' }], 'a mention reads as the name the viewer may see');
  assert.deepEqual(modal.blocks[3].element.options.map(({ text }: Json) => text.text), ['general'], 'a picker offers what the viewer may choose');
  for (const name of [modal.key, modal.token, ...tokens]) assert.match(name, /^[0-9a-f]{40,}$/, 'every name is sealed');
  assert.equal(new Set([modal.key, modal.token, ...tokens]).size, 6);
  assert.doesNotMatch(
    JSON.stringify(body),
    new RegExp(`action_id|block_id|callback_id|private_metadata|chickpea\\.ui|${SURFACE}|Dweb_|${stored.id}|U_TEAMMATE1`),
  );

  const { body: again } = await w.request('owner', '', { query: `conversation=${body.conversation}&since=${body.revision}` });
  assert.deepEqual(again.modal, modal, 'a read of what changed carries the modal as it is');
  assert.deepEqual(again.messages, []);
});

test('a submit reaches the view submission handler as the person\'s own typed submission, and the modal is closed before the answer', async (t) => {
  const w = await world(t);
  const stored = open(w);
  const { body, modal, tokens: [from, seat, tell, loyalty], submit } = await drawn(w);
  const values = { [from!]: 'Lisbon', [seat!]: 1, [tell!]: 0, [loyalty!]: '' };

  const submitted = await submit('submit-1', values);
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.deepEqual(Object.keys(submitted.body).sort(), ['conversation', 'revision']);
  assert.equal(w.modal.submitted.length, 1);
  const { triggerId, ...submission } = w.modal.submitted[0]!;
  assert.deepEqual(submission, {
    workspaceId: TEAM, userId: 'U_OWNER0001', viewId: stored.id, callbackId: 'chickpea.ui.v1.form', privateMetadata: SURFACE,
    state: {
      [block(1)]: { [field(0)]: { type: 'plain_text_input', value: 'Lisbon' } },
      [block(2)]: { [field(1)]: { type: 'static_select', selected: ['business'] } },
      [block(3)]: { [field(2)]: { type: 'conversations_select', selected: ['C_PUBLIC001'] } },
      [block(4)]: { [field(3)]: { type: 'plain_text_input', value: '' } },
    },
  });
  assert.match(triggerId ?? '', new RegExp(`^${w.channel()}\\.trigger\\.`), 'with a trigger of its own conversation');

  const after = await w.request('owner', '', { query: `conversation=${body.conversation}&since=${body.revision}` });
  assert.equal(after.body.modal, null);
  assert.equal(after.body.revision, submitted.body.revision, 'the modal was closed before the submit was answered');
  assert.deepEqual(await submit('submit-1', values), submitted, 'a repeat of the key gets the first answer');
  assert.deepEqual(await submit('submit-2', values), stale, 'the modal is no longer open');
  assert.equal(w.modal.submitted.length, 1, 'and neither reaches the handler');
  assert.equal(modal.revision < submitted.body.revision, true);
});

test('field errors answer the submit by field token, the modal stays open, and the retry is decided again', async (t) => {
  const w = await world(t);
  open(w);
  const { body, modal, tokens: [from, , tell], submit } = await drawn(w);
  w.modal.answer = {
    responseAction: { response_action: 'errors', errors: { [block(1)]: 'Say where you leave from.', [block(3)]: 'Pick a Channel.', [block(9)]: 'No such field.' } },
  };
  const refused = await submit('submit-1', { [from!]: '' });
  assert.deepEqual(refused, { status: 200, body: { errors: { [from!]: 'Say where you leave from.', [tell!]: 'Pick a Channel.' } } });
  const { body: after } = await w.request('owner', '', { query: `conversation=${body.conversation}&since=${body.revision}` });
  assert.deepEqual(after.modal, modal, 'the modal is open as it was, at the same revision');

  w.modal.answer = {};
  assert.equal((await submit('submit-1', { [from!]: '' })).status, 200, 'the same request under the same key is handled again');
  assert.equal(w.modal.submitted.length, 2);
  assert.equal((await w.request('owner', '')).body.modal, null);
});

test('a handler that updates or pushes the view leaves a modal with a new revision, by its answer or through the client', async (t) => {
  const w = await world(t);
  const here = () => ({ workspaceId: TEAM, channelId: w.channel() });
  const next = { ...VIEW, title: plain('Confirm trip'), blocks: VIEW.blocks.slice(0, 2) };

  open(w);
  let panel = await drawn(w);
  w.modal.answer = { responseAction: { response_action: 'update', view: next } };
  assert.equal((await panel.submit('update-1')).status, 200);
  let now = await drawn(w);
  assert.deepEqual([now.modal.key, now.modal.title.text, now.modal.revision > panel.modal.revision], [panel.modal.key, 'Confirm trip', true]);
  assert.deepEqual(await panel.submit('update-2'), stale, 'the view as it was drawn before is stale');
  assert.deepEqual(await now.press('update-3', { control: panel.modal.token, values: {} }), stale, 'and so is its token');

  panel = now;
  w.modal.answer = { responseAction: { response_action: 'push', view: VIEW } };
  assert.equal((await panel.submit('push-1')).status, 200);
  now = await drawn(w);
  assert.notEqual(now.modal.key, panel.modal.key, 'a pushed view is another modal');
  assert.deepEqual([now.modal.title.text, now.modal.revision > panel.modal.revision], ['Trip details', true]);
  assert.deepEqual(await panel.submit('push-2'), stale);

  panel = now;
  w.modal.answer = {};
  w.modal.handle = ({ viewId }) => void assert.ok(w.logic.execute({ op: 'update_modal', ...here(), viewId, view: next }).ok);
  assert.equal((await panel.submit('client-1')).status, 200);
  now = await drawn(w);
  assert.deepEqual([now.modal.key, now.modal.title.text, now.modal.revision > panel.modal.revision], [panel.modal.key, 'Confirm trip', true],
    'a view the handler drew again is not closed under it');

  panel = now;
  w.modal.handle = ({ triggerId }) => void assert.ok(w.logic.execute({ op: 'push_modal', ...here(), triggerId: triggerId!, view: VIEW }).ok);
  assert.equal((await panel.submit('client-2')).status, 200);
  now = await drawn(w);
  assert.notEqual(now.modal.key, panel.modal.key);
  assert.equal(now.modal.title.text, 'Trip details', 'nor is one it pushed');

  delete w.modal.handle;
  assert.equal((await now.submit('done-1')).status, 200);
  assert.equal((await w.request('owner', '')).body.modal, null);
});

test('a dismiss closes the modal, and tells only a view that asked to hear it closed', async (t) => {
  const w = await world(t);
  open(w);
  let panel = await drawn(w);
  assert.deepEqual(await panel.dismiss('close-0', { control: panel.modal.token }), invalid, 'a dismiss names no control');
  assert.deepEqual(await panel.dismiss('close-0b', { messageRevision: panel.modal.revision - 1 }), stale);
  assert.notEqual((await w.request('owner', '')).body.modal, null, 'a refused dismiss closes nothing');

  const closed = await panel.dismiss('close-1');
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal((await w.request('owner', '')).body.modal, null);
  assert.deepEqual(w.modal.closed, [], 'a view that did not ask hears nothing');
  assert.deepEqual(await panel.dismiss('close-1'), closed, 'a repeat of the key gets the first answer');
  assert.equal((await panel.dismiss('close-2')).status, 200, 'closing what is closed is no error');
  assert.deepEqual(await panel.submit('late-1'), stale);

  const asked = open(w, { ...VIEW, notify_on_close: true });
  panel = await drawn(w);
  assert.equal((await panel.dismiss('close-3')).status, 200);
  assert.deepEqual(w.modal.closed, [{
    workspaceId: TEAM, userId: 'U_OWNER0001', viewId: asked.id, callbackId: 'chickpea.ui.v1.form', privateMetadata: SURFACE,
  }], 'as Slack\'s view_closed names it');
  assert.equal((await w.request('owner', '')).body.modal, null);
  assert.deepEqual(w.modal.submitted, [], 'no dismiss is a submission');

  post(w, 'A message');
  const { body } = await w.request('owner', '');
  const message = body.messages.at(-1);
  assert.deepEqual(
    await w.request('owner', '/press', { method: 'POST', key: 'close-4', body: { conversation: body.conversation, message: message.key, messageRevision: message.revision, dismiss: true } }),
    invalid, 'a message is not dismissed',
  );
});

test('a submit is refused for a modal the person does not hold: a stale revision, a forged token, another person\'s, a retired generation, a token', async (t) => {
  const w = await world(t);
  open(w);
  const { body, modal, tokens: [from, seat, tell], submit, press } = await drawn(w);
  const forged = `${modal.token.slice(0, -2)}${modal.token.endsWith('00') ? 'ff' : '00'}`;

  assert.deepEqual(await press('s-1', { control: forged, values: {} }), invalid, 'a forged token');
  assert.deepEqual(await press('s-2', { control: from, values: {} }), invalid, 'a field\'s token is not the submit');
  assert.deepEqual(await press('s-3', { control: 'submit', values: {} }), invalid, 'nor is its name');
  assert.deepEqual(await press('s-4', { values: {} }), invalid, 'a submit names its control');
  assert.deepEqual(await submit('s-5', {}, { messageRevision: modal.revision - 1 }), stale, 'a revision the modal is not at');
  assert.deepEqual(await submit('s-6', {}, { message: `${modal.key.slice(0, -2)}${modal.key.endsWith('00') ? 'ff' : '00'}` }), invalid, 'a forged key');
  assert.deepEqual(await submit('s-7', { forged: 'x' }), invalid, 'a forged field token');
  assert.deepEqual(await submit('s-8', { [seat!]: 2 }), invalid, 'an option the select does not have');
  assert.deepEqual(await submit('s-9', { [tell!]: 1 }), invalid, 'a Channel the server did not issue');
  assert.deepEqual(await submit('s-10', { [from!]: 7 }), invalid, 'a value of the wrong kind');

  post(w, 'A card', [{
    type: 'actions', block_id: 'chickpea.ui.v1.a.surface0001',
    elements: [{ type: 'button', action_id: 'chickpea.ui.v1.choice.0', value: 'surface0001:0', text: plain('Yes') }],
  }]);
  const card = (await w.request('owner', '')).body.messages.at(-1);
  assert.deepEqual(await press('s-11', { control: card.blocks[0].elements[0].token, values: {} }), invalid, 'a message\'s control submits no modal');
  assert.deepEqual(
    await w.request('owner', '/press', { method: 'POST', key: 's-12', body: { conversation: body.conversation, message: card.key, messageRevision: card.revision, control: modal.token } }),
    invalid, 'and the modal\'s token presses no message',
  );

  assert.equal((await submit('s-13')).status, 200, 'the modal as it was drawn is still the one to submit');
  assert.equal(w.modal.submitted.length, 1, 'only the last reached the handler');

  // Another person's modal: the member may chat with the public Agent once they may edit it.
  await w.config.updateAgent(PUBLIC_AGENT, { editPolicy: 'all_workspace_members' }, (await w.config.getAgent(PUBLIC_AGENT)).revision);
  const theirs = w.logic.open({
    workspaceId: TEAM, agentId: PUBLIC_AGENT, membershipId: (await w.config.getAgent(PUBLIC_AGENT)).creatorMembershipId!, slackUserId: w.ownerSlackUserId,
  });
  open(w, VIEW, theirs.channelId);
  const owners = await drawn(w, 'owner', PUBLIC_AGENT);
  const members = await drawn(w, 'member', PUBLIC_AGENT);
  assert.ok(owners.modal);
  assert.equal(members.modal, null, 'a modal is its own person\'s');
  const taken = { message: owners.modal.key, messageRevision: owners.modal.revision, control: owners.modal.token, values: {} };
  assert.deepEqual(await members.press('s-14', taken), invalid, 'another person\'s modal does not open in this conversation');
  assert.deepEqual(await members.press('s-15', { ...taken, control: undefined, dismiss: true }), invalid, 'and is not theirs to dismiss');
  assert.deepEqual(await members.press('s-16', { ...taken, conversation: owners.body.conversation }),
    { status: 409, body: { error: 'conversation_replaced', conversation: members.body.conversation } }, 'nor is its conversation theirs');
  assert.deepEqual(await owners.press('s-17', taken, 'token'), { status: 403, body: { error: 'chat_unavailable' } }, 'a token principal');
  assert.notEqual((await w.request('owner', '', { agent: PUBLIC_AGENT })).body.modal, null, 'the Owner\'s modal is still open');

  const replaced = await w.request('owner', '/new', { method: 'POST', key: 'new-1', body: { conversation: owners.body.conversation }, agent: PUBLIC_AGENT });
  assert.equal(replaced.status, 200);
  assert.deepEqual(await owners.press('s-18', taken),
    { status: 409, body: { error: 'conversation_replaced', conversation: replaced.body.conversation } }, 'a retired generation');
  assert.equal((await w.request('owner', '', { agent: PUBLIC_AGENT })).body.modal, null, 'New chat leaves no modal');
  assert.equal(w.modal.submitted.length, 1);
});

test('a picker in a modal is read again at the submit: one that offers something else by now is stale, and the modal is drawn again', async (t) => {
  const w = await world(t);
  open(w);
  const before = await drawn(w);
  const [from, , tell] = before.tokens;
  w.mine.add('C_SECRET001');
  assert.deepEqual(await before.submit('pick-1', { [from!]: 'Lisbon', [tell!]: 0 }), stale);
  assert.equal(w.modal.submitted.length, 0);

  const after = await drawn(w);
  assert.deepEqual([after.modal.key, after.modal.revision > before.modal.revision], [before.modal.key, true], 'the same modal, at a new revision');
  assert.deepEqual(after.modal.blocks[3].element.options.map(({ text }: Json) => text.text), ['general', 'layoffs']);
  assert.equal((await after.submit('pick-2', { [after.tokens[0]!]: 'Lisbon', [after.tokens[2]!]: 1 })).status, 200);
  assert.deepEqual(w.modal.submitted[0]!.state[block(3)], { [field(2)]: { type: 'conversations_select', selected: ['C_SECRET001'] } });
});

test('what is typed into a modal is handed to the handler and kept nowhere: no stored row, response or audit row holds it', async (t) => {
  const w = await world(t);
  const stored = open(w);
  const { body, modal, tokens: [from, , , loyalty], submit } = await drawn(w);
  const values = { [from!]: 'Lisbon', [loyalty!]: SECRET };
  const responses: unknown[] = [body];
  const heard = async (answer: Promise<{ status: number; body: Json }>) => {
    const settled = await answer;
    responses.push(settled);
    return settled;
  };

  w.modal.answer = { responseAction: { response_action: 'errors', errors: { [block(4)]: 'That number is not one we know.' } } };
  assert.deepEqual((await heard(submit('secret-1', values))).body, { errors: { [loyalty!]: 'That number is not one we know.' } });
  const kept = await heard(w.request('owner', '', { query: `conversation=${body.conversation}` }));
  assert.deepEqual(kept.body.modal, modal, 'the modal comes back as it was drawn, with nothing that was typed');
  const record = () => JSON.parse(String(w.db.get('SELECT open_modal_json FROM web_chat_conversations WHERE channel_id = ?', w.channel())!.open_modal_json));
  assert.deepEqual(record(), stored, 'and the modal\'s record is the view as it was opened');

  w.modal.answer = {};
  assert.equal((await heard(submit('secret-2', values))).status, 200);
  assert.equal((await heard(submit('secret-2', values))).status, 200);
  assert.equal((await heard(submit('secret-2', { ...values, [loyalty!]: 'another' }))).status, 409, 'the key is bound to what was submitted');
  responses.push(await w.request('owner', '', { query: `conversation=${body.conversation}&since=0` }));
  assert.equal(w.modal.submitted.at(-1)!.state[block(4)]![field(3)]!.value, SECRET, 'the handler is given what was typed');

  const rows = everyRow(w);
  assert.match(rows, /web_chat_answers: \[\{/, 'the scan reads the answers kept by Idempotency-Key');
  assert.match(rows, /web_chat_conversations: \[\{/);
  for (const [where, text] of [['a stored row', rows], ['a response', JSON.stringify(responses)], ['an audit row', JSON.stringify(w.audits)]] as const) {
    assert.ok(!text.includes(SECRET), `${where} holds what was typed`);
  }
  // A request's fingerprint is stored for a day: an unkeyed digest of it would let a short secret be guessed from the row.
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1).map(([key, entry]) => [key, canonical(entry)]))
      : value;
  const request = { conversation: body.conversation, message: modal.key, messageRevision: modal.revision, control: modal.token, values };
  const unkeyed = createHash('sha256').update(JSON.stringify(['press', canonical(request)])).digest('hex');
  const fingerprints = w.db.all('SELECT fingerprint FROM web_chat_answers').map((row) => String(row.fingerprint));
  assert.equal(fingerprints.length > 0 && fingerprints.every((fingerprint) => /^[0-9a-f]{64}$/.test(fingerprint)), true);
  assert.equal(fingerprints.includes(unkeyed), false, 'the fingerprint is keyed by the installation\'s secret');
});
