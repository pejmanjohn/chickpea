import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { createMcpConnection, type McpConnectionDefinition } from '@flue/runtime';

import { boundMcpCredentialRef } from '../src/config/connection-credential-binding.ts';
import { allowedToolsAfterMcpDiscovery } from '../src/config/mcp-access.ts';
import { mcpOAuthSettingKeys } from '../src/config/mcp-oauth.ts';
import { saveConfiguredMcpOAuthClient } from '../src/config/mcp-oauth-clients.ts';
import { boundMcpToolResultText } from '../src/config/mcp-tool-result-bound.ts';
import {
  sanitizeMetaAdsBudgetHistoryResponse,
  type MetaAdsBudgetHistory,
  type MetaAdsBudgetHistoryWindow,
} from '../src/config/meta-ads-budget-history.ts';
import {
  compileMetaAdsToolAccess,
  metaAdsOfferedTools,
  metaAdsRuntimeAllowedTools,
  metaAdsToolSchemaSupported,
  metaAdsViewSourceArguments,
} from '../src/config/meta-ads-policy.ts';
import { reviewedMetaAdsTools } from '../src/config/meta-ads-response.ts';
import { resolveProfileMcpConnections, resolveRuntimePlanMcpConnections } from '../src/config/profile-mcp.ts';
import { closeNodeStateStores, getConfigStore, getSettingsStore } from '../src/config/state-backend.ts';
import type { McpConnectionConfig, McpConnectionToolInfo } from '../src/config/types.ts';
import { withEnv } from './helpers/env.ts';
import { META_LIVE_NAMES, metaDiscoveredTool, metaToolSchema } from './helpers/meta-ads-live-tools.ts';

const VIEW = 'chickpea_ads_budget_history';
const SOURCE = 'ads_account_get_activity_logs';
const ACCOUNT = '1234567890';
const META_URL = 'https://mcp.facebook.com/ads';

// --- a synthetic activity log page, shaped like Meta's ------------------------

interface Entry {
  event_type: string;
  actor_id: string;
  actor_name: string;
  object_id: string;
  object_name: string;
  application_name: string;
  datetime: string;
  extra_data: string;
}

const person = { actor_id: '100000000000001', actor_name: 'Synthetic Person', application_name: 'Synthetic App' };

function budgetChange(
  label: string, objectId: string, objectName: string, datetime: string, from: unknown, to: number,
  extra: Record<string, unknown> = {},
): Entry {
  return {
    ...person, event_type: label, object_id: objectId, object_name: objectName, datetime,
    extra_data: JSON.stringify({
      type: 'composite_data',
      old_value: { type: 'payment_amount', currency: 'USD', old_value: from, additional_type: 'status_string',
        additional_value: 'Per day', ...extra },
      new_value: { type: 'payment_amount', currency: 'USD', new_value: to, additional_type: 'status_string',
        additional_value: 'Per day' },
    }),
  };
}

/** Billing is Meta acting, or a transaction, either alone. */
function billed(datetime: string, transaction: string | undefined, actor = { actor_id: '0', actor_name: 'Meta' }): Entry {
  return {
    event_type: 'Account billed', ...actor, object_id: ACCOUNT, object_name: 'Synthetic Account',
    application_name: '', datetime,
    extra_data: JSON.stringify({ type: 'payment_amount', currency: 'USD', new_value: 12_500,
      ...(transaction ? { transaction_id: transaction } : {}), action: 'billed' }),
  };
}

const raise = budgetChange('Ad set budget updated', '120000000000001', 'Synthetic Ad Set A', '01/12/2026 at 09:05',
  2000, 3000, { provider_note: 'drop-me' });
const reversal = budgetChange('Ad set budget updated', '120000000000001', 'Synthetic Ad Set A', '01/12/2026 at 12:00',
  3000, 2000);
const firstCut = budgetChange('Campaign budget updated', '120000000000002', 'Synthetic Campaign B', '01/12/2026 at 13:40',
  5000, 4500);
const secondCut = budgetChange('Campaign budget updated', '120000000000002', 'Synthetic Campaign B', '01/12/2026 at 13:40',
  4500, 4000);
const unreadable = budgetChange('Campaign budget updated', '120000000000003', 'Synthetic Campaign C', '01/12/2026 at 15:30',
  'unknown', 4000);
const bidChange: Entry = {
  ...person, event_type: 'Ad set bid strategy updated', object_id: '120000000000001', object_name: 'Synthetic Ad Set A',
  datetime: '01/12/2026 at 11:00',
  extra_data: JSON.stringify({ type: 'composite_data', old_value: { type: 'bid_strategy', value: 'LOWEST_COST' },
    new_value: { type: 'bid_strategy', value: 'COST_CAP' } }),
};

/** Newest first, as Meta lists them: four changes, one unreadable, three billing entries, a bid change and a duplicate. */
const PAGE: Entry[] = [
  unreadable,
  billed('01/12/2026 at 15:00', '990000000000003'),
  billed('01/12/2026 at 14:20', undefined),
  secondCut,
  firstCut,
  firstCut,
  reversal,
  bidChange,
  billed('01/12/2026 at 09:10', '990000000000001', { actor_id: person.actor_id, actor_name: person.actor_name }),
  raise,
];

function metaAnswer(
  entries: unknown,
  options: { id?: number; wire?: 'json' | 'sse'; structured?: unknown; text?: unknown } = {},
): Response {
  const payload = { result: typeof entries === 'string' ? entries : JSON.stringify(entries),
    client_conversation_id: 'synthetic-conversation' };
  const body = { jsonrpc: '2.0', id: options.id ?? 7, result: {
    content: [{ type: 'text', text: JSON.stringify(options.text ?? payload) }],
    structuredContent: options.structured ?? payload,
  } };
  return options.wire === 'sse'
    ? new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    : Response.json(body);
}

const START = '2026-12-01T00:00:00Z';
const WINDOW: MetaAdsBudgetHistoryWindow = { start_time: START, end_time: '2026-12-02T00:00:00Z', limit: 50 };

async function history(response: Response, sent = WINDOW): Promise<MetaAdsBudgetHistory> {
  const rebuilt = await sanitizeMetaAdsBudgetHistoryResponse(response, sent);
  const text = await rebuilt.text();
  const sse = rebuilt.headers.get('content-type') === 'text/event-stream';
  const answer = JSON.parse(sse ? /^data: (.*)$/m.exec(text)![1]! : text) as {
    id: number; result: { structuredContent?: unknown; content: Array<{ text: string }>; isError: boolean };
  };
  assert.equal(answer.result.isError, false);
  // One copy for the model to read, coverage first.
  assert.equal(answer.result.structuredContent, undefined);
  assert.equal(answer.result.content.length, 1);
  const result = JSON.parse(answer.result.content[0]!.text) as MetaAdsBudgetHistory;
  assert.deepEqual(Object.keys(result), ['coverage', 'budget_events']);
  return result;
}

// --- the result --------------------------------------------------------------

test('a page of activity comes back as its budget changes, oldest first, with billing and other entries counted', async () => {
  for (const wire of ['json', 'sse'] as const) {
    const answer = await (await sanitizeMetaAdsBudgetHistoryResponse(metaAnswer(PAGE, { wire, id: 31 }), WINDOW))
      .text();
    assert.doesNotMatch(answer, /drop-me|990000000000|Account billed|bid strategy|synthetic-conversation|LOWEST_COST/,
      wire);
    const result = await history(metaAnswer(PAGE, { wire }));
    assert.deepEqual(result.budget_events.map(({ object_name, change }) => [object_name, change?.old, change?.new]), [
      ['Synthetic Ad Set A', 2000, 3000],
      ['Synthetic Ad Set A', 3000, 2000],
      ['Synthetic Campaign B', 5000, 4500],
      ['Synthetic Campaign B', 4500, 4000],
      ['Synthetic Campaign C', undefined, undefined],
    ], wire);
    const [first] = result.budget_events;
    assert.match(first!.event_key, /^[a-f0-9]{64}$/);
    assert.deepEqual({ ...first, event_key: 'key' }, {
      event_key: 'key',
      event_label: 'Ad set budget updated',
      level: 'ad_set',
      object_id: '120000000000001',
      object_name: 'Synthetic Ad Set A',
      time_in_account_timezone: '01/12/2026 at 09:05',
      actor: { id: '100000000000001', name: 'Synthetic Person' },
      application: { name: 'Synthetic App' },
      change: { old: 2000, new: 3000, currency: 'USD', period: 'Per day', amount_units: 'smallest_currency_unit' },
    });
    assert.equal(result.budget_events[2]!.level, 'campaign');
    assert.equal(result.budget_events[4]!.change, null);
    assert.deepEqual(result.coverage, {
      complete: true,
      reasons: ['unreadable_change'],
      entries_read: 10,
      entries_left_out: { billing: 3, other: 1 },
      duplicates_removed: 1,
      oldest_time_in_account_timezone: '01/12/2026 at 09:05',
      newest_time_in_account_timezone: '01/12/2026 at 15:30',
      window: WINDOW,
    }, wire);
  }
});

test('a full page is never complete, and a call without start_time says Meta chose the window', async () => {
  const full = await history(metaAnswer(PAGE), { start_time: START, limit: PAGE.length });
  assert.equal(full.coverage.complete, false);
  assert.deepEqual(full.coverage.reasons, ['page_full', 'unreadable_change']);
  const defaulted = await history(metaAnswer([raise, reversal]), { limit: 100 });
  assert.equal(defaulted.coverage.complete, true);
  assert.deepEqual(defaulted.coverage.reasons, ['window_defaulted']);
  assert.deepEqual(defaulted.coverage.window, { limit: 100 });
  const empty = await history(metaAnswer([]), WINDOW);
  assert.deepEqual(empty.budget_events, []);
  assert.equal(empty.coverage.oldest_time_in_account_timezone, undefined);
  // Two reductions to the same amount at different times stay two changes.
  const again = { ...firstCut, datetime: '01/12/2026 at 18:00' };
  assert.equal((await history(metaAnswer([again, firstCut]))).budget_events.length, 2);
  // Amounts in two currencies don't read as one change.
  const extra = JSON.parse(firstCut.extra_data) as { new_value: { currency: string } };
  extra.new_value.currency = 'EUR';
  const mixed = await history(metaAnswer([{ ...firstCut, extra_data: JSON.stringify(extra) }]));
  assert.equal(mixed.budget_events[0]!.change, null);
  assert.deepEqual(mixed.coverage.reasons, ['unreadable_change']);
});

test("a budget change under another locale's label is kept by its data, with no level", async () => {
  const label = 'Budget du groupe de publicités mis à jour';
  const result = await history(metaAnswer([budgetChange(label, '120000000000004', 'Synthetic Ad Set D',
    '01/12/2026 à 10:00', 1000, 1500)]));
  assert.equal(result.budget_events.length, 1);
  assert.equal(result.budget_events[0]!.event_label, label);
  assert.equal(result.budget_events[0]!.level, null);
  assert.deepEqual(result.budget_events[0]!.change, {
    old: 1000, new: 1500, currency: 'USD', period: 'Per day', amount_units: 'smallest_currency_unit',
  });
});

test('the same entry has the same event key in every answer', async () => {
  const alone = await history(metaAnswer([firstCut]));
  const amid = await history(metaAnswer(PAGE));
  const key = alone.budget_events[0]!.event_key;
  assert.equal(amid.budget_events.filter(({ event_key }) => event_key === key).length, 1);
  assert.notEqual(amid.budget_events[3]!.event_key, key);
});

test("an answer the parser doesn't recognize fails with a reason code and never forwards Meta's content", async () => {
  const secret = 'Synthetic Campaign Secret';
  const leaked = budgetChange('Campaign budget updated', '120000000000009', secret, '01/12/2026 at 10:00', 1, 2);
  const cases: Array<[string, () => Response, RegExp]> = [
    ['disagreeing payloads', () => metaAnswer([leaked], { text: { result: JSON.stringify([raise]) } }), /conflicting-payloads/],
    ['a result that is not an array', () => metaAnswer(JSON.stringify({ entries: [leaked] })), /activity-entries/],
    ['a result that is not JSON', () => metaAnswer(`not json ${secret}`), /invalid-json/],
    ['two text blocks', () => Response.json({ jsonrpc: '2.0', id: 7, result: { content: [
      { type: 'text', text: JSON.stringify({ result: JSON.stringify([leaked]) }) },
      { type: 'text', text: secret },
    ] } }), /\(content;/],
    ['two SSE events', () => new Response(
      `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"data":"${secret}"}}\n\n` +
      `event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{}}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }), /sse-event-count/],
    ['an oversize answer', () => metaAnswer(Array.from({ length: 50 }, (_, index) =>
      ({ ...leaked, object_name: `${secret} ${index} ${'x'.repeat(11_000)}` }))), /response-size/],
    ['more entries than the limit', () => metaAnswer(Array.from({ length: 51 }, () => leaked)), /entry-count/],
    ['an entry that is not an object', () => metaAnswer([secret]), /activity-entry/],
    ['a field that is not text', () => metaAnswer([{ ...leaked, object_id: 120000000000009 }]), /activity-field/],
    ['an HTTP error', () => new Response(secret, { status: 500, headers: { 'content-type': 'text/plain' } }), /upstream-status/],
    ['another content type', () => new Response(secret, { headers: { 'content-type': 'text/html' } }), /content-type/],
  ];
  for (const [label, response, reason] of cases) {
    await assert.rejects(sanitizeMetaAdsBudgetHistoryResponse(response(), WINDOW), (error: Error) => {
      assert.match(error.message, /^Meta Ads budget history returned an unsupported response/, label);
      assert.match(error.message, reason, label);
      assert.doesNotMatch(error.message, /Synthetic/, label);
      return true;
    }, label);
  }
});

test('each refused answer logs its reason code and HTTP status once, and nothing of what Meta sent', async (t) => {
  const secret = 'Synthetic Campaign Secret';
  const info = t.mock.method(console, 'info', () => undefined);
  const answers: Array<[Response, string, number]> = [
    [new Response(secret, { status: 502, headers: { 'content-type': 'text/plain' } }), 'upstream-status', 502],
    [metaAnswer(JSON.stringify({ entries: secret })), 'activity-entries', 200],
    [Response.json({ jsonrpc: '2.0', id: 9, result: { isError: true, content: [{ type: 'text', text: secret }] } }),
      'tool-error', 200],
  ];
  for (const [response, reason, status] of answers) {
    info.mock.resetCalls();
    await sanitizeMetaAdsBudgetHistoryResponse(response, WINDOW).catch(() => undefined);
    assert.deepEqual(info.mock.calls.map(({ arguments: [entry] }) => entry),
      [{ event: 'chickpea.meta_ads.budget_history_refused', reason, status }], reason);
  }
});

test('a 401 goes back as its status alone, for the MCP transport to renew the token and retry', async () => {
  const rejected = await sanitizeMetaAdsBudgetHistoryResponse(new Response('Synthetic Meta session detail', {
    status: 401, headers: { 'content-type': 'text/plain', 'www-authenticate': 'Bearer error="Synthetic"' },
  }), WINDOW);
  assert.equal(rejected.status, 401);
  assert.deepEqual([...rejected.headers], []);
  assert.equal(await rejected.text(), '');
});

test("a provider error becomes an error result that names its kind, without Meta's text", async () => {
  const secret = 'Synthetic provider detail for 1234567890';
  const answers: Array<[Response, string]> = [
    [Response.json({ jsonrpc: '2.0', id: 9, result: { isError: true, content: [{ type: 'text', text: secret }] } }),
      'tool-error'],
    [Response.json({ jsonrpc: '2.0', id: 9, error: { code: -32_000, message: secret } }), 'provider-error'],
  ];
  for (const [response, reason] of answers) {
    const answer = await (await sanitizeMetaAdsBudgetHistoryResponse(response, WINDOW)).json() as {
      id: number; result: { isError: boolean; content: Array<{ type: string; text: string }>; structuredContent?: unknown };
    };
    assert.equal(answer.id, 9);
    assert.equal(answer.result.isError, true);
    assert.equal(answer.result.structuredContent, undefined);
    assert.match(answer.result.content[0]!.text, new RegExp(`Budget history \\(${reason}\\)`));
    assert.doesNotMatch(JSON.stringify(answer), /Synthetic|1234567890/);
  }
});

// --- offer and grant -----------------------------------------------------------

const source = () => metaDiscoveredTool(SOURCE);
const grantView = (discoveredTools: McpConnectionToolInfo[], approvedAccountIds = [ACCOUNT]) =>
  compileMetaAdsToolAccess({ discoveredTools, requestedTools: [VIEW], approvedAccountIds });

test('the view is offered exactly when Meta lists the activity log with an admitted schema, and never under a name Meta lists', (t: TestContext) => {
  const offered = metaAdsOfferedTools([source()]);
  assert.deepEqual(offered.map(({ name }) => name), [SOURCE, VIEW]);
  const view = offered[1]!;
  assert.equal(view.title, 'Budget history');
  assert.equal(view.readOnlyHint, true);
  assert.deepEqual(view.inputSchema?.propertyNames, ['ad_account_id', 'end_time', 'limit', 'start_time']);
  assert.deepEqual(view.inputSchema?.accountFields, [{ name: 'ad_account_id', type: 'string', required: true }]);
  assert.equal(metaAdsToolSchemaSupported(view), true);
  // The fingerprint follows the source's schema.
  const changed = metaDiscoveredTool(SOURCE, [...META_LIVE_NAMES[SOURCE]!, 'reporting_scope']);
  assert.notEqual(metaAdsOfferedTools([changed])[1]!.inputSchema?.fingerprint, view.inputSchema?.fingerprint);
  assert.equal(metaAdsOfferedTools([source()])[1]!.inputSchema?.fingerprint, view.inputSchema?.fingerprint);

  // No source, or one the contract doesn't admit: no view.
  assert.deepEqual(metaAdsOfferedTools([metaDiscoveredTool('ads_get_ad_entities')]).map(({ name }) => name),
    ['ads_get_ad_entities']);
  const requiresCorrelation = metaDiscoveredTool(SOURCE, META_LIVE_NAMES[SOURCE], {
    required: ['ad_account_id', 'advertiser_request'],
  });
  assert.deepEqual(metaAdsOfferedTools([requiresCorrelation]).map(({ name }) => name), [SOURCE]);
  // Meta listing the view's own name withholds both.
  const impostor = { ...source(), name: VIEW };
  assert.deepEqual(metaAdsOfferedTools([source(), impostor]).map(({ name }) => name), [SOURCE]);
  assert.throws(() => grantView([source(), impostor]), /not uniquely present/);
  const info = t.mock.method(console, 'info', () => undefined);
  const listing = reviewedMetaAdsTools([
    { name: SOURCE, inputSchema: metaToolSchema(SOURCE) },
    { name: VIEW, description: 'Not Chickpea.', inputSchema: metaToolSchema(SOURCE) },
  ], { discoveredTools: [source()] });
  assert.deepEqual(listing.tools.map((tool) => (tool as { name: string }).name), [SOURCE]);
  assert.deepEqual(listing.withheld?.get(VIEW), []);
  assert.deepEqual(info.mock.calls.map(({ arguments: [entry] }) => entry),
    [{ event: 'chickpea.meta_ads.view_name_listed', tool: VIEW }]);
});

test('the view is granted like a reviewed read, only for approved accounts and only while it is offered', () => {
  assert.deepEqual(grantView([source()]), {
    allowedTools: [VIEW],
    toolPolicies: { [VIEW]: { effect: 'read', argumentConstraints: { ad_account_id: [ACCOUNT] } } },
  });
  assert.throws(() => grantView([source()], []), /Select at least one Meta ad account/);
  assert.throws(() => grantView([metaDiscoveredTool('ads_get_ad_entities')]), /not uniquely present/);
});

test("a view's call to its source carries only the view's arguments, the fixed category and a capped limit", () => {
  assert.deepEqual(metaAdsViewSourceArguments(VIEW, {
    ad_account_id: ACCOUNT, end_time: '2026-12-02T00:00:00Z', limit: 201, object_id: '120000000000001',
    event_category: 'billing',
  }), { ad_account_id: ACCOUNT, end_time: '2026-12-02T00:00:00Z', event_category: 'budget', limit: 200 });
  assert.throws(() => metaAdsViewSourceArguments(VIEW, [ACCOUNT]), /requires an object argument/);
});

test('a granted view survives rediscovery while its source is listed, and drops when it is not', () => {
  const granted = { presetId: 'meta-ads', discoveredTools: [source()], allowedTools: [VIEW, SOURCE] };
  // Meta adds an optional argument: both stay.
  const widened = metaDiscoveredTool(SOURCE, [...META_LIVE_NAMES[SOURCE]!, 'reporting_scope']);
  assert.deepEqual(allowedToolsAfterMcpDiscovery(granted, { tools: [widened] }), [SOURCE, VIEW]);
  assert.deepEqual(allowedToolsAfterMcpDiscovery(granted, { tools: [metaDiscoveredTool('ads_get_ad_entities')] }), []);
  // A view never joins a grant that didn't name it.
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ ...granted, allowedTools: [SOURCE] }, { tools: [source()] }), [SOURCE]);
});

test('an old row granting the view mounts nothing for it until its discovery lists the source', () => {
  const policy = grantView([source()]).toolPolicies;
  const stale = { discoveredTools: [metaDiscoveredTool('ads_get_ad_entities')], allowedTools: [VIEW], toolPolicies: policy };
  assert.deepEqual(metaAdsRuntimeAllowedTools(stale), []);
  assert.deepEqual(metaAdsRuntimeAllowedTools({ ...stale, discoveredTools: [source()] }), [VIEW]);
  const listing = reviewedMetaAdsTools([{ name: SOURCE, inputSchema: metaToolSchema(SOURCE) }], stale);
  assert.deepEqual(listing.tools.map((tool) => (tool as { name: string }).name), []);
});

test('the model sees the view with its own title, description and arguments, beside its listed source', () => {
  const live = metaToolSchema(SOURCE, META_LIVE_NAMES[SOURCE], {
    extra: { limit: { type: 'integer', description: 'Maximum number of entries (1 to 1000).' } },
  });
  const { tools } = reviewedMetaAdsTools([{ name: SOURCE, inputSchema: live, outputSchema: { type: 'object' } }],
    { discoveredTools: [source()] });
  const view = tools.find((tool) => (tool as { name: string }).name === VIEW) as {
    title: string; description: string; annotations: Record<string, unknown>; outputSchema?: unknown;
    inputSchema: { properties: Record<string, { description?: string }>; required: string[] };
  };
  assert.equal(view.title, 'Budget history');
  assert.match(view.description, /^Read campaign and ad set budget changes for one approved ad account, oldest first/);
  assert.match(view.description, /coverage\.complete is false/);
  assert.deepEqual(view.annotations, { title: 'Budget history', readOnlyHint: true });
  assert.equal(view.outputSchema, undefined);
  assert.deepEqual(Object.keys(view.inputSchema.properties).sort(), ['ad_account_id', 'end_time', 'limit', 'start_time']);
  assert.deepEqual(view.inputSchema.required, ['ad_account_id']);
  assert.equal(view.inputSchema.properties.limit!.description,
    'How many activity entries to read, newest first, billing included. Defaults to 100; at most 200.');
  // A source Meta now lists with an unreviewed required argument takes its view with it.
  const required = metaToolSchema(SOURCE, META_LIVE_NAMES[SOURCE], { required: ['ad_account_id', 'user_id'] });
  assert.deepEqual(reviewedMetaAdsTools([{ name: SOURCE, inputSchema: required }], { discoveredTools: [source()] }).tools, []);
});

// --- the call ------------------------------------------------------------------

function metaConnection(overrides: Partial<McpConnectionConfig> = {}): McpConnectionConfig {
  const compiled = grantView([source()]);
  return {
    id: 'meta', credentialRef: 'connection_33333333333333333333333333333333', displayName: 'Meta Ads',
    url: META_URL, transport: 'streamable-http', authMode: 'none', headerNames: [], enabled: true,
    lifecycleStatus: 'ready', statusText: '', presetId: 'meta-ads',
    discoveredTools: [source()], allowedTools: compiled.allowedTools, toolPolicies: compiled.toolPolicies,
    ...overrides,
  };
}

async function withStoredAgent(
  connection: McpConnectionConfig,
  run: (agentId: string, credentialRef: string) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-meta-budget-history-'));
  const agentId = 'agent_meta_budget_history';
  try {
    await withEnv({ SLACK_STATE_DB_PATH: join(directory, 'state.db') }, async () => {
      await getConfigStore().createAgent({
        id: agentId, name: 'Synthetic budget brief', instructions: 'Report budget changes.', enabled: true,
        model: 'local-stub/meta-budget-history', skills: [], mcpServers: [connection], apiConnections: [], repositories: [],
      });
      const stored = (await getConfigStore().getAgent(agentId)).mcpServers[0]!;
      await run(agentId, stored.credentialRef!);
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
}

const call = (id: number, args: unknown, params: Record<string, unknown> = {}) => ({
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: VIEW, arguments: args, ...params } }),
});

const viewDeclaration = (credentialRef: string, authMode: 'none' | 'oauth' = 'none') => ({
  id: 'meta', url: META_URL, transport: 'streamable-http' as const, credentialRef, authMode, headerNames: [],
  optional: true, allowedTools: [VIEW], readOnlyTools: [VIEW],
  toolArgumentConstraints: { [VIEW]: { ad_account_id: [ACCOUNT] } },
});

/** Meta's MCP server as the MCP client meets it, with `answer` replying to each tool call. */
function metaServer(answer: (rpc: { id: number }, request: Request) => Response | Promise<Response>): typeof fetch {
  return (async (input, init) => {
    const request = new Request(input, init);
    if (request.method === 'GET') return new Response(null, { status: 405 });
    const rpc = await request.clone().json() as { id: number; method: string; params: { protocolVersion?: string } };
    if (rpc.method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: rpc.params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: 'synthetic-meta', version: '1' } } });
    }
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (rpc.method === 'tools/list') {
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: [
        { name: SOURCE, inputSchema: metaToolSchema(SOURCE) },
      ] } });
    }
    return answer(rpc, request);
  }) as typeof fetch;
}

/** Call the view through the MCP client Flue mounts: returns the text the model reads. */
async function viewThroughClient(definition: McpConnectionDefinition, args: Record<string, unknown>): Promise<string> {
  const connection = await createMcpConnection(definition);
  try {
    const tool = connection.tools.find(({ name }) => name.endsWith(VIEW));
    assert.ok(tool);
    const adapter = Object.getOwnPropertySymbols(tool)
      .find((candidate) => candidate.description === 'flue.preparedToolAdapter');
    assert.ok(adapter);
    return await (Reflect.get(tool, adapter) as { execute: (input: unknown) => Promise<string> }).execute(args);
  } finally {
    await connection.close();
  }
}

test("a call to the view reaches Meta as the activity log's budget category, with checked arguments and a capped limit", async () => {
  await withStoredAgent(metaConnection(), async (agentId, credentialRef) => {
    const sent: unknown[] = [];
    const [definition] = resolveRuntimePlanMcpConnections(agentId, [{
      id: 'meta', url: META_URL, transport: 'streamable-http', credentialRef, authMode: 'none', headerNames: [],
      optional: true, allowedTools: [VIEW], readOnlyTools: [VIEW],
      toolArgumentConstraints: { [VIEW]: { ad_account_id: [ACCOUNT] } },
    }], undefined, undefined, { readsOnly: true, createGuardedFetch: () => async (input, init) => {
      const rpc = await new Request(input, init).json() as { id: number; method: string };
      if (rpc.method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: [
          { name: SOURCE, inputSchema: metaToolSchema(SOURCE) },
          { name: 'ads_get_ad_entities', inputSchema: metaToolSchema('ads_get_ad_entities') },
        ] } });
      }
      sent.push(rpc);
      return metaAnswer(PAGE, { id: rpc.id });
    } });
    const listing = await (await definition!.fetch!(META_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} }),
    })).json() as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } };
    assert.deepEqual(listing.result.tools.map(({ name }) => name), [VIEW]);
    assert.deepEqual(Object.keys(listing.result.tools[0]!.inputSchema.properties).sort(),
      ['ad_account_id', 'end_time', 'limit', 'start_time']);

    const answer = await (await definition!.fetch!(META_URL, call(41, {
      ad_account_id: ACCOUNT, start_time: WINDOW.start_time, end_time: WINDOW.end_time, limit: 500,
    }))).json() as { id: number; result: { content: Array<{ text: string }> } };
    assert.deepEqual(sent, [{ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: SOURCE, arguments: {
      ad_account_id: ACCOUNT, start_time: WINDOW.start_time, end_time: WINDOW.end_time, event_category: 'budget', limit: 200,
    } } }]);
    assert.equal(answer.id, 41);
    const result = JSON.parse(answer.result.content[0]!.text) as MetaAdsBudgetHistory;
    assert.equal(result.budget_events.length, 5);
    assert.deepEqual(result.coverage.window, { start_time: WINDOW.start_time, end_time: WINDOW.end_time, limit: 200 });

    await definition!.fetch!(META_URL, call(42, { ad_account_id: ACCOUNT }));
    assert.deepEqual(sent[1], { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: SOURCE, arguments: {
      ad_account_id: ACCOUNT, event_category: 'budget', limit: 100,
    } } });
  });
});

test('a call that sends null for the times or the limit is sent without them, and says Meta chose the window', async () => {
  assert.deepEqual(metaAdsViewSourceArguments(VIEW, {
    ad_account_id: ACCOUNT, start_time: null, end_time: null, limit: null,
  }), { ad_account_id: ACCOUNT, event_category: 'budget', limit: 100 });
  await withStoredAgent(metaConnection(), async (agentId, credentialRef) => {
    const sent: unknown[] = [];
    const [definition] = resolveRuntimePlanMcpConnections(agentId, [viewDeclaration(credentialRef)], undefined,
      undefined, { createGuardedFetch: () => async (input, init) => {
        const rpc = await new Request(input, init).json() as { id: number; params: unknown };
        sent.push(rpc.params);
        return metaAnswer([raise], { id: rpc.id });
      } });
    const answer = await (await definition!.fetch!(META_URL, call(43, {
      ad_account_id: ACCOUNT, start_time: null, end_time: null,
    }))).json() as { result: { content: Array<{ text: string }> } };
    assert.deepEqual(sent, [{ name: SOURCE, arguments: { ad_account_id: ACCOUNT, event_category: 'budget', limit: 100 } }]);
    const { coverage } = JSON.parse(answer.result.content[0]!.text) as MetaAdsBudgetHistory;
    assert.deepEqual(coverage.reasons, ['window_defaulted']);
    assert.deepEqual(coverage.window, { limit: 100 });
  });
});

test('a page too large for one result keeps its oldest changes, says it trimmed the rest, and is never complete', async () => {
  // 199 changes under a limit of 200 with long names: not a full page, but more than the model reads of one result.
  const changes = Array.from({ length: 199 }, (_, index) => budgetChange('Campaign budget updated',
    `1200000000${String(index).padStart(5, '0')}`, `Synthetic Campaign ${index} ${'x'.repeat(400)}`,
    '01/12/2026 at 10:00', 1000 + index, 2000 + index)).reverse();
  await withStoredAgent(metaConnection(), async (agentId, credentialRef) => {
    const [definition] = resolveRuntimePlanMcpConnections(agentId, [viewDeclaration(credentialRef)], undefined,
      undefined, { createGuardedFetch: () => metaServer((rpc) => metaAnswer(changes, { id: rpc.id })) });
    const text = await viewThroughClient(definition!, { ad_account_id: ACCOUNT, start_time: START, limit: 200 });
    assert.equal(boundMcpToolResultText(text), undefined, 'the model reads the whole result, uncut');
    const result = JSON.parse(text) as MetaAdsBudgetHistory;
    const kept = result.budget_events.length;
    assert.ok(kept > 0 && kept < 199);
    assert.equal(result.coverage.complete, false);
    assert.deepEqual(result.coverage.reasons, ['events_trimmed']);
    assert.equal(result.coverage.events_trimmed, 199 - kept);
    assert.equal(result.coverage.entries_read, 199);
    // Oldest first: the kept changes are the oldest ones, in order.
    assert.deepEqual(result.budget_events.map(({ change }) => change?.old),
      Array.from({ length: kept }, (_, index) => 1000 + index));
  });
});

test('a page that fits is returned whole and keeps its completeness', async () => {
  const result = await history(metaAnswer([raise]));
  assert.equal(result.coverage.complete, true);
  assert.equal(result.coverage.events_trimmed, undefined);
});

test('when Meta rejects the token, the transport renews it and the retry returns the budget history', async () => {
  await withStoredAgent(metaConnection({ authMode: 'oauth' }), async (agentId, credentialRef) => {
    const stored = (await getConfigStore().getAgent(agentId)).mcpServers[0]!;
    const { generation } = await saveConfiguredMcpOAuthClient(META_URL, { clientId: ACCOUNT }, getSettingsStore());
    const saveToken = (accessToken: string) => getSettingsStore().setSetting(
      mcpOAuthSettingKeys(boundMcpCredentialRef(agentId, stored))[2], JSON.stringify({
        serverUrl: META_URL, authorizationServerUrl: 'https://auth.example.com',
        metadata: { issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token', response_types_supported: ['code'] },
        resource: META_URL, clientInformation: { client_id: ACCOUNT },
        tokens: { access_token: accessToken, token_type: 'Bearer', expires_in: 3_600 },
        obtainedAt: Date.now(), configurationGeneration: generation,
      }));
    await saveToken('rejected-token');
    const presented: Array<string | null> = [];
    const [definition] = resolveRuntimePlanMcpConnections(agentId, [viewDeclaration(credentialRef, 'oauth')], undefined,
      undefined, { createGuardedFetch: () => metaServer(async (rpc, request) => {
        presented.push(request.headers.get('authorization'));
        if (presented.length > 1) return metaAnswer([raise], { id: rpc.id });
        // The renewal the retry asks for finds this token.
        await saveToken('renewed-token');
        return Response.json({ error: { message: 'Synthetic Meta session detail' } }, { status: 401 });
      }) });
    const result = JSON.parse(await viewThroughClient(definition!, { ad_account_id: ACCOUNT, start_time: START })) as
      MetaAdsBudgetHistory;
    assert.deepEqual(presented, ['Bearer rejected-token', 'Bearer renewed-token']);
    assert.deepEqual(result.budget_events.map(({ change }) => [change?.old, change?.new]), [[2000, 3000]]);
  });
});

test('a call to the view that names anything unchecked, or another account, is refused before it reaches Meta', async () => {
  await withStoredAgent(metaConnection(), async (agentId, credentialRef) => {
    let outbound = 0;
    const [definition] = resolveRuntimePlanMcpConnections(agentId, [{
      id: 'meta', url: META_URL, transport: 'streamable-http', credentialRef, authMode: 'none', headerNames: [],
      optional: true, allowedTools: [VIEW], readOnlyTools: [VIEW],
      toolArgumentConstraints: { [VIEW]: { ad_account_id: [ACCOUNT] } },
    }], undefined, undefined, { createGuardedFetch: () => async () => {
      outbound += 1;
      return metaAnswer([]);
    } });
    const refused: Array<[unknown, Record<string, unknown>, RegExp]> = [
      [{ ad_account_id: ACCOUNT, event_category: 'billing' }, {}, /does not permit the argument event_category/],
      [{ ad_account_id: ACCOUNT, object_id: '120000000000001' }, {}, /does not permit the argument object_id/],
      [{ ad_account_id: ACCOUNT, user_id: '100000000000001' }, {}, /does not permit the argument user_id/],
      [{ ad_account_id: ACCOUNT, advertiser_request: 'All activity.' }, {}, /does not permit the argument advertiser_request/],
      [{ ad_account_id: '999999999' }, {}, /approved value/],
      [{ ad_account_id: ACCOUNT, limit: 'all' }, {}, /limit to be a whole number/],
      [{ ad_account_id: ACCOUNT, limit: 0 }, {}, /limit to be a whole number/],
      [{ ad_account_id: ACCOUNT, start_time: 20261201 }, {}, /start_time to be a date or time/],
      [{ ad_account_id: ACCOUNT }, { _meta: { progressToken: 1 } }, /accepts only a tool name and arguments/],
    ];
    for (const [args, params, reason] of refused) {
      await assert.rejects(definition!.fetch!(META_URL, call(5, args, params)), reason, JSON.stringify(args));
    }
    assert.equal(outbound, 0);
  });
});

test("the legacy Agent-row path never offers the view, and keeps Meta's full reader", async () => {
  let outbound = 0;
  const both = grantView([source()]).toolPolicies;
  const readerPolicy = compileMetaAdsToolAccess({ discoveredTools: [source()], requestedTools: [SOURCE],
    approvedAccountIds: [ACCOUNT] }).toolPolicies;
  const connection = metaConnection({ allowedTools: [SOURCE, VIEW], toolPolicies: { ...both, ...readerPolicy } });
  const options = {
    agentId: 'agent_legacy', env: {} as Record<string, unknown>, resolveCurrentConnection: async () => connection,
    createGuardedFetch: () => async () => {
      outbound += 1;
      return metaAnswer([]);
    },
  };
  const [definition] = resolveProfileMcpConnections([connection], options);
  assert.deepEqual(definition?.tools, [SOURCE]);
  await assert.rejects(definition!.fetch!(META_URL, call(3, { ad_account_id: ACCOUNT })), /not selected for this Agent/);
  assert.equal(outbound, 0);
  assert.deepEqual(resolveProfileMcpConnections([metaConnection()], options), []);
});
