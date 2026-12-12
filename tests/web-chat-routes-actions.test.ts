import assert from 'node:assert/strict';
import test from 'node:test';

import { readFormSubmission } from '../src/slack/ui/render-form.ts';
import { renderUiSurface } from '../src/slack/ui/render.ts';
import type { UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { webChatHandle, webChatSealer } from '../src/web-chat/handles.ts';
import { localDateTimeSeconds } from '../src/web-chat/local-time.ts';
import { AGENT, BOT, CARD, type Json, TEAM, type World, post, world } from './helpers/web-chat-routes-world.ts';

/** A card with one button, drawn for the Owner, and a press of it under `key`. */
async function buttonCard(w: World) {
  post(w, 'A card', CARD);
  const { body } = await w.request('owner', '');
  const [card] = body.messages;
  const [button, select] = card.blocks[1].elements;
  const pressBody = { conversation: body.conversation, message: card.key, messageRevision: card.revision, control: button.token };
  const pressAs = (key: string, extra: Json = {}) => w.request('owner', '/press', { method: 'POST', key, body: { ...pressBody, ...extra } });
  return { body, card, select, pressAs };
}

const BARRIER_MS = 5_000;

/**
 * Presses held at the click handler. Every wait is bounded, and whatever is
 * still held when `run` ends is let go and waited for, so a press that
 * reaches the handler when it should not fails the test instead of hanging it.
 */
async function withHeldPresses(
  w: World,
  pressAs: (key: string, extra?: Json) => Promise<{ status: number; body: Json }>,
  run: (held: {
    hold(): () => void;
    reached(presses: number): Promise<void>;
    press(key: string, extra?: Json): Promise<{ status: number; body: Json }>;
  }) => Promise<void>,
): Promise<void> {
  const releases: Array<() => void> = [];
  const asked: Array<Promise<unknown>> = [];
  const bounded = <T>(answer: Promise<T>, what: string): Promise<T> => {
    let timer!: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} within ${BARRIER_MS} ms`)), BARRIER_MS); });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  };
  try {
    await run({
      hold() {
        let release!: () => void;
        const wait = new Promise<void>((resolve) => { release = resolve; });
        w.click.wait = wait;
        releases.push(release);
        return () => {
          if (w.click.wait === wait) delete w.click.wait;
          release();
        };
      },
      async reached(presses) {
        const until = Date.now() + BARRIER_MS;
        while (w.pressed.length < presses) {
          assert.ok(Date.now() < until, `press ${presses} did not reach the handler within ${BARRIER_MS} ms`);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      },
      press(key, extra) {
        const answer = pressAs(key, extra);
        asked.push(answer.catch(() => undefined));
        return bounded(answer, `the press under ${key} was not answered`);
      },
    });
  } finally {
    delete w.click.wait;
    for (const release of releases.splice(0)) release();
    await bounded(Promise.all(asked), 'a held press did not end').catch(() => undefined);
  }
}

test('an Idempotency-Key names one request: a repeat waits for the first answer, any other request is refused, and a refusal gives the key back', async (t) => {
  const w = await world(t);
  const { select, pressAs } = await buttonCard(w);
  await withHeldPresses(w, pressAs, async ({ hold, reached, press }) => {
    let release = hold();
    const early = press('press-1');
    await reached(1);
    const late = press('press-1');
    setTimeout(release, 150);
    const [first, second] = await Promise.all([early, late]);
    assert.equal(first!.status, 200, JSON.stringify(first));
    assert.deepEqual(second, first, 'the second waited for the first answer');
    assert.equal(w.pressed.length, 1, 'and pressed nothing');

    const reused = { status: 409, body: { error: 'idempotency_key_reused' } };
    assert.deepEqual(await press('press-1', { control: select.token, choice: 0 }), reused, 'another control under the key');
    assert.deepEqual(await press('press-1', { values: {} }), reused, 'another payload under the key');
    assert.deepEqual(await press('press-1'), first, 'the same request gets its first answer');
    assert.equal(w.pressed.length, 1);

    w.click.outcome = 'unavailable';
    assert.deepEqual(await press('press-2'), { status: 503, body: { error: 'unavailable' } });
    w.click.outcome = 'admitted';
    assert.equal((await press('press-2')).status, 200, 'a refused action is decided again under its key');
    assert.equal(w.pressed.length, 3);

    release = hold();
    const slow = press('press-3');
    await reached(4);
    assert.deepEqual(await press('press-3'), { status: 409, body: { error: 'request_in_progress' } }, 'a first answer that does not come');
    release();
    assert.equal((await slow).status, 200);
    assert.equal(w.pressed.length, 4);
  });
});

test('a request whose reservation ran out and was taken over neither gives the key back nor answers under it', async (t) => {
  const w = await world(t);
  const { pressAs } = await buttonCard(w);
  await withHeldPresses(w, pressAs, async ({ hold, reached, press }) => {
    const releaseEarly = hold();
    const early = press('press-1');
    await reached(1);
    w.clock.ahead += 60_001;
    const releaseLate = hold();
    const late = press('press-1');
    await reached(2);

    w.click.outcome = 'unavailable';
    releaseEarly();
    assert.equal((await early).status, 503, 'the earlier request is refused');
    assert.deepEqual(await press('press-1'), { status: 409, body: { error: 'request_in_progress' } }, 'and the key is still the later one\'s');
    assert.equal(w.pressed.length, 2, 'so nothing is pressed a third time');

    w.click.outcome = 'admitted';
    releaseLate();
    const answered = await late;
    assert.equal(answered.status, 200);
    assert.deepEqual(await press('press-1'), answered, 'the later request keeps its answer');
    assert.equal(w.pressed.length, 2);
  });
});

test('a press answers as the click handler decided it, and only an admitted one keeps its answer', async (t) => {
  const w = await world(t);
  const { body, pressAs } = await buttonCard(w);
  const done = { status: 200, body: { conversation: body.conversation, revision: body.revision } };
  const stale = { status: 409, body: { error: 'stale_control' } };
  const outcomes: Array<[World['click']['outcome'], { status: number; body: Json }]> = [
    ['ignored', done], ['invalid', done], ['answered', stale], ['closed', stale], ['not_current', stale],
    ['unavailable', { status: 503, body: { error: 'unavailable' } }], ['wrong_user', { status: 403, body: { error: 'not_allowed' } }],
    ['unsupported', { status: 400, body: { error: 'unsupported' } }],
  ];
  for (const [outcome, answer] of outcomes) {
    w.click.outcome = outcome;
    w.pressed.length = 0;
    assert.deepEqual(await pressAs(`press-${outcome}`), answer, outcome);
    assert.deepEqual(await pressAs(`press-${outcome}`), answer, `${outcome}, pressed again`);
    assert.equal(w.pressed.length, 2, `${outcome} keeps no answer: a repeat is decided again`);
  }
  w.click.outcome = 'admitted';
  w.pressed.length = 0;
  assert.deepEqual(await pressAs('press-admitted'), done);
  w.click.outcome = 'closed';
  assert.deepEqual(await pressAs('press-admitted'), done, 'the first answer');
  assert.equal(w.pressed.length, 1);
});

const PICKERS = [{
  type: 'actions', block_id: 'chickpea.ui.v1.a.surface0002',
  elements: [
    { type: 'button', action_id: 'chickpea.ui.v1.choice.0', value: 'surface0002:0', text: { type: 'plain_text', text: 'Send' } },
    { type: 'conversations_select', action_id: 'chickpea.ui.v1.channel' },
    { type: 'multi_users_select', action_id: 'chickpea.ui.v1.people' },
  ],
}];

test('a picker offers on a press what the viewer may choose now: a choice no longer offered is stale, and the card is given again', async (t) => {
  const w = await world(t);
  w.mine.add('C_SECRET001');
  post(w, 'Pick', PICKERS);
  const { body } = await w.request('owner', '');
  const { conversation } = body;
  const labels = (element: Json) => element.options.map((option: Json) => option.text.text);
  const drawn = (message: Json) => {
    const [button, channel, people] = message.blocks[0].elements;
    return { message, button, channel, people };
  };
  let card = drawn(body.messages[0]);
  let keys = 0;
  const pressAs = (extra: Json) => w.request('owner', '/press', {
    method: 'POST', key: `press-${keys += 1}`,
    body: { conversation, message: card.message.key, messageRevision: card.message.revision, control: card.button.token, ...extra },
  });
  const again = async (since: number) => {
    const { body: next } = await w.request('owner', '', { query: `conversation=${conversation}&since=${since}` });
    assert.deepEqual(next.messages.map((message: Json) => message.key), [card.message.key], 'the next read gives the card again');
    assert.ok(next.messages[0].revision > card.message.revision);
    card = drawn(next.messages[0]);
    return next;
  };
  const stale = { status: 409, body: { error: 'stale_control' } };
  assert.deepEqual(labels(card.channel), ['general', 'layoffs']);

  // The Owner leaves the private Channel moments after the card was drawn with it.
  w.mine.delete('C_SECRET001');
  assert.deepEqual(await pressAs({ values: { [card.channel.token]: 1 } }), stale, 'chosen beside the press');
  assert.deepEqual(w.pressed, []);
  const second = await again(body.revision);
  assert.deepEqual(labels(card.channel), ['general']);
  w.mine.add('C_SECRET001');
  assert.deepEqual(await pressAs({ control: card.channel.token, choice: 0 }), stale, 'the picker itself, whatever it offers by now');
  assert.deepEqual(w.pressed, []);
  const third = await again(second.revision);
  assert.equal((await pressAs({ control: card.channel.token, choice: 1 })).status, 200);
  assert.deepEqual(w.pressed.map(({ selected }) => selected), [['C_SECRET001']]);

  // A teammate joins the workspace while the card is on screen.
  const before = labels(card.people);
  await w.identities.provisionSlackMember({ slackTeamId: TEAM, slackUserId: 'U_JOINER001' });
  assert.deepEqual(await pressAs({ values: { [card.people.token]: [0] } }), stale);
  await again(third.revision);
  assert.equal(labels(card.people).length, before.length + 1);
  assert.equal((await pressAs({ values: { [card.people.token]: [0] } })).status, 200, 'and its press goes through');
  assert.equal(w.pressed.length, 2);
});

test('a date, a time, and a date and time are read as the browser sends them, in the timezone of the person\'s Slack profile', async (t) => {
  const w = await world(t);
  const form = {
    title: 'Book a room', answerFrom: 'requester' as const,
    fields: [
      { key: 'day', label: 'Day', type: 'date' as const }, { key: 'from', label: 'From', type: 'time' as const },
      { key: 'until', label: 'Until', type: 'datetime' as const },
    ],
  };
  const surface = {
    id: 'd'.repeat(32), namespace: 'ui', workspaceId: TEAM, channelId: w.channel(), threadTs: '1.000001', conversationThreadTs: '1.000001',
    conversationKind: 'im', agentId: AGENT, turnJobId: 'job', requesterUserId: w.ownerSlackUserId, spec: { kind: 'form', form },
    status: 'open', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000,
  } as UiSurfaceRecord;
  const rendered = renderUiSurface(surface);
  post(w, rendered.text, rendered.blocks);
  const { body } = await w.request('owner', '');
  const [card] = body.messages;
  const inputs = card.blocks.filter((block: Json) => block.type === 'input').map((block: Json) => block.element);
  assert.deepEqual(inputs.map((input: Json) => input.type), ['datepicker', 'timepicker', 'datetimepicker']);
  const submit = card.blocks.flatMap((block: Json) => block.elements ?? []).find((element: Json) => element.type === 'button');
  let keys = 0;
  const submitWith = (...entered: unknown[]) => w.request('owner', '/press', {
    method: 'POST', key: `press-${keys += 1}`,
    body: {
      conversation: body.conversation, message: card.key, messageRevision: card.revision, control: submit.token,
      values: Object.fromEntries(inputs.map((input: Json, index: number) => [input.token, entered[index]])),
    },
  });

  assert.equal((await submitWith('2026-12-11', '10:00', '2026-12-11T10:00')).status, 200);
  // The Owner's Slack profile is in Paris, an hour ahead of UTC in December.
  assert.deepEqual(readFormSubmission(surface, form, w.pressed[0]!.state), {
    ok: true, values: { day: '2026-12-11', from: '10:00', until: '2026-12-11T09:00:00.000Z' },
  });
  assert.equal((await submitWith('', '', '')).status, 200);
  assert.deepEqual(readFormSubmission(surface, form, w.pressed[1]!.state), { ok: true, values: {} }, 'a field left empty');

  for (const entered of [
    ['2026-02-30', '10:00', '2026-12-11T10:00'], ['11/12/2026', '10:00', '2026-12-11T10:00'], ['2026-12-11', '25:00', '2026-12-11T10:00'],
    ['2026-12-11', '10:00', '1797066000'], ['2026-12-11', '10:00', '2026-12-11 10:00'], ['2026-12-11', '10:00', 1797066000],
  ]) {
    assert.deepEqual(await submitWith(...entered), { status: 400, body: { error: 'invalid_request' } }, JSON.stringify(entered));
  }
  assert.equal(w.pressed.length, 2);

  const at = (value: string, zone?: string) => new Date(localDateTimeSeconds(value, zone)! * 1_000).toISOString();
  assert.equal(at('2026-07-01T09:30', 'America/New_York'), '2026-07-01T13:30:00.000Z', 'daylight time');
  assert.equal(at('2026-01-15T09:30', 'America/New_York'), '2026-01-15T14:30:00.000Z');
  assert.equal(at('2026-01-15T09:30:45', 'Asia/Kolkata'), '2026-01-15T04:00:00.000Z', 'seconds a browser adds are dropped');
  assert.equal(at('2026-01-15T09:30'), '2026-01-15T09:30:00.000Z', 'a profile with no timezone reads as UTC');
  assert.equal(at('2026-01-15T09:30', 'Not/AZone'), '2026-01-15T09:30:00.000Z');
});

test('a card shown only to the viewer is pressed as Slack presses an ephemeral message', async (t) => {
  const w = await world(t);
  const stored = w.logic.execute({
    op: 'post', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, text: 'Only you', blocks: CARD, ephemeralRecipient: w.ownerSlackUserId,
  });
  assert.ok(stored.ok);
  const { body } = await w.request('owner', '');
  const [card] = body.messages;
  const answer = await w.request('owner', '/press', {
    method: 'POST', key: 'press-1',
    body: { conversation: body.conversation, message: card.key, messageRevision: card.revision, control: card.blocks[1].elements[0].token },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(w.pressed.map(({ isEphemeral, actionId }) => [isEphemeral, actionId]), [[true, 'chickpea.ui.v1.choice.0']]);
});

test('a read by revision holds a page at most, and asks Slack for a bounded number of names, each once', async (t) => {
  const w = await world(t);
  for (let index = 1; index <= 120; index += 1) post(w, `Message ${index}`);
  const { body: start } = await w.request('owner', '');
  const since = async (revision: number) => (await w.request('owner', '', { query: `conversation=${start.conversation}&since=${revision}` })).body;
  const texts = (body: Json) => body.messages.map((message: Json) => message.text.text);

  const all = await since(0);
  assert.deepEqual([texts(all), all.olderCursor, all.resync], [texts(start), start.olderCursor, true], 'more than a page changed: the latest page, as a first read');
  const some = await since(start.revision - 3);
  assert.deepEqual([texts(some), some.olderCursor, 'resync' in some], [['Message 118', 'Message 119', 'Message 120'], null, false]);

  const strangers = Array.from({ length: 60 }, (_, index) => `<@U_STRANGE${String(index).padStart(2, '0')}>`).join(' ');
  post(w, `${strangers} <#C_GONE00001> <!subteam^S_SUPPORT01> <!subteam^S_SALES0001> <!subteam^S_NOBODY001>`);
  w.lookups.length = 0;
  const mentions = await since(start.revision);
  assert.equal(w.lookups.length, 50, 'the names one response asks for');
  assert.equal(mentions.messages[0].names.length, 64);
  post(w, '<#C_GONE00001> <!subteam^S_SUPPORT01> <!subteam^S_SALES0001>');
  const { messages: [named] } = await since(mentions.revision);
  assert.deepEqual(named.names.map(({ name }: Json) => name), ['private-channel', 'support', 'sales']);
  await since(mentions.revision);
  await since(start.revision);
  assert.deepEqual([w.asked.channels, w.asked.groups], [['C_GONE00001'], 1], 'a Channel Slack does not know is asked for once, and the groups are listed once');
  assert.equal(w.lookups.length, 50, 'and no name is asked for again');

  for (let index = 0; index < 3; index += 1) post(w, 'Pick', PICKERS);
  w.asked.memberships = 0;
  const { messages } = await since(mentions.revision + 1);
  assert.equal(messages.length, 3);
  assert.equal(w.asked.memberships, 1, 'one directory serves every picker of a response');
});

test('names that fill what the routes remember of Slack push out the oldest of them, not what a poll reads every second', async (t) => {
  const w = await world(t);
  const { body: start } = await w.request('owner', '');
  let revision = start.revision;
  for (let message = 0; message < 42; message += 1) {
    post(w, Array.from({ length: 50 }, (_, index) => `<@U_CROWD${String(message * 50 + index).padStart(5, '0')}>`).join(' '));
    revision = (await w.request('owner', '', { query: `conversation=${start.conversation}&since=${revision}` })).body.revision;
  }
  assert.equal(w.lookups.length, 1 + 42 * 50);
  assert.deepEqual(w.lookups.filter((id) => id === w.ownerSlackUserId), [w.ownerSlackUserId], 'the viewer\'s own record is still remembered');
});

test('no web conversation id reaches the browser, whoever wrote it, and a name is made under the installation\'s secret', async (t) => {
  const w = await world(t);
  const channelId = w.channel();
  post(w, `You are chatting in ${channelId}.`);
  post(w, 'A card', [{ type: 'section', text: { type: 'mrkdwn', text: `Conversation *${channelId}*` } }]);
  w.logic.execute({ op: 'set_status', workspaceId: TEAM, channelId, status: { method: 'assistant.threads.setStatus', status: `Reading ${channelId}…` } });
  w.running.value = true;
  const { body } = await w.request('owner', '');
  assert.doesNotMatch(JSON.stringify(body), /Dweb_/);
  assert.deepEqual(
    [body.messages[0].text.text, body.messages[1].blocks[0].text.text, body.status],
    ['You are chatting in this chat.', 'Conversation *this chat*', 'Reading this chat…'],
  );

  assert.equal(body.conversation, await webChatHandle('the-installation-secret', channelId));
  assert.notEqual(body.conversation, await webChatHandle('another-secret', channelId));
  const outsider = await webChatSealer('a-guess', channelId);
  assert.equal(await outsider.open('message', body.messages[0].key), undefined, 'the id alone opens no name');
  const ours = await webChatSealer('the-installation-secret', channelId);
  assert.match(String(await ours.open('message', body.messages[0].key)), /^\d{10}\.\d{6}$/);
});

test('a number field takes a number as the browser sends it, and nothing else', async (t) => {
  const w = await world(t);
  post(w, 'How many?', [
    { type: 'actions', block_id: 'chickpea.ui.v1.a.surface0003', elements: [CARD[1]!.elements![0]] },
    {
      type: 'input', block_id: 'chickpea.ui.v1.f.surface0003', label: { type: 'plain_text', text: 'Seats' },
      element: { type: 'number_input', action_id: 'chickpea.ui.v1.seats', is_decimal_allowed: true },
    },
  ]);
  const { body } = await w.request('owner', '');
  const [card] = body.messages;
  let keys = 0;
  const pressWith = (seats: unknown) => w.request('owner', '/press', {
    method: 'POST', key: `press-${keys += 1}`,
    body: {
      conversation: body.conversation, message: card.key, messageRevision: card.revision, control: card.blocks[0].elements[0].token,
      values: { [card.blocks[1].element.token]: seats },
    },
  });
  assert.equal((await pressWith('12.5')).status, 200);
  assert.deepEqual(w.pressed[0]!.state['chickpea.ui.v1.f.surface0003'], { 'chickpea.ui.v1.seats': { type: 'number_input', value: '12.5' } });
  for (const seats of ['twelve', '1e999', 12]) {
    assert.deepEqual(await pressWith(seats), { status: 400, body: { error: 'invalid_request' } }, String(seats));
  }
  assert.equal(w.pressed.length, 1);
});
