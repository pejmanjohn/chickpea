import assert from 'node:assert/strict';
import { test } from 'node:test';

import { connectionAccountSecretSettingKey } from '../src/config/connector-secrets.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import { formFieldActionId, formFieldBlockId, OTHER_ANSWER_VIEW_CALLBACK_ID } from '../src/slack/ui/render-form.ts';
import { KEY_SETUP_TOOL_DATA_NAME } from '../src/slack/ui/surface.ts';
import {
  AGENT, OWNER, PRIVATE_AGENT, TEAM, buttons, capturingLogs, everyRow, fields, opened, press, read, said, withLane, type Json, type Lane,
} from './helpers/web-chat-lane.ts';

/** Split so no scanner reads the test's key as a real one. */
const KEY = ['sk', 'webrace', '8b2d6f4a1c9e7035'].join('-');
const WORKING_KEY = ['sk', 'webrace', '0f1e2d3c4b5a6978'].join('-');
/** Shorter than any redaction looks for, and a scope token as RFC 6749 spells one. */
const SHORT_KEY = 'kZq7_Wx';
/** All digits, as a service can send back in a header read as a number. */
const NUMERIC_KEY = '58213';
const KEY_HOST = 'api.tasks.invalid';

const principalOf = ({ owner }: Lane) => ({
  userId: owner.user.id, membershipId: owner.membership.id, organizationId: owner.membership.organizationId,
  role: owner.membership.role, authenticatorKind: 'better_auth' as const, credentialId: 'session', correlationId: 'key-card', machine: false,
});

async function tasksAccount(lane: Lane) {
  const account = (await lane.stores.config.listConnectionAccounts(TEAM)).find(({ label }) => label === 'Tasks')!;
  return { account, key: await lane.stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)) };
}

/** A Tasks connection, the Add key (or Replace key) card the Agent's setup posts for it, and its form, open. */
async function keyForm(lane: Lane, working = false) {
  const service = new ConnectionAccountService({ config: lane.stores.config, settings: lane.stores.settings });
  await service.createForAgent({
    principal: principalOf(lane), agentId: AGENT, workspaceId: TEAM, ownerKind: 'team', providerId: 'tasks', label: 'Tasks',
    policy: {
      kind: 'api', allowedHosts: [KEY_HOST], pathPrefixes: ['/v1'], headerName: 'Authorization',
      headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], authMode: 'credential', checkRequest: { method: 'GET', path: '/v1/tasks' },
    },
    pendingSetup: true,
    allowedCapabilities: [],
  });
  if (working) {
    const { account } = await tasksAccount(lane);
    await service.setCredentialForAgent({
      principal: principalOf(lane), agentId: AGENT, connectionAccountId: account.id, expectedRevision: account.revision, credential: WORKING_KEY,
    });
  }
  const conversation = await opened(lane);
  lane.models.push(async (turn) => {
    await turn.manage('apply_workspace_changes', {
      idempotencyKey: 'web-key-setup',
      operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'api_connection', agentId: AGENT, connectionId: 'tasks' } }],
    });
    return { text: 'Use the button below.', data: { [KEY_SETUP_TOOL_DATA_NAME]: [{ ran: true }] } };
  });
  const card = ((await said(lane, conversation, 'Connect Tasks.')).messages as Json[]).at(-1)!;
  const [button] = buttons(card);
  assert.match(button?.text.text ?? '', working ? /Replace key/ : /Add key/, JSON.stringify(card));
  const open = await press(lane, 'key-open', { conversation, message: card.key, messageRevision: card.revision, control: button!.token });
  assert.equal(open.status, 200, JSON.stringify(open.body));
  const modal = (await read(lane, conversation)).modal as Json;
  const [field] = fields(modal);
  const submit = (key: string, typed: string) => press(lane, key, {
    conversation, message: modal.key, messageRevision: modal.revision, control: modal.token, values: { [field!.element.token]: typed },
  });
  return { conversation, card, modal, field: field!, submit };
}

/** Tasks, as `answer` has it, for the connection's host only; every request it was sent. */
async function withTasks<T>(answer: (authorization: string | null) => Response | Promise<Response>, run: (requests: string[]) => Promise<T>): Promise<T> {
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (new URL(url).hostname !== KEY_HOST) return realFetch(input, init);
    const authorization = new Headers(init?.headers).get('authorization');
    requests.push(`${url} ${authorization}`);
    return answer(authorization);
  }) as typeof fetch;
  try {
    return await run(requests);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// Defect caught: a 403 whose Bearer challenge named a short typed key as the missing scope put that key in the card, the chat's history and the Agent's wake.
test('a service that echoes a short key typed in web chat leaves it in no row, response, log, Slack request, card or Agent input', async () => {
  for (const replacing of [false, true]) {
    await withLane(async (lane) => {
      const { conversation, card, submit } = await keyForm(lane, replacing);
      let heard = '';
      lane.models.push((turn) => {
        heard = turn.said;
        return 'The key needs a permission.';
      });
      const responses: string[] = [];
      const { logs } = await capturingLogs(() => withTasks((authorization) => authorization === `Bearer ${WORKING_KEY}`
        ? Response.json({ tasks: [] })
        : Response.json({ error: `the token ${SHORT_KEY} lacks a scope` }, {
            status: 403, headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${SHORT_KEY}"` },
          }), async (requests) => {
        const submitted = await submit('key-1', SHORT_KEY);
        assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
        const settled = await lane.settled('owner', conversation);
        assert.deepEqual(requests, [`https://${KEY_HOST}/v1/tasks Bearer ${SHORT_KEY}`], 'the service was sent the key, once');
        responses.push(JSON.stringify([submitted, settled]));
        responses.push(JSON.stringify(await lane.request('owner', '', { query: `conversation=${conversation}&since=0` })));
        responses.push(JSON.stringify(await lane.admin('owner', `/admin/api/agents/${AGENT}`)));
        const redrawn = (settled.messages as Json[]).find((message) => message.key === card.key)!;
        assert.match(JSON.stringify(redrawn), /api\.tasks\.invalid refused this key's request\. The key may be missing a permission\./);
      }));
      assert.equal(lane.ran.length, 2, 'the Agent is woken with what the check found');
      assert.match(heard, /got HTTP 403: api\.tasks\.invalid refused this key's request\. The key may be missing a permission\./);
      assert.match(heard, /with Chickpea's Add key form(?:,|\.| and)/, 'and with where the key was typed, which was not Slack');
      assert.doesNotMatch(heard, /in Slack/);
      const { account, key } = await tasksAccount(lane);
      assert.deepEqual([account.lifecycle, key], replacing ? ['ready', WORKING_KEY] : ['pending', SHORT_KEY]);

      const rows = everyRow(lane).split('\n').filter((row) => !row.startsWith('app_settings: ')).join('\n');
      for (const table of ['web_chat_messages', 'ui_surfaces', 'turn_jobs', 'ledger_content', 'management_setup_operations', 'connection_accounts']) {
        assert.ok(rows.includes(`${table}: [{`), `the scan reads the rows of ${table}`);
      }
      for (const [where, text] of [
        ['a row of any table but the one that keeps a connection\'s key', rows],
        ['a response', responses.join('\n')],
        ['a log line', logs],
        ['a request to Slack', JSON.stringify(lane.wire())],
        ['the Agent\'s input', heard],
      ] as const) {
        assert.ok(!text.includes(SHORT_KEY), `${where} holds the key (${replacing ? 'replacing' : 'pending'})`);
      }
    });
  }
});

// Defect caught: a 429's Retry-After reached the Agent's input as the wait, so a service chose digits the Agent read.
test('a service that limits a key typed in web chat and sends it back as Retry-After leaves no wait of its own in a row, response, log, card or Agent input', async () => {
  await withLane(async (lane) => {
    const { conversation, submit } = await keyForm(lane);
    let heard = '';
    lane.models.push((turn) => {
      heard = turn.said;
      return 'The service is busy.';
    });
    const responses: string[] = [];
    const { logs } = await capturingLogs(() => withTasks(
      () => Response.json({ error: `slow down, ${NUMERIC_KEY}` }, { status: 429, headers: { 'retry-after': NUMERIC_KEY } }),
      async () => {
        const submitted = await submit('key-1', NUMERIC_KEY);
        assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
        responses.push(JSON.stringify([submitted, await lane.settled('owner', conversation)]));
      },
    ));
    assert.match(heard, /got HTTP 429: api\.tasks\.invalid is limiting requests right now[^]*Next step: api\.tasks\.invalid answered 429\. Wait a minute, then try again\./);
    const rows = everyRow(lane).split('\n').filter((row) => !row.startsWith('app_settings: ')).join('\n');
    for (const [where, text] of [['a row', rows], ['a response', responses.join('\n')], ['a log line', logs], ['the Agent\'s input', heard]] as const) {
      assert.doesNotMatch(text, /about \d+ (?:seconds|minutes|hours)|retryAfter/, `${where} holds a wait the service chose`);
    }
    assert.ok(!heard.includes(NUMERIC_KEY) && !responses.join('\n').includes(`, ${NUMERIC_KEY}`), 'and nothing of its answer');
  });
});

/** How a web conversation stops taking a key, and what its submit is answered then. */
const LOSSES: Array<[string, (lane: Lane, conversation: string) => Promise<void>, [status: number, error: string | undefined]]> = [
  ['New chat', async (lane, conversation) => {
    assert.equal((await lane.request('owner', '/new', { key: 'new-1', body: { conversation } })).status, 200);
  }, [409, 'conversation_replaced']],
  ['an Agent turned off', async (lane) => {
    await lane.stores.config.updateAgent(AGENT, { enabled: false }, (await lane.stores.config.getAgent(AGENT)).revision, 'system');
  }, [200, undefined]],
];

// Defect caught: New chat, or the person losing the chat rule, after a key submit had been admitted still checked and saved the key.
test('a key submit paused before its handler sends and saves nothing once New chat replaced the conversation or the chat rule refuses its person', async () => {
  for (const [what, lose, [status]] of LOSSES) {
    await withLane(async (lane) => {
      const { conversation, submit } = await keyForm(lane);
      lane.submitting.before = async () => {
        delete lane.submitting.before;
        await lose(lane, conversation);
      };
      await withTasks(() => Response.json({ tasks: [] }), async (requests) => {
        const submitted = await submit('key-1', KEY);
        assert.equal(submitted.status, status, `${what}: ${JSON.stringify(submitted.body)}`);
        if (status === 409) assert.equal(submitted.body.error, 'conversation_replaced');
        assert.deepEqual(requests, [], `${what}: the key is sent nowhere`);
      });
      const { account, key } = await tasksAccount(lane);
      assert.deepEqual([account.lifecycle, key], ['pending', undefined], `${what}: no key is saved`);
      assert.equal((account.policy as { pendingKey?: unknown }).pendingKey, undefined, what);
      assert.equal(lane.ran.length, 1, `${what}: and no turn is woken`);
    });
  }
});

// Defect caught: a key whose check was in flight when New chat replaced the conversation was written when the check came back.
test('a key whose check is in flight when New chat replaces the conversation, or its person loses the chat rule, is not written', async () => {
  for (const [what, lose, refusal] of LOSSES) {
    await withLane(async (lane) => {
      const { conversation, submit } = await keyForm(lane);
      await withTasks(async () => {
        await lose(lane, conversation);
        return Response.json({ tasks: [] });
      }, async (requests) => {
        const submitted = await submit('key-1', KEY);
        assert.deepEqual([submitted.status, submitted.body.error], refusal, what);
        assert.equal(requests.length, 1, `${what}: the check had left`);
      });
      const { account, key } = await tasksAccount(lane);
      assert.deepEqual([account.lifecycle, key], ['pending', undefined], `${what}: the key it checked is saved nowhere`);
      assert.equal((account.policy as { pendingKey?: unknown }).pendingKey, undefined, what);
      assert.equal(lane.ran.length, 1, `${what}: and no turn is woken`);
    });
  }
});

// Defect caught: the conversation was asked once before a check, so a redirect the service answered after New chat still
// carried the key to its next address.
test('a key whose check is redirected after New chat replaces the conversation, or its person loses the chat rule, goes no further', async () => {
  for (const [what, lose, refusal] of LOSSES) {
    await withLane(async (lane) => {
      const { conversation, submit } = await keyForm(lane);
      await withTasks(async () => {
        await lose(lane, conversation);
        return new Response(null, { status: 307, headers: { location: `https://${KEY_HOST}/v1/tasks/all` } });
      }, async (requests) => {
        const submitted = await submit('key-1', KEY);
        assert.deepEqual([submitted.status, submitted.body.error], refusal, what);
        assert.deepEqual(requests, [`https://${KEY_HOST}/v1/tasks Bearer ${KEY}`], `${what}: the key is not sent to the address the redirect names`);
      });
      const { account, key } = await tasksAccount(lane);
      assert.deepEqual([account.lifecycle, key], ['pending', undefined], `${what}: no key is saved`);
      assert.equal((account.policy as { pendingKey?: unknown }).pendingKey, undefined, `${what}: and no finding about it`);
      assert.equal(lane.ran.length, 1, `${what}: and no turn is woken`);
    });
  }
});

// Defect caught: a refusal in a web chat's modal told the person to reply "in the thread", which a web chat does not have.
test('a modal whose card is closed, answered or gone refuses in the chat\'s words, and the key form names the chat', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    lane.models.push(async (turn) => {
      await turn.card('ask_user', { question: 'Which week should I plan?', options: [{ label: 'This week' }, { label: 'Next week' }] });
      return 'One question first.';
    });
    const card = ((await said(lane, conversation, 'Plan my week.')).messages as Json[]).at(-1)!;
    const [thisWeek] = buttons(card);
    const other = buttons(card).find((button) => button.text.text === 'Something else…')!;
    assert.equal((await press(lane, 'open-1', { conversation, message: card.key, messageRevision: card.revision, control: other.token })).status, 200);
    const modal = (await read(lane, conversation)).modal as Json;
    const token = fields(modal)[0]!.element.token as string;
    const submit = (key: string) => press(lane, key, {
      conversation, message: modal.key, messageRevision: modal.revision, control: modal.token, values: { [token]: 'The week after' },
    });
    const refusal = (message: string) => ({ status: 200, body: { errors: { [token]: message } } });
    const [{ id, expires_at: expiresAt }] = lane.db.all('SELECT id, expires_at FROM ui_surfaces') as [{ id: string; expires_at: number }];

    lane.db.run('UPDATE ui_surfaces SET expires_at = 1 WHERE id = ?', id);
    assert.deepEqual(await submit('closed-1'), refusal('This has closed. Reply in the chat instead.'));
    lane.db.run('UPDATE ui_surfaces SET expires_at = ? WHERE id = ?', expiresAt, id);

    lane.models.push(() => 'This week it is.');
    const now = (await read(lane, conversation)).messages.find((message: Json) => message.key === card.key) as Json;
    assert.equal((await press(lane, 'answer-1', { conversation, message: now.key, messageRevision: now.revision, control: thisWeek!.token })).status, 200);
    await lane.settled('owner', conversation);
    assert.deepEqual((await read(lane, conversation)).modal, modal, 'the modal outlives its card\'s answer');
    assert.deepEqual(await submit('answered-1'), refusal('This was already answered. Close this window.'));

    lane.db.run('DELETE FROM ui_surfaces WHERE id = ?', id);
    assert.deepEqual(await submit('gone-1'), refusal('This is no longer available. Reply in the chat instead.'));
    assert.equal(lane.ran.length, 2, 'no refused submit reaches the Agent');
    assert.deepEqual((await read(lane, conversation)).modal, modal, 'and each leaves the modal open');
  });

  await withLane(async (lane) => {
    const { conversation, modal, field, submit } = await keyForm(lane);
    assert.equal(field.hint.text, 'Only you can see this while you type. It isn\'t kept in this chat, and Sprout uses it without ever seeing it.');
    lane.db.run('DELETE FROM ui_surfaces');
    await withTasks(() => Response.json({ tasks: [] }), async (requests) => {
      assert.deepEqual(await submit('gone-1', KEY),
        { status: 200, body: { errors: { [field.element.token]: 'This is no longer available. Reply in the chat instead.' } } });
      assert.deepEqual(requests, [], 'a key for a card that is gone is sent nowhere');
    });
    assert.deepEqual((await read(lane, conversation)).modal, modal);
  });
});

// Defect caught: the rule that a modal answers a card of its own conversation only had no test, and removing it failed none.
test('a submission in one web conversation that names another conversation\'s card answers nothing', async () => {
  await withLane(async (lane) => {
    const first = await opened(lane);
    lane.models.push(async (turn) => {
      await turn.card('ask_user', { question: 'Which week should I plan?', options: [{ label: 'This week' }, { label: 'Next week' }] });
      return 'One question first.';
    });
    await said(lane, first, 'Plan my week.');
    await opened(lane, 'owner', PRIVATE_AGENT);
    const [{ id, channel_id: cardChannel }] = lane.db.all('SELECT id, channel_id FROM ui_surfaces') as [{ id: string; channel_id: string }];
    const [{ channel_id: other }] = lane.db.all(
      'SELECT channel_id FROM web_chat_conversations WHERE agent_id = ? AND retired_at IS NULL', PRIVATE_AGENT,
    ) as [{ channel_id: string }];
    assert.notEqual(other, cardChannel);
    const submission = {
      workspaceId: TEAM, userId: OWNER, viewId: `${other}.view.1`, callbackId: OTHER_ANSWER_VIEW_CALLBACK_ID, privateMetadata: id,
      state: { [formFieldBlockId(id, 0)]: { [formFieldActionId(0)]: { type: 'plain_text_input', value: 'The week after' } } },
      triggerId: null,
    };
    const { submitWebConversationModal } = await import('../src/channels/slack.ts');
    assert.deepEqual(await submitWebConversationModal(submission, other), {
      responseAction: { response_action: 'errors', errors: { [formFieldBlockId(id, 0)]: 'This is no longer available. Reply in the chat instead.' } },
    });
    assert.equal(lane.db.get('SELECT status FROM ui_surfaces WHERE id = ?', id)!.status, 'open', 'the card is not answered');
    assert.equal(lane.ran.length, 1, 'and its Agent hears nothing');

    lane.models.push(() => 'The week after it is.');
    assert.deepEqual(await submitWebConversationModal(submission, cardChannel), {}, 'the same submission in the card\'s own conversation answers it');
    await lane.settled('owner', first);
    assert.equal(lane.ran.length, 2);
  });
});
