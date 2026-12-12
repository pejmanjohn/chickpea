import assert from 'node:assert/strict';
import { test } from 'node:test';

import { connectionAccountSecretSettingKey } from '../src/config/connector-secrets.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import { KEY_SETUP_TOOL_DATA_NAME } from '../src/slack/ui/surface.ts';
import { AGENT, TEAM, buttons, opened, said, texts, withLane, type Json, type Lane } from './helpers/web-chat-lane.ts';

const SLACK_WRITE = /^(chat|files|reactions|assistant|agents|views|pins|canvases)\./;
/** Split so no scanner reads the test's key as a real one. */
const KEY = ['sk', 'webchat', '4c1e9a7d2b6f8053'].join('-');
const KEY_HOST = 'api.tasks.invalid';

/** The inputs of a drawn modal, in order. */
const fields = (modal: Json): Json[] => (modal.blocks as Json[]).filter((block) => block.type === 'input');
const read = async (lane: Lane, conversation: string): Promise<Json> =>
  (await lane.request('owner', '', { query: `conversation=${conversation}` })).body;
const press = (lane: Lane, key: string, body: Json) => lane.request('owner', '/press', { key, body });

/**
 * Every row of every table of the installation's database, as text: the
 * conversation, the cards, turn jobs and run text, the setup and its
 * receipt, the audit rows, and the settings a connection's key is kept in.
 */
function everyRow(lane: Lane): string {
  return lane.db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map(({ name }) => `${String(name)}: ${JSON.stringify(lane.db.all(`SELECT * FROM "${String(name)}"`))}`)
    .join('\n');
}

async function capturingLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: string }> {
  const lines: unknown[][] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const previous = methods.map((method) => console[method]);
  for (const method of methods) console[method] = (...args: unknown[]) => { lines.push(args); };
  try {
    return { result: await run(), logs: JSON.stringify(lines) };
  } finally {
    methods.forEach((method, index) => { console[method] = previous[index]!; });
  }
}

// Defect caught: a form too long for a card, whose Fill in button did nothing in a web chat.
test('the Agent\'s form opens a modal in web chat, field errors keep it open, and the submitted form continues the turn', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    lane.models.push(async (turn) => {
      await turn.card('request_form', {
        title: 'Trip details',
        fields: [
          { key: 'from', label: 'From', type: 'text', required: true },
          { key: 'to', label: 'To', type: 'text', required: true },
          { key: 'when', label: 'When', type: 'date' },
          { key: 'class', label: 'Class', type: 'choice', options: ['Economy', 'Business'] },
        ],
      });
      return 'A few details, please.';
    });
    const asked = await said(lane, conversation, 'Book a trip.');
    assert.equal(asked.modal, null);
    const card = (asked.messages as Json[]).at(-1)!;
    const [fillIn] = buttons(card);
    assert.ok(fillIn, 'the form\'s card offers its button');

    const pressed = await press(lane, 'open-1', { conversation, message: card.key, messageRevision: card.revision, control: fillIn.token });
    assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
    assert.equal(lane.ran.length, 1, 'opening a form is no turn');
    const { modal } = await read(lane, conversation);
    assert.ok(modal, 'the read gives the open modal');
    assert.deepEqual([modal.title.text, modal.submit.text, modal.close.text], ['Trip details', 'Submit', 'Cancel']);
    assert.deepEqual(fields(modal).map((field) => [field.label.text, field.element.type]),
      [['From', 'plain_text_input'], ['To', 'plain_text_input'], ['When', 'datepicker'], ['Class', 'static_select']]);
    assert.doesNotMatch(JSON.stringify(modal), /action_id|block_id|callback_id|private_metadata|chickpea\.ui|Dweb_/);
    assert.deepEqual(await press(lane, 'open-1', { conversation, message: card.key, messageRevision: card.revision, control: fillIn.token }),
      pressed, 'a repeat of the press opens nothing more');
    assert.equal((await read(lane, conversation)).modal.revision, modal.revision);

    const [from, to, when, seat] = fields(modal).map((field) => field.element.token as string);
    const submit = { conversation, message: modal.key, messageRevision: modal.revision, control: modal.token };
    const missing = await press(lane, 'submit-1', { ...submit, values: { [from!]: 'Lisbon', [to!]: '  ' } });
    assert.equal(missing.status, 200, JSON.stringify(missing.body));
    assert.deepEqual(Object.keys(missing.body), ['errors']);
    assert.deepEqual(Object.keys(missing.body.errors), [to], 'the error names the empty field by its token');
    assert.deepEqual((await read(lane, conversation)).modal, modal, 'and the modal stays open as it was');
    assert.equal(lane.ran.length, 1);

    assert.deepEqual(await press(lane, 'submit-2', { ...submit, values: { [from!]: 'Lisbon', [to!]: 'Porto', [seat!]: 7 } }),
      { status: 400, body: { error: 'invalid_request' } }, 'a choice the select does not offer');

    let heard = '';
    lane.models.push((turn) => {
      heard = turn.said;
      return 'Booked.';
    });
    const values = { [from!]: 'Lisbon', [to!]: 'Porto', [when!]: '2027-03-04', [seat!]: 1 };
    const submitted = await press(lane, 'submit-3', { ...submit, values });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.deepEqual(Object.keys(submitted.body).sort(), ['conversation', 'revision']);
    const answered = await lane.settled('owner', conversation);
    assert.equal(answered.modal, null, 'the submitted modal is closed');
    assert.match(heard, /Lisbon/);
    assert.match(heard, /Porto/);
    assert.match(heard, /2027-03-04/);
    assert.match(heard, /business/i);
    assert.equal(texts(answered).at(-1), 'Booked.');
    assert.deepEqual(buttons((answered.messages as Json[]).find((message) => message.key === card.key)!), [], 'the answered form offers no button');

    assert.deepEqual(await press(lane, 'submit-3', { ...submit, values }), submitted, 'a repeat of the key gets the first answer');
    assert.deepEqual(await press(lane, 'submit-4', { ...submit, values }), { status: 409, body: { error: 'stale_control' } });
    assert.equal(lane.ran.length, 2, 'the form is answered once');
    assert.deepEqual(lane.sentToSlack().filter((method) => SLACK_WRITE.test(method)), [], 'Slack hears of no modal');
  });
});

// Defect caught: "Something else…" on a question, which opens a one-field modal, answered `unsupported`.
test('a question\'s "Something else…" opens its modal, a dismiss closes it, and a typed answer reaches the Agent', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    lane.models.push(async (turn) => {
      await turn.card('ask_user', { question: 'Which week should I plan?', options: [{ label: 'This week' }, { label: 'Next week' }] });
      return 'One question first.';
    });
    const card = ((await said(lane, conversation, 'Plan my week.')).messages as Json[]).at(-1)!;
    const other = buttons(card).find((button) => button.text.text === 'Something else…')!;
    const open = (key: string) => press(lane, key, { conversation, message: card.key, messageRevision: card.revision, control: other.token });

    assert.equal((await open('open-1')).status, 200);
    const first = (await read(lane, conversation)).modal as Json;
    assert.deepEqual([first.title.text, first.submit.text, fields(first).length], ['Your answer', 'Send', 1]);
    const address = (modal: Json) => ({ conversation, message: modal.key, messageRevision: modal.revision });
    assert.deepEqual(await press(lane, 'close-0', { ...address(first), dismiss: true, control: first.token }),
      { status: 400, body: { error: 'invalid_request' } }, 'a dismiss names no control');
    assert.equal((await press(lane, 'close-1', { ...address(first), dismiss: true })).status, 200);
    assert.equal((await read(lane, conversation)).modal, null, 'a dismissed modal stays closed after a reload');
    assert.equal((await press(lane, 'close-2', { ...address(first), dismiss: true })).status, 200, 'closing what is closed is no error');
    assert.deepEqual(
      await press(lane, 'late-1', { ...address(first), control: first.token, values: { [fields(first)[0]!.element.token]: 'The week after' } }),
      { status: 409, body: { error: 'stale_control' } }, 'a submit of the dismissed modal',
    );

    assert.equal((await open('open-2')).status, 200);
    const second = (await read(lane, conversation)).modal as Json;
    assert.ok(second.revision > first.revision, 'a modal opened again has a new revision');
    assert.notEqual(second.key, first.key);
    assert.deepEqual(
      await press(lane, 'late-2', { ...address(second), control: first.token, values: {} }),
      { status: 400, body: { error: 'invalid_request' } }, 'the earlier modal\'s token does not submit this one',
    );
    assert.deepEqual(
      await press(lane, 'late-3', { ...address(second), messageRevision: first.revision, control: second.token, values: {} }),
      { status: 409, body: { error: 'stale_control' } }, 'a revision the modal is not at',
    );
    assert.deepEqual(
      await lane.request('token', '/press', { key: 'token-1', body: { ...address(second), control: second.token, values: {} } }),
      { status: 403, body: { error: 'chat_unavailable' } }, 'a token principal submits nothing',
    );

    let heard = '';
    lane.models.push((turn) => {
      heard = turn.said;
      return 'Planning the week after.';
    });
    const sent = await press(lane, 'answer-1', {
      ...address(second), control: second.token, values: { [fields(second)[0]!.element.token]: 'The week after next' },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const answered = await lane.settled('owner', conversation);
    assert.match(heard, /The week after next/);
    assert.equal(answered.modal, null);
    assert.equal(texts(answered).at(-1), 'Planning the week after.');
    assert.equal(lane.ran.length, 2);
  });
});

// Defect caught: the Add key card's button answered `unsupported` in a web chat, so a key could not be given there.
test('the key card saves a key typed in web chat, and no stored row, response, log or Slack request holds it', async () => {
  await withLane(async (lane) => {
    const { owner } = lane;
    await new ConnectionAccountService({ config: lane.stores.config, settings: lane.stores.settings }).createForAgent({
      principal: {
        userId: owner.user.id, membershipId: owner.membership.id, organizationId: owner.membership.organizationId,
        role: owner.membership.role, authenticatorKind: 'better_auth', credentialId: 'session', correlationId: 'key-card', machine: false,
      },
      agentId: AGENT, workspaceId: TEAM, ownerKind: 'team', providerId: 'tasks', label: 'Tasks',
      policy: {
        kind: 'api', allowedHosts: [KEY_HOST], pathPrefixes: ['/v1'], headerName: 'Authorization',
        headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], authMode: 'credential',
      },
      pendingSetup: true,
      allowedCapabilities: [],
    });
    const conversation = await opened(lane);
    let setup: Json | undefined;
    lane.models.push(async (turn) => {
      setup = await turn.manage('apply_workspace_changes', {
        idempotencyKey: 'web-key-setup',
        operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'api_connection', agentId: AGENT, connectionId: 'tasks' } }],
      });
      // As apply_workspace_changes leaves it for the turn, which then looks for its Add key card.
      return { text: 'Use the Add key button below.', data: { [KEY_SETUP_TOOL_DATA_NAME]: [{ ran: true }] } };
    });
    const responses: string[] = [];
    const heard = async (answer: Promise<{ status: number; body: Json }>) => {
      const settled = await answer;
      responses.push(JSON.stringify(settled));
      return settled;
    };
    const asked = await said(lane, conversation, 'Connect Tasks.');
    assert.equal(setup?.result?.outcomes?.[0]?.disposition, 'setup_required', JSON.stringify(setup));
    assert.equal(setup?.result?.outcomes?.[0]?.setupUrl, undefined, 'the Agent is given no link');
    const card = (asked.messages as Json[]).at(-1)!;
    const [addKey] = buttons(card);
    assert.match(addKey?.text.text ?? '', /Add key/, JSON.stringify(card));

    const requests: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (new URL(url).hostname !== KEY_HOST) return realFetch(input, init);
      requests.push(`${url} ${new Headers(init?.headers).get('authorization')}`);
      return Response.json({ ok: true });
    }) as typeof fetch;
    lane.models.push(() => 'Tasks is connected.');
    let logs = '';
    try {
      ({ logs } = await capturingLogs(async () => {
        const open = await heard(press(lane, 'key-open', { conversation, message: card.key, messageRevision: card.revision, control: addKey!.token }));
        assert.equal(open.status, 200, JSON.stringify(open.body));
        const shown = await heard(lane.request('owner', '', { query: `conversation=${conversation}` }));
        const modal = shown.body.modal as Json;
        assert.ok(modal, 'the key form is the open modal');
        assert.deepEqual([modal.title.text, modal.submit.text], ['Add API key', 'Save key']);
        const [field] = fields(modal);
        assert.deepEqual([field!.label.text, field!.element.type, field!.element.initial], ['API key', 'plain_text_input', undefined]);
        const submit = { conversation, message: modal.key, messageRevision: modal.revision, control: modal.token };

        const spaced = await heard(press(lane, 'key-1', { ...submit, values: { [field!.element.token]: `${KEY} extra` } }));
        assert.deepEqual(spaced, {
          status: 200, body: { errors: { [field!.element.token]: 'Paste only the key. It can\'t contain spaces or line breaks.' } },
        });
        const again = await heard(lane.request('owner', '', { query: `conversation=${conversation}` }));
        assert.deepEqual(again.body.modal, modal, 'the form stays open, and gives back nothing that was typed');
        assert.deepEqual(requests, [], 'a key that was refused is sent nowhere');

        const saved = await heard(press(lane, 'key-2', { ...submit, values: { [field!.element.token]: `Bearer ${KEY}` } }));
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.deepEqual(await heard(press(lane, 'key-2', { ...submit, values: { [field!.element.token]: `Bearer ${KEY}` } })), saved);
        const settled = await lane.settled('owner', conversation);
        responses.push(JSON.stringify(settled));
        assert.equal(settled.modal, null, 'the saved key\'s form is closed');
        const redrawn = (settled.messages as Json[]).find((message) => message.key === card.key)!;
        assert.match(JSON.stringify(redrawn), /added the \*Tasks\* key/);
        assert.deepEqual(buttons(redrawn), []);
        responses.push(JSON.stringify(await lane.request('owner', '', { query: `conversation=${conversation}&since=0` })));
        responses.push(JSON.stringify(await lane.admin('owner', `/admin/api/agents/${AGENT}`)));
      }));
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(requests.length, 1, 'the key is checked with one request');
    assert.match(requests[0]!, new RegExp(`^https://${KEY_HOST.replaceAll('.', '\\.')}/v1\\S* Bearer ${KEY}$`), 'sent to the connection\'s own host only');
    const account = (await lane.stores.config.listConnectionAccounts(TEAM)).find(({ label }) => label === 'Tasks')!;
    assert.equal(await lane.stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)), KEY,
      'the connection holds the key, through the save a Slack form uses');
    assert.equal(lane.ran.length, 2, 'the saved key wakes the Agent once');

    const rows = everyRow(lane);
    for (const table of [
      'web_chat_conversations', 'web_chat_messages', 'web_chat_answers', 'ui_surfaces', 'turn_jobs', 'ledger_content',
      'management_setup_operations', 'management_receipt_outbox', 'audit_events', 'app_settings',
    ]) {
      assert.ok(rows.includes(`${table}: [{`), `the scan reads the rows of ${table}`);
    }
    for (const [where, text] of [
      ['a row of any table', rows],
      ['a response', responses.join('\n')],
      ['a log line', logs],
      ['a request to Slack', JSON.stringify(lane.wire())],
    ] as const) {
      assert.ok(!text.includes(KEY), `${where} holds the key`);
      assert.ok(!text.includes(KEY.slice(3)), `${where} holds part of the key`);
    }
    assert.match(logs, /slack_key_form/);
    assert.deepEqual(lane.sentToSlack().filter((method) => SLACK_WRITE.test(method)), [], 'Slack hears of no key form');
  });
});
