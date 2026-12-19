import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT, BOT, CARD, type Json, PUBLIC_AGENT, TEAM, type World, available, everyRoute, post, world } from './helpers/web-chat-routes-world.ts';

test('the Chat button shows for a person who may edit the Agent and may DM it, on an installation that runs web turns', async (t) => {
  const w = await world(t);
  assert.deepEqual(await available(w, 'owner'), { status: 200, body: { available: true } });
  assert.deepEqual(await available(w, 'owner', PUBLIC_AGENT), { status: 200, body: { available: true } });

  assert.deepEqual(await available(w, 'member'), { status: 200, body: { available: false } }, 'may edit, may not DM');
  assert.deepEqual(await available(w, 'member', PUBLIC_AGENT), { status: 200, body: { available: false } }, 'may DM, may not edit');
  assert.deepEqual(await available(w, 'token'), { status: 200, body: { available: false } }, 'a personal token');
  assert.deepEqual(await available(w, 'other'), { status: 200, body: { available: false } }, 'signed in by anything but a browser session');
  w.level.value = 0;
  assert.deepEqual(await available(w, 'owner'), { status: 200, body: { available: false } }, 'a store below the level');

  const keyless = await world(t, { secret: null });
  assert.deepEqual(await available(keyless, 'owner'), { status: 200, body: { available: false } });
  assert.deepEqual(await keyless.request('owner', ''), { status: 503, body: { error: 'chat_not_ready' } }, 'no installation secret, no names to issue');
});

test('an Agent that does not exist answers as one the person may not chat with; Admin\'s other routes answer as before', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  assert.deepEqual(await available(w, 'owner', 'agent_missing'), await available(w, 'member', PUBLIC_AGENT));
  const hidden = await everyRoute(w, 'member', conversation, PUBLIC_AGENT);
  const missing = await everyRoute(w, 'member', conversation, 'agent_missing');
  assert.deepEqual(missing, hidden);
  for (const answer of missing) assert.deepEqual([answer.status, answer.body], [403, { error: 'chat_unavailable' }], answer.route || '/');

  for (const route of ['', '/availability']) {
    const head = (agent: string) => w.request('member', route, { method: 'HEAD', agent });
    assert.deepEqual(await head('agent_missing'), await head(PUBLIC_AGENT), `HEAD ${route || '/'}`);
    assert.equal((await head('agent_missing')).status, route ? 200 : 403, `HEAD ${route || '/'} answers as GET does`);
  }
  for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    for (const route of ['', '/availability', '/stop', '/other']) {
      const asked = (agent: string) => w.admin('member', method, `/admin/api/agents/${agent}/chat${route}`);
      assert.deepEqual(await asked('agent_missing'), await asked(PUBLIC_AGENT), `${method} ${route || '/'}`);
    }
  }

  assert.deepEqual(await w.admin('member', 'GET', '/admin/api/agents/agent_missing/memory'), { status: 404, body: { error: 'not_found' } });
  assert.deepEqual(await w.admin('member', 'POST', `/admin/api/agents/${PUBLIC_AGENT}/memory`), { status: 403, body: { error: 'forbidden' } });
});

test('every chat route refuses a personal token, a person who may not DM the Agent, one who may not edit it, and a guest', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  const refusedAll = async (as: string, agent: string, why: string) => {
    for (const answer of await everyRoute(w, as, conversation, agent)) {
      assert.deepEqual([answer.status, answer.body], [403, { error: 'chat_unavailable' }], `${why}: ${answer.route || '/'}`);
    }
  };
  await refusedAll('token', AGENT, 'a personal token');
  await refusedAll('other', AGENT, 'signed in by anything but a browser session');
  await refusedAll('member', AGENT, 'may edit, may not DM');
  await refusedAll('member', PUBLIC_AGENT, 'may DM, may not edit');

  const guest = await world(t, { guests: ['U_OWNER0001'] });
  assert.deepEqual(await available(guest, 'owner'), { status: 200, body: { available: false } }, 'a guest sees no Chat button');
  for (const answer of await everyRoute(guest, 'owner', conversation)) {
    assert.deepEqual([answer.status, answer.body], [403, { error: 'chat_unavailable' }], `a guest: ${answer.route || '/'}`);
  }

  assert.deepEqual([...w.admitted, ...guest.admitted], []);
  assert.deepEqual([...w.pressed, ...guest.pressed], []);
  assert.equal((await w.request('nobody', '')).status, 401);
});

test('a read reuses what Slack said of the viewer moments ago; a send asks Slack again', async (t) => {
  const w = await world(t);
  const { body: { conversation, revision } } = await w.request('owner', '');
  for (let poll = 0; poll < 3; poll += 1) await w.request('owner', '', { query: `conversation=${conversation}&since=${revision}` });
  await available(w, 'owner');
  assert.deepEqual(w.lookups, [w.ownerSlackUserId], 'the poll does not ask Slack once a second');

  w.guests.add(w.ownerSlackUserId);
  assert.equal((await w.request('owner', '', { query: `since=${revision}` })).status, 200);
  assert.deepEqual(
    await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation, text: 'Hello' } }),
    { status: 403, body: { error: 'chat_unavailable' } },
  );
  assert.deepEqual(w.lookups, [w.ownerSlackUserId, w.ownerSlackUserId]);
  assert.deepEqual(w.admitted, []);
});

test('while the state store reports a level below the one a web turn needs, every route answers that chat is not ready', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  w.level.value = 0;
  for (const answer of await everyRoute(w, 'owner', conversation)) {
    assert.deepEqual([answer.status, answer.body], [503, { error: 'chat_not_ready' }], answer.route || '/');
  }
  assert.deepEqual(w.admitted, []);
});

test('a send is accepted once per client message id, and the id is bound to its text', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  const sendAs = (key: string | undefined, text: unknown) =>
    w.request('owner', '/messages', { method: 'POST', ...(key ? { key } : {}), body: { conversation, text } });

  const first = await sendAs('message-1', 'What is on today?');
  assert.deepEqual(first, { status: 200, body: { conversation, revision: 1, accepted: true } });
  assert.deepEqual(await sendAs('message-1', 'What is on today?'), first, 'a retry gets the same answer');
  assert.deepEqual(w.admitted, ['What is on today?'], 'and admits nothing more');
  assert.deepEqual(await sendAs('message-1', 'Something else'), { status: 409, body: { error: 'duplicate_message' } });

  for (const [key, text] of [[undefined, 'No key'], ['message-2', ''], ['message-2', 'x'.repeat(40_001)], ['message-2', 7], ['bad key!', 'Hi']] as const) {
    assert.deepEqual(await sendAs(key, text), { status: 400, body: { error: 'invalid_message' } }, JSON.stringify([key, String(text).slice(0, 8)]));
  }
  assert.deepEqual(
    await w.request('owner', '/messages', { method: 'POST', key: 'message-3', body: { conversation: 'another-handle', text: 'Hi' } }),
    { status: 409, body: { error: 'conversation_replaced', conversation } },
  );
  for (const named of [{}, { conversation: 7 }, { conversation: null }]) {
    assert.deepEqual(
      await w.request('owner', '/messages', { method: 'POST', key: 'message-4', body: { ...named, text: 'Into whichever chat is live' } }),
      { status: 400, body: { error: 'invalid_request' } },
      'a send names its generation',
    );
  }
  assert.deepEqual(w.admitted, ['What is on today?']);

  const { body } = await w.request('owner', '');
  assert.deepEqual(body.messages.map((message: Json) => [message.from, message.text.text, message.clientMessageId]), [
    ['person', 'What is on today?', 'message-1'],
  ]);
});


test('a read gives the display model, with names the viewer may see and nothing Slack or internal', async (t) => {
  const w = await world(t);
  await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation: (await w.request('owner', '')).body.conversation, text: 'Hi' } });
  const ts = post(w, 'A card', CARD);
  const { status, body } = await w.request('owner', '');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), ['agentChanged', 'conversation', 'deleted', 'messages', 'modal', 'olderCursor', 'revision', 'running', 'status']);
  assert.deepEqual([body.modal, body.olderCursor, body.deleted, body.running, body.status, body.agentChanged], [null, null, [], false, null, false]);

  const card = body.messages[1];
  assert.deepEqual(card.names, [
    { kind: 'user', name: 'Robin Vale' }, { kind: 'user', name: 'Sam Rivera' }, { kind: 'channel', name: 'general' },
    { kind: 'channel', name: 'private-channel' }, { kind: 'group', name: 'support' },
  ], 'a private Channel the viewer is not in has no name');
  assert.equal(card.sender.name, 'Sprout');
  assert.equal(body.messages[0].sender.name, 'Owner');
  assert.deepEqual(card.blocks[1].elements[2].options, [{ text: { type: 'plain_text', text: 'general' } }], 'a picker offers what the viewer can see');

  const sent = JSON.stringify(body);
  for (const leak of [/[CDGUTW][A-Z0-9]{8,}/, /Dweb_/, /action_id/, /block_id/, /private_metadata/, /surface0001/, /chickpea\.ui/, /"value"/]) {
    assert.doesNotMatch(sent, leak);
  }
  assert.ok(!sent.includes(ts) && !sent.includes(w.channel()), 'no ts and no channel id');
  for (const element of card.blocks[1].elements) assert.match(element.token, /^[0-9a-f]{40,}$/);
  assert.equal(new Set([card.key, body.messages[0].key, ...card.blocks[1].elements.map((element: Json) => element.token)]).size, 5);
  assert.deepEqual((await w.request('owner', '')).body.messages, body.messages, 'a message keeps its key and its tokens from one read to the next');
});

test('a read by revision gives what changed, the keys of what was deleted, the working status, and a changed Agent', async (t) => {
  const w = await world(t);
  const first = post(w, 'First');
  post(w, 'Second');
  const { body: start } = await w.request('owner', '');
  assert.deepEqual(start.messages.map((message: Json) => message.text.text), ['First', 'Second']);
  const since = (revision: number) => w.request('owner', '', { query: `conversation=${start.conversation}&since=${revision}` });

  assert.deepEqual((await since(start.revision)).body, { ...start, messages: [] }, 'nothing changed');

  w.logic.execute({ op: 'update', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, ts: first, text: 'First, edited' });
  w.logic.execute({ op: 'set_status', workspaceId: TEAM, channelId: w.channel(), status: { method: 'assistant.threads.setStatus', status: 'Checking HubSpot…' } });
  w.running.value = true;
  const { body: edited } = await since(start.revision);
  assert.deepEqual(edited.messages.map((message: Json) => [message.key, message.text.text]), [[start.messages[0].key, 'First, edited']]);
  assert.ok(edited.messages[0].revision > start.messages[0].revision);
  assert.deepEqual([edited.running, edited.status], [true, 'Checking HubSpot…']);
  w.logic.execute({ op: 'set_status', workspaceId: TEAM, channelId: w.channel(), status: { method: 'agents.sessions.setStatus', status: 'processing' } });
  assert.equal((await since(start.revision)).body.status, null, 'an Agent Session\'s state is not a status line');

  w.running.value = false;
  w.logic.execute({ op: 'delete', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, ts: first });
  const { body: deleted } = await since(edited.revision);
  assert.deepEqual([deleted.messages, deleted.deleted, deleted.status], [[], [start.messages[0].key], null], 'a status is shown only while a turn runs');
  assert.deepEqual((await w.request('owner', '')).body.messages.map((message: Json) => message.text.text), ['Second']);

  assert.equal(deleted.agentChanged, false);
  const agent = await w.config.getAgent(AGENT);
  await w.config.updateAgent(AGENT, { instructions: 'Help more.' }, agent.revision, 'system');
  const { body: changed } = await since(deleted.revision);
  assert.equal(changed.agentChanged, true);
  assert.equal((await since(changed.revision)).body.agentChanged, false, 'told once');
  assert.equal((await since(deleted.revision)).body.agentChanged, true, 'and again to a tab that has not heard');

  for (const query of ['since=-1', 'since=1.5', 'since=x', 'before=forged']) {
    assert.deepEqual(await w.request('owner', '', { query }), { status: 400, body: { error: 'invalid_request' } }, query);
  }
});

test('the first read gives the latest page, and a cursor gives the page before it', async (t) => {
  const w = await world(t);
  for (let index = 1; index <= 120; index += 1) post(w, `Message ${index}`);
  const texts = (body: Json) => body.messages.map((message: Json) => message.text.text);

  const { body: latest } = await w.request('owner', '');
  assert.deepEqual([texts(latest).length, texts(latest)[0], texts(latest).at(-1)], [50, 'Message 71', 'Message 120']);
  const { body: middle } = await w.request('owner', '', { query: `before=${latest.olderCursor}` });
  assert.deepEqual([texts(middle).length, texts(middle)[0], texts(middle).at(-1)], [50, 'Message 21', 'Message 70']);
  const { body: oldest } = await w.request('owner', '', { query: `before=${middle.olderCursor}` });
  assert.deepEqual([texts(oldest).length, texts(oldest)[0], oldest.olderCursor], [20, 'Message 1', null]);
});

test('a press reaches the handler as the Slack action of the control the person saw, with what they entered beside it', async (t) => {
  const w = await world(t);
  const ts = post(w, 'A card', CARD);
  const { body } = await w.request('owner', '');
  const { conversation } = body;
  const [card] = body.messages;
  const [button, select, picker] = card.blocks[1].elements;
  const why = card.blocks[2].element;
  const pressAs = (key: string, extra: Json) => w.request('owner', '/press', {
    method: 'POST', key, body: { conversation, message: card.key, messageRevision: card.revision, ...extra },
  });

  const answer = await pressAs('press-1', { control: button.token, values: { [why.token]: 'Because', [select.token]: 1, [picker.token]: 0 } });
  assert.deepEqual(answer, { status: 200, body: { conversation, revision: body.revision } });
  const [action] = w.pressed;
  assert.ok(action);
  const { actionTs, ...pressedAction } = action;
  assert.match(actionTs, /^\d{10}\.\d{6}$/);
  assert.deepEqual(pressedAction, {
    workspaceId: TEAM, userId: w.ownerSlackUserId, containerType: 'message', channelId: w.channel(), messageTs: ts, threadTs: null,
    isEphemeral: false, viewId: null, actionId: 'chickpea.ui.v1.choice.0', blockId: 'chickpea.ui.v1.a.surface0001',
    actionType: 'button', value: 'surface0001:0', selected: [], triggerId: 'web',
    state: {
      'chickpea.ui.v1.f.surface0001': { 'chickpea.ui.v1.why': { type: 'plain_text_input', value: 'Because' } },
      'chickpea.ui.v1.a.surface0001': {
        'chickpea.ui.v1.pick': { type: 'static_select', selected: ['surface0001:1'] },
        'chickpea.ui.v1.channel': { type: 'conversations_select', selected: ['C_PUBLIC001'] },
      },
    },
    message: { ts, text: 'A card', blocks: CARD },
  });

  await pressAs('press-2', { control: select.token, choice: 1 });
  assert.deepEqual([w.pressed[1]?.actionId, w.pressed[1]?.selected], ['chickpea.ui.v1.pick', ['surface0001:1']]);
});

test('a press is refused for a control the person did not see: a stale revision, a forged or foreign token, a choice not issued', async (t) => {
  const w = await world(t);
  const ts = post(w, 'A card', CARD);
  const { body } = await w.request('owner', '');
  const { conversation } = body;
  const [card] = body.messages;
  const [button, select, picker] = card.blocks[1].elements;
  let keys = 0;
  const pressAs = (extra: Json) => w.request('owner', '/press', {
    method: 'POST', key: `press-${keys += 1}`, body: { conversation, message: card.key, messageRevision: card.revision, control: button.token, ...extra },
  });
  const invalid = { status: 400, body: { error: 'invalid_request' } };
  const stale = { status: 409, body: { error: 'stale_control' } };

  assert.deepEqual(await pressAs({ control: `${button.token.slice(0, -2)}${button.token.endsWith('00') ? 'ff' : '00'}` }), invalid, 'a forged token');
  assert.deepEqual(await pressAs({ control: '1.elements.0' }), invalid, 'a block path');
  assert.deepEqual(await pressAs({ message: 'forged-key' }), invalid, 'a forged message key');
  assert.deepEqual(await pressAs({ control: card.key }), invalid, 'a key is no token');
  assert.deepEqual(await pressAs({ control: select.token, choice: 2 }), invalid, 'an option the select does not have');
  assert.deepEqual(await pressAs({ control: select.token }), invalid, 'no choice');
  assert.deepEqual(await pressAs({ control: picker.token, choice: 1 }), invalid, 'a Channel the server did not issue');
  assert.deepEqual(await pressAs({ values: { [select.token]: 5 } }), invalid, 'a value not issued beside the press');
  assert.deepEqual(await pressAs({ values: { forged: 'x' } }), invalid, 'a forged field token');
  assert.deepEqual(await pressAs({ messageRevision: card.revision - 1 }), stale);
  assert.deepEqual(await pressAs({ dismiss: true, control: undefined }), invalid, 'a message is not dismissed');
  assert.deepEqual(await pressAs({ dismiss: true }), invalid, 'a dismiss names no control');
  assert.deepEqual(await pressAs({ control: undefined }), invalid, 'a press names its control');

  // The same Agent's conversation of another person: the member may chat with the public Agent once they may edit it.
  await w.config.updateAgent(PUBLIC_AGENT, { editPolicy: 'all_workspace_members' }, (await w.config.getAgent(PUBLIC_AGENT)).revision, 'system');
  const { body: theirs } = await w.request('member', '', { agent: PUBLIC_AGENT });
  const other = w.logic.open({ workspaceId: TEAM, agentId: PUBLIC_AGENT, membershipId: (await w.config.getAgent(PUBLIC_AGENT)).creatorMembershipId!, slackUserId: w.ownerSlackUserId });
  w.logic.execute({ op: 'post', workspaceId: TEAM, channelId: other.channelId, botUserId: BOT, text: 'A card', blocks: CARD });
  const { body: ownerOther } = await w.request('owner', '', { agent: PUBLIC_AGENT });
  const foreign = ownerOther.messages[0];
  assert.deepEqual(await pressAs({ control: foreign.blocks[1].elements[0].token }), invalid, 'a token from another conversation');
  assert.deepEqual(await pressAs({ message: foreign.key, messageRevision: foreign.revision }), invalid, 'a message key from another conversation');
  assert.deepEqual(
    await w.request('member', '/press', { method: 'POST', key: 'press-m', agent: PUBLIC_AGENT, body: { conversation: theirs.conversation, message: foreign.key, messageRevision: foreign.revision, control: foreign.blocks[1].elements[0].token } }),
    invalid, 'another person\'s key and token',
  );

  w.logic.execute({ op: 'update', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, ts, text: 'Answered', blocks: [] });
  assert.deepEqual(await pressAs({}), stale, 'the message changed since it was drawn');
  assert.deepEqual(w.pressed, []);
});

test('Stop asks the running turn of this generation to stop, and a stale tab stops nothing', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  const stop = (key: string, named: string) => w.request('owner', '/stop', { method: 'POST', key, body: { conversation: named } });
  assert.deepEqual(await stop('stop-0', conversation), { status: 200, body: { conversation, revision: 0 } }, 'a conversation with no message has no turn');
  w.stops.length = 0;
  await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation, text: 'Run something long' } });

  assert.deepEqual(await stop('stop-1', conversation), { status: 200, body: { conversation, revision: 1 } });
  const [{ threadKey, reservation, membershipId, ...asked }] = w.stops as [Json];
  assert.deepEqual(asked, { op: 'stop', workspaceId: TEAM, channelId: w.channel() }, 'the route names the conversation, and no time');
  assert.ok(threadKey.startsWith(`${TEAM}:${w.channel()}:`), 'the stop names this generation\'s thread');
  assert.equal(typeof membershipId, 'string');
  assert.equal(reservation.key, 'stop-1', 'and the reservation the state store binds to what it stops');

  assert.deepEqual(await stop('stop-1', conversation), { status: 200, body: { conversation, revision: 1 } }, 'a repeat of the key');
  assert.deepEqual(await stop('stop-2', 'another-handle'), { status: 409, body: { error: 'conversation_replaced', conversation } });
  assert.equal(w.stops.length, 1, 'neither asks again');
  assert.equal((await stop('stop-2', conversation)).status, 200, 'a Stop that named another generation kept nothing under its key');
  assert.deepEqual(await w.request('owner', '/stop', { method: 'POST', body: { conversation } }), { status: 400, body: { error: 'idempotency_key_required' } });

  const reused = { status: 409, body: { error: 'idempotency_key_reused' } };
  assert.deepEqual(await w.request('owner', '/new', { method: 'POST', key: 'stop-1', body: { conversation } }), reused, 'Stop\'s key is not New chat\'s');
  assert.deepEqual(
    await w.request('owner', '/press', { method: 'POST', key: 'stop-1', body: { conversation, message: 'x', messageRevision: 1, control: 'y' } }), reused,
  );
  assert.deepEqual(w.logic.tombstones(TEAM), [], 'and the generation stays');
  assert.equal((await w.request('owner', '/new', { method: 'POST', key: 'new-1', body: { conversation } })).status, 200);
  assert.deepEqual(await stop('new-1', conversation), reused, 'nor New chat\'s key Stop\'s');
});

test('a Stop repeated under its key stops nothing more, whether its answer or the state store\'s reply was lost', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation, text: 'Run something long' } });
  const stop = (key: string) => w.request('owner', '/stop', { method: 'POST', key, body: { conversation } });
  const answer = { status: 200, body: { conversation, revision: 1 } };

  w.failing.panel = (request) => request.op === 'answer' && request.answer !== undefined;
  assert.deepEqual(await stop('stop-1'), answer, 'the turn was asked to stop, though the answer could not be kept');
  assert.deepEqual(await stop('stop-1'), { status: 409, body: { error: 'request_in_progress' } }, 'the key is not given back');
  w.clock.ahead += 60_001;
  assert.deepEqual(await stop('stop-1'), answer);
  assert.deepEqual(await stop('stop-1'), answer, 'now kept');
  assert.equal(w.stops.length, 1, 'the repeat asks the state store to stop nothing');

  w.failing.stop = true;
  assert.equal((await stop('stop-2')).status, 503, 'a stop the state store took and did not answer');
  assert.deepEqual(await stop('stop-2'), answer, 'is answered under its key');
  assert.equal(w.stops.length, 2, 'by what the state store bound it to, with no second stop');
  assert.deepEqual(await stop('stop-3'), answer);
  assert.equal(w.stops.length, 3, 'another Stop is its own');
});

test('New chat replaces the generation: the old handle learns the new one, and a repeated key gets its first answer', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation, text: 'Hello' } });
  const old = w.channel();
  const fresh = (key: string, named: string) => w.request('owner', '/new', { method: 'POST', key, body: { conversation: named } });

  const started = await fresh('new-1', conversation);
  assert.equal(started.status, 200);
  assert.equal(started.body.revision, 0);
  assert.notEqual(started.body.conversation, conversation);
  assert.notEqual(w.channel(), old);
  assert.deepEqual(w.logic.tombstones(TEAM), [old]);
  assert.deepEqual(w.stops.map(({ threadKey }) => threadKey.startsWith(`${TEAM}:${old}:`)), [true], 'the running turn is asked to stop first');

  assert.deepEqual(await fresh('new-1', conversation), started, 'the answer that was lost is given again');
  assert.deepEqual(w.logic.tombstones(TEAM), [old], 'and nothing more is replaced');

  const replaced = { status: 409, body: { error: 'conversation_replaced', conversation: started.body.conversation } };
  assert.deepEqual(await fresh('new-2', conversation), replaced);
  assert.deepEqual(await w.request('owner', '', { query: `conversation=${conversation}&since=1` }), replaced);
  assert.deepEqual(await w.request('owner', '/messages', { method: 'POST', key: 'message-2', body: { conversation, text: 'Still there?' } }), replaced);
  assert.deepEqual(await w.request('owner', '/press', { method: 'POST', key: 'press-1', body: { conversation, message: 'x', messageRevision: 1, control: 'y' } }), replaced);

  const { body } = await w.request('owner', '', { query: `conversation=${started.body.conversation}` });
  assert.deepEqual([body.conversation, body.revision, body.messages], [started.body.conversation, 0, []]);
});

test('a permitted read of what changed writes no audit row; any other chat request writes how it was decided', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  const rows = async (as: string, route: string, init: Parameters<World['request']>[2] = {}) => {
    w.audits.length = 0;
    await w.request(as, route, init);
    return w.audits.map(({ event, outcome, reasonCode }) => [event, outcome, ...(reasonCode ? [reasonCode] : [])].join(':'));
  };
  const empty = { query: `conversation=${conversation}&since=0` };
  assert.deepEqual(await rows('owner', '', empty), [], 'the poll of a conversation that holds nothing yet');
  assert.deepEqual(await rows('owner', '', { query: 'since=0' }), ['authorization:success'], 'revision 0 from a request that names no generation');
  const hello = post(w, 'Hello');
  assert.deepEqual(await rows('owner', '', empty), ['authorization:success'], 'the whole of a short conversation, read from revision 0');
  const poll = { query: `conversation=${conversation}&since=1` };
  const denied = ['authorization:denied:chat_unavailable'];

  assert.deepEqual(await rows('owner', '', poll), []);
  assert.deepEqual(await rows('owner', '', { query: 'since=1' }), ['authorization:success'], 'a revision from a request that names no generation');
  assert.deepEqual(await rows('owner', '', { query: `conversation=${conversation}&since=2` }), ['authorization:success'], 'a revision the conversation has not reached');
  assert.ok(w.logic.execute({ op: 'update', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, ts: hello, text: 'Hello again' }).ok);
  assert.deepEqual(await rows('owner', '', { query: 'since=1' }), ['authorization:success'], 'the whole conversation, changed since the revision');
  assert.deepEqual(await rows('owner', '', poll), [], 'what changed, for the panel that holds the handle');
  assert.deepEqual(await rows('owner', '', { query: `conversation=${conversation}` }), ['authorization:success'], 'the first read');
  assert.deepEqual(await rows('owner', '', { query: `conversation=${conversation}&before=forged` }), ['authorization:success'], 'a page of history');
  assert.deepEqual(await rows('owner', '/availability'), ['authorization:success']);
  assert.deepEqual(await rows('member', '/availability'), denied, 'a Chat button the chat rule hides');
  assert.deepEqual(await rows('owner', '/availability', { agent: 'agent_missing' }), denied);
  assert.deepEqual(await rows('owner', '/stop', { method: 'POST', key: 'stop-1', body: { conversation } }), ['authorization:success']);

  assert.deepEqual(await rows('member', '', poll), denied, 'a poll the chat rule refuses');
  assert.deepEqual(await rows('member', ''), denied);
  assert.deepEqual(await rows('member', '/messages', { method: 'POST', key: 'message-1', body: { conversation, text: 'Hi' } }), denied);
  assert.deepEqual(await rows('member', '/stop', { method: 'POST', key: 'stop-1', agent: PUBLIC_AGENT, body: { conversation } }), denied);
  assert.deepEqual(await rows('token', '', poll), denied, 'a token\'s poll');
  assert.deepEqual(await rows('owner', '', { ...poll, agent: 'agent_missing' }), denied);

  w.audits.length = 0;
  assert.equal((await w.admin('owner', 'POST', `/admin/api/agents/${AGENT}/chat/stop`, 'https://elsewhere.example')).status, 403);
  assert.deepEqual(w.audits.map(({ event, outcome }) => `${event}:${outcome}`), ['authorization:success'], 'a request from another origin, as on any Admin route');

  w.audits.length = 0;
  assert.equal((await w.admin('owner', 'GET', `/admin/api/agents/${AGENT}/chat/stop?since=1`)).status, 404);
  assert.deepEqual(w.audits.map(({ event, outcome }) => `${event}:${outcome}`), ['authorization:success'], 'a path no chat route serves');

  for (let index = 1; index <= 60; index += 1) post(w, `Message ${index}`);
  assert.deepEqual(await rows('owner', '', { query: `conversation=${conversation}&since=0` }), ['authorization:success'], 'history, read by a revision');
  w.level.value = 0;
  assert.deepEqual(await rows('owner', '', poll), ['authorization:success'], 'a poll that was not served');
});

test('the Admin gate holds the sign-in\'s own audit row for a chat request, and writes it unless the request is a permitted poll', async (t) => {
  const w = await world(t, { realAuth: true });
  const { body: { conversation, revision } } = await w.request('owner', '');
  const rows = async (as: string, query: string) => {
    w.audits.length = 0;
    const { status } = await w.request(as, '', { query });
    return [status, ...w.audits.map(({ event, outcome }) => `${event}:${outcome}`)];
  };
  const read = [200, 'authentication:success', 'authorization:success'];
  assert.equal(revision, 0);
  assert.deepEqual(await rows('owner', `conversation=${conversation}&since=0`), [200], 'the poll of a conversation that holds nothing yet');
  assert.deepEqual(await rows('owner', 'since=0'), read, 'revision 0 with no handle is no poll');
  assert.deepEqual(await rows('owner', `conversation=${conversation}`), read);
  assert.deepEqual(await rows('member', `conversation=${conversation}&since=${revision}`), [403, 'authentication:success', 'authorization:denied']);
  assert.deepEqual(await rows('nobody', `since=${revision}`), [401, 'authentication:denied']);

  post(w, 'Hello');
  assert.deepEqual(await rows('owner', `conversation=${conversation}&since=0`), read, 'history from revision 0');
  assert.deepEqual(await rows('owner', `conversation=${conversation}&since=1`), [200]);
  assert.deepEqual(await rows('owner', 'since=1'), read, 'a revision with no handle is no poll');

  const availability = async (as: string) => {
    w.audits.length = 0;
    const { body } = await w.request(as, '/availability');
    return [body.available, ...w.audits.map(({ event, outcome }) => `${event}:${outcome}`)];
  };
  assert.deepEqual(await availability('owner'), [true, 'authentication:success', 'authorization:success']);
  assert.deepEqual(await availability('member'), [false, 'authentication:success', 'authorization:denied'], 'refused by the chat rule, once');

  w.audits.length = 0;
  const large = await w.request('owner', '/stop', { method: 'POST', key: 'stop-large', body: { conversation, padding: 'x'.repeat(1024 * 1024) } });
  assert.deepEqual(large, { status: 413, body: { error: 'request_too_large' } });
  assert.deepEqual(
    w.audits.map(({ event, outcome }) => `${event}:${outcome}`), ['authentication:success', 'authorization:success'],
    'a body found too large as it was read',
  );

  w.audits.length = 0;
  await w.admin('owner', 'GET', `/admin/api/agents/${AGENT}/memory?since=1`);
  assert.deepEqual(
    w.audits.map(({ event, outcome }) => `${event}:${outcome}`), ['authentication:success', 'authorization:success'],
    'no other path is a poll',
  );
});
