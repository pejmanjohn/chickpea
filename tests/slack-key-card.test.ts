import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkSlackBlocks } from '../src/slack/ui/block-kit-limits.ts';
import { composeBasicCredential } from '../src/connections/key-sending.ts';
import {
  KEY_CHECK_STALE_MS,
  KEY_FIELD_ACTION_ID,
  KEY_PASSWORD_ACTION_ID,
  KEY_USERNAME_ACTION_ID,
  keyCardTransition,
  keyInvalidNotice,
  keyFieldBlockId,
  keyPartActionId,
  keyPartBlockId,
  keyModalView,
  keyPasswordBlockId,
  keyRowAvailability,
  keyRowTransition,
  parseKeyFormMetadata,
  readKeySubmission,
  renderKeyCard,
  type KeyCardSpec,
  type KeyRow,
  type KeyRowState,
  type KeySetupFacts,
} from '../src/slack/ui/key-card.ts';
import { KEY_FORM_CALLBACK_ID, isKeyFormAction, parseUiControl, uiSurfaceId, type UiSurfaceRecord } from '../src/slack/ui/surface.ts';

const NOW = 1_800_000_000_000;
const CARD_ID = uiSurfaceId('msg:C1:1800000000.000100', 'host-key-card');
const BINDING = 'v2:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';

function row(overrides: Partial<KeyRow> = {}): KeyRow {
  return {
    setupOperationId: 'setup_one',
    connectionId: 'connection_one',
    kind: 'api_credential',
    label: 'Linear',
    destinations: ['https://api.linear.app/graphql'],
    state: { is: 'waiting' },
    ...overrides,
  };
}

function card(rows: KeyRow[], overrides: Partial<UiSurfaceRecord> = {}): UiSurfaceRecord & { spec: KeyCardSpec } {
  return {
    id: CARD_ID,
    namespace: 'host',
    workspaceId: 'T1',
    channelId: 'C1',
    threadTs: '1800000000.000100',
    conversationThreadTs: '1800000000.000100',
    conversationKind: 'channel',
    agentId: 'agent_ops',
    turnJobId: 'msg:C1:1800000000.000100',
    requesterUserId: 'U1',
    spec: { kind: 'key_card', agentName: 'Ops', rows },
    status: 'open',
    messageTs: '1800000000.000200',
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: NOW + 86_400_000,
    ...overrides,
  } as UiSurfaceRecord & { spec: KeyCardSpec };
}

const LIVE: KeySetupFacts = {
  setup: { status: 'pending', expiresAt: NOW + 60_000, credentialBinding: BINDING },
  target: { binding: BINDING, valuePrefix: 'Bearer ', ownerKind: 'team', destinations: ['https://api.linear.app/graphql'] },
};

function submission(value: string, overrides: Partial<{ userId: string; privateMetadata: string }> = {}) {
  return {
    workspaceId: 'T1',
    userId: overrides.userId ?? 'U1',
    privateMetadata: overrides.privateMetadata ?? `${CARD_ID}|setup_one|${BINDING}`,
    state: { [keyFieldBlockId(CARD_ID)]: { [KEY_FIELD_ACTION_ID]: { type: 'plain_text_input', value } } },
  };
}

test('a row moves only along its state machine', () => {
  const checking: KeyRowState = { is: 'checking', since: NOW };
  const cases: Array<[KeyRowState, Parameters<typeof keyRowTransition>[1], KeyRowState | undefined]> = [
    [{ is: 'waiting' }, { kind: 'check', at: NOW }, checking],
    [{ is: 'rejected' }, { kind: 'check', at: NOW }, checking],
    [checking, { kind: 'check', at: NOW + 1_000 }, undefined],
    [checking, { kind: 'check', at: NOW + KEY_CHECK_STALE_MS }, { is: 'checking', since: NOW + KEY_CHECK_STALE_MS }],
    [checking, { kind: 'saved', check: 'ok' }, { is: 'added' }],
    [checking, { kind: 'saved', check: 'not_permitted' }, { is: 'added_warning', check: 'not_permitted' }],
    [checking, { kind: 'unsaved', because: 'rejected' }, { is: 'rejected' }],
    [checking, { kind: 'unsaved', because: 'unconfirmed' }, { is: 'unconfirmed' }],
    [{ is: 'unconfirmed' }, { kind: 'check', at: NOW }, undefined],
    [{ is: 'unconfirmed' }, { kind: 'expired', at: NOW }, undefined],
    [checking, { kind: 'unsaved', because: 'changed' }, { is: 'superseded' }],
    [checking, { kind: 'unsaved', because: 'expired' }, { is: 'expired' }],
    [checking, { kind: 'unsaved', because: 'error' }, { is: 'waiting' }],
    [{ is: 'rejected' }, { kind: 'unsaved', because: 'rejected' }, undefined],
    [{ is: 'waiting' }, { kind: 'saved', check: 'ok' }, undefined],
    [{ is: 'waiting' }, { kind: 'expired', at: NOW }, { is: 'expired' }],
    [{ is: 'rejected' }, { kind: 'superseded', at: NOW }, { is: 'superseded' }],
    [checking, { kind: 'expired', at: NOW + 1_000 }, undefined],
    [{ is: 'added' }, { kind: 'check', at: NOW }, undefined],
    [{ is: 'expired' }, { kind: 'superseded', at: NOW }, undefined],
    [{ is: 'superseded' }, { kind: 'saved', check: 'ok' }, undefined],
  ];
  for (const [from, event, to] of cases) {
    assert.deepEqual(keyRowTransition(from, event), to, `${from.is} on ${event.kind}`);
  }
});

test('a card transition changes only the named row', () => {
  const spec = card([row(), row({ setupOperationId: 'setup_two', label: 'Notion' })]).spec;
  const next = keyCardTransition(spec, 'setup_two', { kind: 'check', at: NOW });
  assert.deepEqual(next?.rows.map((candidate) => candidate.state.is), ['waiting', 'checking']);
  assert.equal(keyCardTransition(spec, 'setup_missing', { kind: 'check', at: NOW }), undefined);
});

test('one waiting row renders its button for the requester only, bound to this card', () => {
  const record = card([row()]);
  const rendered = renderKeyCard(record, record.spec);
  assert.equal(rendered.text, 'Linear needs an API key.');
  assert.equal(checkSlackBlocks(rendered.blocks, { text: rendered.text }).ok, true);
  const text = JSON.stringify(rendered.blocks);
  assert.match(text, /:key: \*Linear\* needs an API key/);
  assert.match(text, /Only <@U1> can add it\./);
  const actions = rendered.blocks.find((block) => block.type === 'actions') as { block_id: string; elements: Array<Record<string, string>> };
  const button = actions.elements[0]!;
  assert.equal((button.text as unknown as { text: string }).text, 'Add key');
  assert.equal(isKeyFormAction(button.action_id!), true);
  assert.deepEqual(parseUiControl({ actionId: button.action_id!, blockId: actions.block_id, value: button.value! }), {
    namespace: 'host', kind: 'key_add', surfaceId: CARD_ID, valueIndex: 0,
  });
});

test('a rejected row offers Try again and a finished card collapses to its lines', () => {
  const rejected = card([row({ state: { is: 'rejected' } })]);
  assert.equal(renderKeyCard(rejected, rejected.spec).text,
    'Linear needs an API key. api.linear.app rejected that key, so it wasn\'t saved.');
  const named = card([row({ label: 'Linear <!channel>', state: { is: 'added' } })]);
  assert.equal(renderKeyCard(named, named.spec).text, '<@U1> added the Linear &lt;!channel&gt; key.');
  const shown = JSON.stringify(renderKeyCard(rejected, rejected.spec).blocks);
  assert.match(shown, /:x: api\.linear\.app rejected that key, so it wasn't saved\./);
  assert.match(shown, /"Try again"/);

  const done = card([
    row({ state: { is: 'added' } }),
    row({ setupOperationId: 'setup_two', label: 'Notion', kind: 'mcp_credentials', state: { is: 'expired' } }),
    row({ setupOperationId: 'setup_three', label: 'Sentry', state: { is: 'added_warning', check: 'not_permitted' } }),
    row({ setupOperationId: 'setup_four', label: 'Mistral', state: { is: 'unconfirmed' } }),
  ]);
  const collapsed = renderKeyCard(done, done.spec);
  assert.equal(collapsed.text, [
    '<@U1> added the Linear key.',
    'Notion: This key request expired. Ask Ops for a new one.',
    '<@U1> added the Sentry key. The service turned down Chickpea\'s check, so the key may be missing a permission.',
    'Mistral: api.linear.app didn\'t confirm that key, so it wasn\'t saved.',
  ].join('\n'), 'notifications and search read what the card now says');
  assert.equal(collapsed.blocks.length, 1);
  assert.equal(checkSlackBlocks(collapsed.blocks, { text: collapsed.text }).ok, true);
  assert.deepEqual((collapsed.blocks[0]!.text as { text: string }).text.split('\n'), [
    ':white_check_mark: <@U1> added the *Linear* key.',
    '*Notion*: This key request expired. Ask Ops for a new one.',
    ':white_check_mark: <@U1> added the *Sentry* key. The service turned down Chickpea\'s check, so the key may be missing a permission.',
    '*Mistral*: api.linear.app didn\'t confirm that key, so it wasn\'t saved.',
  ]);
});

test('a failed row says what Chickpea\'s check found and whether the current key stays', () => {
  const checking: KeyRowState = { is: 'checking', since: NOW };
  const forbidden = keyRowTransition(checking, {
    kind: 'unsaved', because: 'rejected', kept: true,
    reason: 'mcp.linear.app refused this key\'s request because the key is missing a permission: read:<issues>.',
  });
  assert.deepEqual(forbidden, {
    is: 'rejected', kept: true,
    reason: 'mcp.linear.app refused this key\'s request because the key is missing a permission: read:<issues>.',
  });
  const replacing = card([row({ kind: 'mcp_credentials', replaces: true, state: forbidden! })]);
  const rendered = renderKeyCard(replacing, replacing.spec);
  assert.equal(rendered.text, 'Linear needs a new access token. mcp.linear.app refused this key\'s request because the key is missing a permission: read:&lt;issues&gt;. It wasn\'t saved. The current key is still in use.');
  assert.match(JSON.stringify(rendered.blocks), /"Try again"/, 'a key with the permission may work');

  const signIn = keyRowTransition(checking, {
    kind: 'unsaved', because: 'pending', reason: 'mcp.linear.app asked for a sign-in and didn\'t accept this key.',
  });
  assert.deepEqual(signIn, { is: 'pending', reason: 'mcp.linear.app asked for a sign-in and didn\'t accept this key.' });
  const waiting = card([row({ kind: 'mcp_credentials', state: signIn! })]);
  assert.match(JSON.stringify(renderKeyCard(waiting, waiting.spec).blocks),
    /:warning: mcp\.linear\.app asked for a sign-in and didn't accept this key\. Chickpea saved the key, but it isn't in use until it works\./);

  const long = keyRowTransition(checking, { kind: 'unsaved', because: 'rejected', reason: 'x'.repeat(1_000) });
  assert.ok(long?.is === 'rejected' && (long.reason?.length ?? 0) <= 300, 'a row stores a bounded sentence');
});

test('several rows each carry their own button and status', () => {
  const record = card([
    row(),
    row({ setupOperationId: 'setup_two', label: 'Notion', kind: 'mcp_credentials', state: { is: 'checking', since: NOW } }),
  ]);
  const rendered = renderKeyCard(record, record.spec);
  assert.equal(checkSlackBlocks(rendered.blocks, { text: rendered.text }).ok, true);
  const text = JSON.stringify(rendered.blocks);
  assert.match(text, /:key: \*2 connections need a key\*/);
  assert.match(text, /\*Notion\*\\nChecking the key with api\.linear\.app…/);
  assert.match(text, /Only <@U1> can add them\./);
  assert.deepEqual(text.match(/"(Add key|Try again)"/g), ['"Add key"', '"Try again"'], 'each open row has its button');
});

test('the several-row header and message text count only the rows still needing a key', () => {
  const record = card([
    row({ state: { is: 'added' } }),
    row({ setupOperationId: 'setup_two', label: 'Notion', kind: 'mcp_credentials' }),
    row({ setupOperationId: 'setup_three', label: 'Sentry', state: { is: 'rejected' } }),
  ]);
  const two = renderKeyCard(record, record.spec);
  assert.equal(two.text, '2 connections need a key.');
  assert.match(JSON.stringify(two.blocks), /:key: \*2 connections need a key\*/);

  const next = keyCardTransition(keyCardTransition(record.spec, 'setup_three', { kind: 'check', at: NOW })!,
    'setup_three', { kind: 'saved', check: 'ok' })!;
  const one = renderKeyCard({ ...record, spec: next }, next);
  assert.equal(one.text, '1 connection needs a key.', 'notifications and search stop counting the added rows');
  assert.equal(checkSlackBlocks(one.blocks, { text: one.text }).ok, true);
  const shown = JSON.stringify(one.blocks);
  assert.match(shown, /:key: \*1 connection needs a key\*/);
  assert.match(shown, /Only <@U1> can add it\./);
  assert.deepEqual(shown.match(/"(Add key|Try again)"/g), ['"Add key"'], 'only the open row keeps a button');
});

test('a checking row offers Try again, which opens the form only once the check is stale', () => {
  const record = card([row({ state: { is: 'checking', since: NOW } })]);
  const shown = JSON.stringify(renderKeyCard(record, record.spec).blocks);
  assert.match(shown, /Checking the key with api\.linear\.app….*"Try again"/);
  const facts = { ...LIVE, setup: { ...LIVE.setup!, expiresAt: NOW + 86_400_000 } };
  const click = (now: number) => keyRowAvailability({
    card: record, workspaceId: 'T1', userId: 'U1', setupOperationId: 'setup_one', facts, now,
  });
  assert.equal((click(NOW + 1_000) as { refusal?: string }).refusal, 'busy', 'a running check answers privately');
  assert.equal(click(NOW + KEY_CHECK_STALE_MS).ok, true, 'a check that never finished leaves the row open again');
});

test('the form names where the key goes and who it serves, and carries no key', () => {
  const record = card([row()]);
  const view = keyModalView({ card: record, row: record.spec.rows[0]!, target: LIVE.target! });
  assert.equal(view.callback_id, KEY_FORM_CALLBACK_ID);
  assert.deepEqual(parseKeyFormMetadata(view.private_metadata as string), {
    cardId: CARD_ID, setupOperationId: 'setup_one', binding: BINDING,
  });
  const text = JSON.stringify(view);
  for (const expected of [
    '"Add API key"', '"Save key"', '"Cancel"', '*Linear* for Ops', 'Sent only to `https://api.linear.app/graphql`',
    '"Paste the key"', 'Ops uses this key for everyone who asks it.',
    'Only you can see this while you type. It won\'t be posted in Slack, and Ops uses it without ever seeing it.',
  ]) assert.ok(text.includes(expected), expected);

  const personal = keyModalView({
    card: record,
    row: row({ kind: 'mcp_credentials' }),
    target: { ...LIVE.target!, ownerKind: 'member' },
  });
  assert.match(JSON.stringify(personal), /"Add access token".*Ops uses this key only when you ask it\./s);
});

test('a submission keeps the key only when it is one clean value for a live row', () => {
  const record = card([row()]);
  const read = (value: string, overrides: Parameters<typeof submission>[1] = {}, facts = LIVE, at = NOW) =>
    readKeySubmission({ submission: submission(value, overrides), card: record, facts, now: at });
  const error = (reading: ReturnType<typeof read>) => {
    assert.equal(reading.ok, false);
    return reading.ok ? '' : (reading.responseAction.errors as Record<string, string>)[keyFieldBlockId(CARD_ID)];
  };

  const ok = read('  Bearer lin_api_123\n');
  assert.ok(ok.ok);
  assert.equal(ok.key, 'lin_api_123', 'the connection adds Bearer itself');
  assert.equal(error(read('   ')), 'Paste the key.');
  assert.equal(error(read('lin api')), 'Paste only the key. It can\'t contain spaces or line breaks.');
  assert.equal(error(read('lin\napi')), 'Paste only the key. It can\'t contain spaces or line breaks.');
  assert.equal(error(read('k'.repeat(3_001))), 'This key is too long for Slack. Ask Ops for a setup link instead.');
  assert.equal(error(read('lin_api_123', { userId: 'U2' })), 'Only <@U1> can add this key.');
  assert.equal(error(read('lin_api_123', {}, { ...LIVE, setup: { ...LIVE.setup!, status: 'expired' } })),
    'This key request expired. Ask Ops for a new one.');
  assert.equal(error(read('lin_api_123', {}, LIVE, NOW + 60_000)), 'This key request expired. Ask Ops for a new one.');
  assert.equal(error(read('lin_api_123', {}, { ...LIVE, target: { ...LIVE.target!, binding: 'v2:changed' } })),
    'Where this key goes changed after this form opened. Close it and ask Ops for a new one.');
  assert.equal(error(read('lin_api_123', { privateMetadata: `${CARD_ID}|setup_one|v2:older` })),
    'Where this key goes changed after this form opened. Close it and ask Ops for a new one.');
  const unknown = read('lin_api_123', { privateMetadata: 'not-a-card' });
  assert.deepEqual(unknown.ok ? undefined : unknown.responseAction, { response_action: 'clear' });
  assert.equal(error(read('lin_api_123', { privateMetadata: `${'f'.repeat(32)}|setup_one|${BINDING}` })),
    undefined, 'another card id names no field of this form');

  const checking = card([row({ state: { is: 'checking', since: NOW } })]);
  const busy = readKeySubmission({ submission: submission('lin_api_123'), card: checking, facts: LIVE, now: NOW + 1 });
  assert.equal(busy.ok ? undefined : busy.refusal, 'busy');

  const named = card([row()]);
  named.spec.agentName = 'Ops <!channel>';
  const long = readKeySubmission({ submission: submission('k'.repeat(3_001)), card: named, facts: LIVE, now: NOW });
  assert.equal(long.ok ? undefined : keyInvalidNotice(long.problem),
    'That key wasn\'t saved. This key is too long for Slack. Ask Ops &lt;!channel&gt; for a setup link instead.',
    'a form already closed gets the field\'s words privately, escaped for Slack');
});

const BASIC: KeySetupFacts = {
  ...LIVE,
  target: {
    ...LIVE.target!,
    valuePrefix: 'Basic ',
    destinations: ['https://acme.atlassian.net/rest/api/3'],
    basic: [{ id: 'username', label: 'Username' }, { id: 'password', label: 'Password or token', optional: true }],
  },
};

function basicSubmission(username: string, password: string | undefined) {
  return {
    workspaceId: 'T1',
    userId: 'U1',
    privateMetadata: `${CARD_ID}|setup_one|${BINDING}`,
    state: {
      [keyFieldBlockId(CARD_ID)]: { [KEY_USERNAME_ACTION_ID]: { type: 'plain_text_input', value: username } },
      // Slack leaves an optional field nobody typed in as null.
      [keyPasswordBlockId(CARD_ID)]: { [KEY_PASSWORD_ACTION_ID]: { type: 'plain_text_input', value: password ?? null } },
    },
  };
}

// Defect caught: a Basic connection's form with one key field, so the person base64-encodes user:pass by hand.
test('a connection that sends HTTP Basic gets a username and an optional password field, within Slack\'s limits', () => {
  const record = card([row({ label: 'Jira' })]);
  const view = keyModalView({ card: record, row: record.spec.rows[0]!, target: BASIC.target! });
  assert.ok(checkSlackBlocks(view.blocks as Array<Record<string, unknown>>, { text: 'form' }).ok);
  const inputs = (view.blocks as Array<Record<string, any>>).filter(({ type }) => type === 'input');
  assert.deepEqual(inputs.map(({ block_id, label, optional, element }) => [block_id, label.text, optional ?? false, element.action_id]), [
    [keyFieldBlockId(CARD_ID), 'Username', false, KEY_USERNAME_ACTION_ID],
    [keyPasswordBlockId(CARD_ID), 'Password or token', true, KEY_PASSWORD_ACTION_ID],
  ]);
  const text = JSON.stringify(view);
  for (const expected of ['"Add credentials"', '"Save"', 'If the service takes only a key, paste it here and leave the password empty.', 'Sent only to `https://acme.atlassian.net/rest/api/3`']) {
    assert.ok(text.includes(expected), expected);
  }
  const replacing = keyModalView({ card: record, row: row({ replaces: true }), target: BASIC.target! });
  assert.match(JSON.stringify(replacing), /"Replace credentials"/);
});

test('a Basic submission keeps the two values for the save to compose, and names the field a problem is in', () => {
  const record = card([row()]);
  const read = (username: string, password?: string) =>
    readKeySubmission({ submission: basicSubmission(username, password), card: record, facts: BASIC, now: NOW });
  const ok = read('  ana@example.com ', ' tickets-token-0123 ');
  assert.ok(ok.ok);
  assert.deepEqual(ok.key, { username: 'ana@example.com', password: 'tickets-token-0123' });
  assert.deepEqual((read('tk_0123456789') as { key?: unknown }).key, { username: 'tk_0123456789', password: '' },
    'a key as the username leaves the password empty');
  const errors = (reading: ReturnType<typeof read>) => (reading.ok ? {} : reading.responseAction.errors) as Record<string, string>;
  assert.deepEqual(errors(read('', 'token')), { [keyFieldBlockId(CARD_ID)]: 'Enter the username.' });
  assert.match(errors(read('ana@example.com:token'))[keyFieldBlockId(CARD_ID)]!, /can't contain a colon/);
  assert.match(errors(read(composeBasicCredential({ username: 'ana@example.com', password: 'token' })))[keyFieldBlockId(CARD_ID)]!,
    /already encoded together/);
  assert.deepEqual(Object.keys(errors(read('ana@example.com', 'to\nken'))), [keyPasswordBlockId(CARD_ID)]);
  assert.deepEqual(Object.keys(errors(read('ana@example.com', 'p'.repeat(3_001)))), [keyPasswordBlockId(CARD_ID)],
    'a password too long for Slack is named on its own field');

  // Defect caught: a form opened for one key read as Basic's username, or Basic's username saved as the one key,
  // after the connection changed between the two while the form was open (the binding holds across that change).
  const changed = /^This connection changed after this form opened\. Close this window and open the form again\.$/;
  const oneKey = readKeySubmission({ submission: submission('tk_0123456789'), card: record, facts: BASIC, now: NOW });
  assert.equal(oneKey.ok ? undefined : oneKey.refusal, 'invalid');
  assert.match(errors(oneKey)[keyFieldBlockId(CARD_ID)]!, changed);
  const pair = readKeySubmission({ submission: basicSubmission('ana@example.com', 'tickets-token-0123'), card: record, facts: LIVE, now: NOW });
  assert.equal(pair.ok ? undefined : pair.refusal, 'invalid');
  assert.match(errors(pair)[keyFieldBlockId(CARD_ID)]!, changed);
});

const PARTS: KeySetupFacts = {
  ...LIVE,
  target: {
    ...LIVE.target!,
    valuePrefix: '',
    destinations: ['https://api.metrics.example/v1'],
    parts: [{ id: 'key.1', label: 'App ID' }, { id: 'key.2', label: 'App secret' }],
    layout: 'A'.repeat(22),
  },
};

function partsSubmission(values: readonly string[], layout: string | undefined) {
  return {
    workspaceId: 'T1',
    userId: 'U1',
    privateMetadata: `${CARD_ID}|setup_one|${BINDING}${layout === undefined ? '' : `|${layout}`}`,
    state: Object.fromEntries(values.map((value, index) => [
      keyPartBlockId(CARD_ID, index), { [keyPartActionId(index)]: { type: 'plain_text_input', value } },
    ])),
  };
}

// Defect caught (security review S1, delta N1): a form drawn for one layout of key parts submitted after the parts
// changed, so each value would go where the new layout says; and a form that asks for one key for two values.
test('a key-parts form asks for each value by its label, carries its layout, and refuses a submit for other parts', () => {
  const record = card([row({ label: 'Metrics' })]);
  const view = keyModalView({ card: record, row: record.spec.rows[0]!, target: PARTS.target! });
  assert.ok(checkSlackBlocks(view.blocks as Array<Record<string, unknown>>, { text: 'form' }).ok);
  const inputs = (view.blocks as Array<Record<string, any>>).filter(({ type }) => type === 'input');
  assert.deepEqual(inputs.map(({ block_id, label, element }) => [block_id, label.text, element.action_id]), [
    [keyPartBlockId(CARD_ID, 0), 'App ID', keyPartActionId(0)],
    [keyPartBlockId(CARD_ID, 1), 'App secret', keyPartActionId(1)],
  ]);
  assert.equal(parseKeyFormMetadata(view.private_metadata as string)?.layout, PARTS.target!.layout);
  const read = (values: readonly string[], layout: string | undefined) =>
    readKeySubmission({ submission: partsSubmission(values, layout), card: record, facts: PARTS, now: NOW });
  const ok = read([' app-0042 ', ' secret-0123456789 '], PARTS.target!.layout);
  assert.ok(ok.ok);
  assert.deepEqual(ok.key, { values: ['app-0042', 'secret-0123456789'], layout: PARTS.target!.layout });
  for (const layout of ['B'.repeat(22), undefined]) {
    const stale = read(['app-0042', 'secret-0123456789'], layout);
    assert.equal(stale.ok, false, String(layout));
    assert.match(stale.ok ? '' : stale.problem, /changed after this form opened/);
  }
  const missing = read(['app-0042', ''], PARTS.target!.layout);
  assert.deepEqual(missing.ok ? {} : missing.responseAction.errors, { [keyPartBlockId(CARD_ID, 1)]: 'Paste the App secret.' });
});
