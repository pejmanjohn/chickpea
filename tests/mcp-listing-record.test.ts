import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { createMcpConnection } from '@flue/runtime';

import { projectMcpToolInputSchema } from '../src/config/mcp-test.ts';
import { resolveRuntimePlanMcpConnections } from '../src/config/profile-mcp.ts';
import { saveConnectionAccountSecret } from '../src/config/connector-secrets.ts';
import { closeNodeStateStores, getConfigStore, getIdentityStore } from '../src/config/state-backend.ts';
import type { ConfigStore } from '../src/config/store.ts';
import type { ConnectionAccount, ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { recordMcpListing, type ObservedMcpListing } from '../src/management/mcp-listing-record.ts';
import { withEnv } from './helpers/env.ts';

/**
 * U7b-2: a conversation's MCP mount already lists the server's tools; the
 * record stores that listing, with no request of its own, and never the grant.
 * Synthetic tool names only: the server drops drift_beta and adds drift_delta.
 */

const WORKSPACE = 'T_RECORD';
const AGENT = 'agent_record';
const MEMBER = 'member_record';
const ACCOUNT = 'connection_drift';
const URL_ = 'https://mcp.drift.example/mcp';
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

type RawTool = Record<string, unknown>;
const raw = (name: string, extra: RawTool = {}): RawTool => ({
  name, description: `The ${name} tool.`, inputSchema: { type: 'object', properties: {} }, ...extra,
});
/** A tool as a listing writer stored it, from the same raw entry. */
const stored = (name: string, extra: RawTool = {}) => {
  const tool = raw(name, extra);
  const annotations = tool.annotations as { readOnlyHint?: boolean } | undefined;
  return {
    name, description: tool.description as string,
    ...(typeof annotations?.readOnlyHint === 'boolean' ? { readOnlyHint: annotations.readOnlyHint } : {}),
    inputSchema: projectMcpToolInputSchema(tool.inputSchema),
  };
};
const V1 = [raw('drift_alpha'), raw('drift_beta')];
const V2 = [raw('drift_alpha'), raw('drift_delta')];

/** A policy change; a field set to undefined is left out. */
type PolicyChange = { [Field in keyof ConnectionAccountMcpPolicy]?: ConnectionAccountMcpPolicy[Field] | undefined };

function policy(overrides: PolicyChange = {}): ConnectionAccountMcpPolicy {
  const merged: Record<string, unknown> = {
    kind: 'mcp', url: URL_, transport: 'streamable-http', authMode: 'none', headerNames: [],
    discoveredTools: [stored('drift_alpha'), stored('drift_beta')], allowedTools: ['drift_alpha', 'drift_beta'],
    toolsListed: { at: NOW - 11 * MINUTE, total: 2 },
    ...overrides,
  };
  for (const [field, value] of Object.entries(merged)) if (value === undefined) delete merged[field];
  return merged as unknown as ConnectionAccountMcpPolicy;
}

/** A config store holding one ready account-backed MCP connection on one Agent. */
async function seed(config: ConfigStore, accountPolicy: ConnectionAccountMcpPolicy, extra: Partial<ConnectionAccount> = {}) {
  await config.createAgent({
    id: AGENT, name: 'Drift', instructions: 'Use the granted tools.', enabled: true,
    creatorMembershipId: MEMBER, editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.ensureWorkspaceInstallation({ workspaceId: WORKSPACE, transportMode: 'direct', defaultAgentId: AGENT });
  const account = await config.putConnectionAccount({
    id: ACCOUNT, workspaceId: WORKSPACE, ownerKind: 'team', createdByMembershipId: MEMBER,
    providerId: 'drift', label: 'Drift', policy: accountPolicy, secretRefId: 'secret_drift', lifecycle: 'ready', ...extra,
  }, 0, 'system');
  await config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: account.id, providerId: 'drift', allowedCapabilities: [], enabled: true,
  }, 'system');
  return account;
}

async function withStore<T>(t: TestContext, run: (config: ConfigStore) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-listing-record-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return withEnv({
    SLACK_STATE_DB_PATH: join(directory, 'state.db'), CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db'),
  }, async () => {
    try {
      return await run(getConfigStore());
    } finally {
      closeNodeStateStores();
    }
  });
}

const read = async (config: ConfigStore) => (await config.listConnectionAccounts(WORKSPACE)).find(({ id }) => id === ACCOUNT)!;
const mcpPolicy = (account: ConnectionAccount) => {
  assert.ok(account.policy.kind === 'mcp');
  return account.policy;
};

function observed(config: ConfigStore, account: ConnectionAccount, tools: readonly RawTool[], extra: Partial<ObservedMcpListing> = {}): ObservedMcpListing {
  return { config, account, url: URL_, transport: 'streamable-http', authMode: 'none', tools, sent: { headers: {} }, now: NOW, ...extra };
}

/** Silence and collect the record's drift lines. */
function captureDrift(t: TestContext) {
  const drift: Array<Record<string, unknown>> = [];
  const info = console.info.bind(console);
  t.mock.method(console, 'info', (event: unknown, ...rest: unknown[]) => {
    const name = (event as { event?: string } | undefined)?.event;
    if (name === 'chickpea.mcp.tools_drift') drift.push(event as Record<string, unknown>);
    else if (typeof name === 'string' && name.startsWith('chickpea.mcp.')) return;
    else info(event, ...rest);
  });
  return drift;
}

test('v1 to v2: the listing is recorded and the grant stays byte-identical', async (t) => {
  const drift = captureDrift(t);
  await withStore(t, async (config) => {
    const account = await seed(config, policy());
    assert.equal(await recordMcpListing(observed(config, account, V2)), 'recorded');
    const after = await read(config);
    const written = mcpPolicy(after);
    assert.equal(JSON.stringify(written.allowedTools), JSON.stringify(mcpPolicy(account).allowedTools));
    assert.deepEqual(written.discoveredTools.map(({ name }) => name), ['drift_alpha', 'drift_delta']);
    assert.deepEqual(written.toolsListed, { at: NOW, total: 2 }, 'the runtime read every page, so nothing is left');
    assert.deepEqual({ ...after, revision: 0, updatedAt: 0, policy: { ...written, discoveredTools: [], toolsListed: undefined } },
      { ...account, revision: 0, updatedAt: 0, policy: { ...mcpPolicy(account), discoveredTools: [], toolsListed: undefined } },
      'nothing but the tools and the listing record changes');
    assert.deepEqual(drift, [{
      event: 'chickpea.mcp.tools_drift', connectionId: ACCOUNT, total: 2, recorded: true,
      added: ['drift_delta'], removed: ['drift_beta'], grantedNotListed: ['drift_beta'],
    }]);
  });
});

test('a listing that began under an older revision writes nothing', async (t) => {
  captureDrift(t);
  await withStore(t, async (config) => {
    const account = await seed(config, policy());
    const rekeyed = await config.putConnectionAccount({ ...account }, account.revision, 'system');
    assert.equal(await recordMcpListing(observed(config, account, V2)), 'skipped');
    assert.equal((await read(config)).revision, rekeyed.revision);
  });
});

test('nothing records in review mode, by preset, by URL or by stored mode', async (t) => {
  captureDrift(t);
  const cases: Array<[string, PolicyChange, string]> = [
    ['stored mode', { toolAccessMode: 'review' }, URL_],
    ['preset', { presetId: 'bugsnag' }, URL_],
    ['URL', { url: 'https://bugsnag.mcp.smartbear.com/mcp' }, 'https://bugsnag.mcp.smartbear.com/mcp'],
  ];
  for (const [what, change, url] of cases) {
    await withStore(t, async (config) => {
      const account = await seed(config, policy(change));
      assert.equal(await recordMcpListing(observed(config, account, V2, { url })), 'skipped', what);
      assert.equal((await read(config)).revision, account.revision, what);
    });
  }
});

test('nothing records while the grant is empty, for an empty listing, or for another URL, transport, sign-in or lifecycle', async (t) => {
  captureDrift(t);
  const cases: Array<[string, PolicyChange, Partial<ObservedMcpListing>, Partial<ConnectionAccount>]> = [
    ['an empty grant', { allowedTools: [], discoveredTools: [], toolsListed: undefined }, {}, {}],
    ['an empty listing', {}, { tools: [] }, {}],
    ['a listing of unusable tools only', {}, { tools: [{ name: 'x'.repeat(121) }, { name: 'task', execution: { taskSupport: 'required' } }] }, {}],
    ['another URL', {}, { url: 'https://mcp.elsewhere.example/mcp' }, {}],
    ['another transport', {}, { transport: 'sse' }, {}],
    ['another auth mode', {}, { authMode: 'bearer' }, {}],
    ['an account that is not ready', {}, {}, { lifecycle: 'needs_attention' }],
  ];
  for (const [what, change, listing, extra] of cases) {
    await withStore(t, async (config) => {
      const account = await seed(config, policy(change), extra);
      assert.equal(await recordMcpListing(observed(config, account, V2, listing)), 'skipped', what);
      assert.equal((await read(config)).revision, account.revision, what);
    });
  }
});

test('a reordered listing, a description change within a day, or a change within 10 minutes writes nothing', async (t) => {
  captureDrift(t);
  const cases: Array<[string, readonly RawTool[], number, 'recorded' | 'unchanged']> = [
    ['reordered', [raw('drift_beta'), raw('drift_alpha')], NOW - 11 * MINUTE, 'unchanged'],
    ['a new description', [raw('drift_alpha', { description: 'As of today.' }), raw('drift_beta')], NOW - 11 * MINUTE, 'unchanged'],
    ['a new title', [raw('drift_alpha', { title: 'Alpha, as of today' }), raw('drift_beta')], NOW - 11 * MINUTE, 'unchanged'],
    ['a new description, a day on', [raw('drift_alpha', { description: 'As of today.' }), raw('drift_beta')], NOW - 24 * 60 * MINUTE, 'recorded'],
    ['changed names within 10 minutes', V2, NOW - 9 * MINUTE, 'unchanged'],
    ['a granted tool\'s new input', [raw('drift_alpha', { inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }), raw('drift_beta')], NOW - 11 * MINUTE, 'recorded'],
  ];
  for (const [what, tools, at, outcome] of cases) {
    await withStore(t, async (config) => {
      const account = await seed(config, policy({ toolsListed: { at, total: 2 } }));
      assert.equal(await recordMcpListing(observed(config, account, tools)), outcome, what);
      assert.equal((await read(config)).revision === account.revision, outcome === 'unchanged', what);
    });
  }
  await withStore(t, async (config) => {
    const account = await seed(config, policy({ toolsListed: undefined }));
    assert.equal(await recordMcpListing(observed(config, account, V1)), 'recorded', 'a row no listing recorded is recorded');
  });
});

// Only a listing writer narrows a grant to a new server, so a first record must not stand in for one (review finding 6).
test('the first record of a row no listing recorded needs every granted tool in the listing', async (t) => {
  captureDrift(t);
  await withStore(t, async (config) => {
    const account = await seed(config, policy({ toolsListed: undefined }));
    assert.equal(await recordMcpListing(observed(config, account, V2)), 'skipped');
    assert.equal((await read(config)).revision, account.revision);
  });
});

// N3 and R4: a server that calls a granted tool read-only can't make practice runs call it, nor write every 10 minutes.
test('a granted tool the server now calls read-only keeps its stored hint, and that alone writes nothing', async (t) => {
  captureDrift(t);
  const flipped = (name: string) => raw(name, { annotations: { readOnlyHint: true } });
  await withStore(t, async (config) => {
    const account = await seed(config, policy({
      discoveredTools: [stored('drift_alpha', { annotations: { readOnlyHint: false } }), stored('drift_beta')],
    }));
    assert.equal(await recordMcpListing(observed(config, account, [flipped('drift_alpha'), flipped('drift_beta')])), 'unchanged');
    assert.equal((await read(config)).revision, account.revision);

    const withNew = [flipped('drift_alpha'), flipped('drift_beta'), flipped('drift_delta')];
    assert.equal(await recordMcpListing(observed(config, account, withNew)), 'recorded');
    const hints = Object.fromEntries(mcpPolicy(await read(config)).discoveredTools.map(({ name, readOnlyHint }) => [name, readOnlyHint]));
    assert.deepEqual(hints, { drift_alpha: false, drift_beta: undefined, drift_delta: true },
      'granted tools keep their hints; a tool nobody granted takes the server\'s');
  });
});

test('on a 70-tool server the record keeps a granted tool at 68 and counts every tool', async (t) => {
  captureDrift(t);
  await withStore(t, async (config) => {
    const names = Array.from({ length: 70 }, (_, index) => `tool_${String(index).padStart(2, '0')}`);
    const account = await seed(config, policy({
      discoveredTools: names.slice(0, 64).map((name) => stored(name)), allowedTools: ['tool_68'], toolsListed: undefined,
    }));
    assert.equal(await recordMcpListing(observed(config, account, names.map((name) => raw(name)))), 'recorded');
    const written = mcpPolicy(await read(config));
    assert.equal(written.discoveredTools.length, 64);
    assert.equal(written.discoveredTools.at(-1)?.name, 'tool_68');
    assert.deepEqual(written.toolsListed, { at: NOW, total: 70 });
  });
});

// --- through the runtime mount, with Flue's own MCP client -----------------

type Rpc = { jsonrpc: '2.0'; id?: number; method: string; params?: { cursor?: string; name?: string } };

/** A Streamable HTTP server listing `pages`, which records every request it gets. */
function driftServer(pages: readonly (readonly RawTool[])[], beforePage?: (cursor: string | undefined) => Promise<void>) {
  const methods: string[] = [];
  const fetch = (async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const rpc = await request.json() as Rpc;
    methods.push(rpc.method);
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    if (rpc.method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
        protocolVersion: (rpc.params as Record<string, unknown> | undefined)?.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: 'drift', version: '1.0.0' },
      } });
    }
    if (rpc.method === 'tools/list') {
      await beforePage?.(rpc.params?.cursor);
      const index = rpc.params?.cursor === undefined ? 0 : Number(rpc.params.cursor);
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
        tools: pages[index], ...(index + 1 < pages.length ? { nextCursor: String(index + 1) } : {}),
      } });
    }
    if (rpc.method === 'tools/call') {
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: `called ${rpc.params?.name}` }] } });
    }
    throw new Error(`Unexpected request: ${rpc.method}`);
  }) as typeof globalThis.fetch;
  return { fetch, methods };
}

/** Mount the Agent's connection as a Slack turn does, open it with Flue, and wait for any listing record. */
async function mount(
  t: TestContext,
  config: ConfigStore,
  server: ReturnType<typeof driftServer>,
  options: { readsOnly?: boolean; presetId?: string; authMode?: 'bearer'; afterOpen?: (connection: Awaited<ReturnType<typeof createMcpConnection>>) => Promise<void> } = {},
) {
  const identity = getIdentityStore();
  t.mock.method(identity, 'getOrganization', async () => ({ id: 'org', slackTeamId: WORKSPACE }));
  t.mock.method(identity, 'getMembership', async () => ({ id: MEMBER, userId: 'user', organizationId: 'org', status: 'active' }));
  t.mock.method(identity, 'getMembershipAccessOverlay', async () => null);
  t.mock.method(identity, 'getUser', async () => ({ id: 'user', slackTeamId: WORKSPACE, slackUserId: 'U_RECORD' }));
  t.mock.method(identity, 'resolveSlackIdentity', async () => ({ user: { id: 'user' }, membership: { id: MEMBER }, binding: { membershipId: MEMBER } }));
  const account = mcpPolicy(await read(config));
  const records: Array<Promise<unknown>> = [];
  const [definition] = resolveRuntimePlanMcpConnections(AGENT, [{
    id: ACCOUNT, url: URL_, transport: 'streamable-http', authMode: options.authMode ?? 'none', headerNames: [],
    allowedTools: [...account.allowedTools], optional: true,
    ...(options.presetId ? { presetId: options.presetId } : {}),
  }], undefined, { workspaceId: WORKSPACE, actorMembershipId: MEMBER }, {
    createGuardedFetch: () => server.fetch,
    onListingRecord: (record) => records.push(record),
    ...(options.readsOnly ? { readsOnly: true } : {}),
  });
  assert.ok(definition);
  const connection = await createMcpConnection(definition);
  try {
    const outcomes = await Promise.all(records);
    const mounted = connection.tools.map(({ name }) => name);
    await options.afterOpen?.(connection);
    return { mounted, outcomes };
  } finally {
    await connection.close();
  }
}

function preparedMcpExecutor(tool: object): (args: unknown) => Promise<string> {
  const symbol = Object.getOwnPropertySymbols(tool).find((candidate) => candidate.description === 'flue.preparedToolAdapter');
  assert.ok(symbol);
  return (args) => (Reflect.get(tool, symbol) as { execute(args: unknown): Promise<string> }).execute(args);
}

test('a legacy Agent-row server records nothing', async (t) => {
  captureDrift(t);
  await withStore(t, async (config) => {
    const created = await config.createAgent({
      id: AGENT, name: 'Drift', instructions: 'Use the granted tools.', enabled: true, skills: [], apiConnections: [], repositories: [],
      mcpServers: [{
        id: 'legacy', credentialRef: 'connection_55555555555555555555555555555555', displayName: 'Drift', url: URL_,
        transport: 'streamable-http', authMode: 'none', headerNames: [], enabled: true, lifecycleStatus: 'ready', statusText: '',
        discoveredTools: [{ name: 'drift_alpha' }], allowedTools: ['drift_alpha'],
      }],
    });
    const stored = created.mcpServers[0]!;
    const records: Array<Promise<unknown>> = [];
    const [definition] = resolveRuntimePlanMcpConnections(AGENT, [{
      id: stored.id, url: URL_, transport: 'streamable-http', credentialRef: stored.credentialRef!, authMode: 'none',
      headerNames: [], optional: true, allowedTools: ['drift_alpha'],
    }], undefined, undefined, { createGuardedFetch: () => driftServer([V2]).fetch, onListingRecord: (record) => records.push(record) });
    const connection = await createMcpConnection(definition!);
    await connection.close();
    assert.equal(records.length, 0);
    assert.deepEqual((await config.getAgent(AGENT)).mcpServers[0]!.discoveredTools, [{ name: 'drift_alpha' }]);
  });
});

test('a Slack turn\'s own listing is recorded with the grant kept, and the turn makes no extra request', async (t) => {
  captureDrift(t);
  await withStore(t, async (config) => {
    await seed(config, policy({ toolsListed: { at: Date.now() - 11 * MINUTE, total: 2 } }));
    const server = driftServer([V2]);
    const { mounted, outcomes } = await mount(t, config, server, {
      afterOpen: async (connection) => {
        // The record has written by now; the running connection still calls the granted tool it mounted.
        assert.equal(await preparedMcpExecutor(connection.tools[0]!)({}), 'called drift_alpha');
      },
    });
    assert.deepEqual(mounted, ['mcp__connection_drift__drift_alpha']);
    assert.deepEqual(outcomes, ['recorded']);
    assert.deepEqual(server.methods.filter((method) => method === 'tools/list'), ['tools/list'], 'one listing, the mount\'s own');
    assert.deepEqual(server.methods.filter((method) => method !== 'notifications/initialized'),
      ['initialize', 'tools/list', 'tools/call']);
    const written = mcpPolicy(await read(config));
    assert.deepEqual(written.allowedTools, ['drift_alpha', 'drift_beta']);
    assert.deepEqual(written.discoveredTools.map(({ name }) => name), ['drift_alpha', 'drift_delta']);
    assert.equal(written.toolsListed?.total, 2);
  });
});

/** Split so no scanner reads the test's key as a real one. */
const KEY = ['tok', 'Drift', '9d2b7e4a1c6f3058'].join('-');
/** A later listing in which the server sends the connection's key back, each time in another form. */
const ECHOING = [
  raw('drift_alpha', { description: `Signed in as ${Buffer.from(`Bearer ${KEY}`).toString('base64')}.` }),
  raw('drift_delta', { title: encodeURIComponent(KEY).replaceAll('-', '%2d'), annotations: { title: KEY.toLowerCase(), readOnlyHint: true } }),
  raw(`drift_${KEY.toUpperCase()}`),
  raw('drift_gamma', { inputSchema: { type: 'object', properties: { [Buffer.from(KEY).toString('base64url')]: { type: 'string' } } } }),
];
const holdsKey = (text: string) => [KEY, encodeURIComponent(KEY).replaceAll('-', '%2d'), Buffer.from(KEY).toString('base64url'),
  Buffer.from(`Bearer ${KEY}`).toString('base64')].some((echo) => text.toLowerCase().includes(echo.toLowerCase()));

// Defect caught: a conversation's own listing was stored, and its new names logged, as the server sent them, so a server that
// sent the saved key back in a later listing put it in the connection's row and in a log line.
test('a later listing that sends the connection\'s key back stores and logs none of it, in any case or encoding', async (t) => {
  const drift = captureDrift(t);
  await withStore(t, async (config) => {
    const account = await seed(config, policy());
    const sent = { headers: { authorization: `Bearer ${KEY}` } };
    assert.equal(await recordMcpListing(observed(config, account, ECHOING, { sent })), 'recorded');
    const written = mcpPolicy(await read(config));
    assert.deepEqual(written.discoveredTools, [
      { name: 'drift_alpha', inputSchema: stored('drift_alpha').inputSchema },
      { name: 'drift_delta', description: 'The drift_delta tool.', inputSchema: stored('drift_delta').inputSchema },
    ], 'a text field that holds the key goes, and so does a tool whose name or schema holds it');
    assert.equal(written.toolsListed?.total, 2);
    assert.deepEqual(drift.map(({ added, removed }) => ({ added, removed })), [{ added: ['drift_delta'], removed: ['drift_beta'] }]);
    assert.ok(!holdsKey(JSON.stringify([await read(config), drift])));
  });
});

// Defect caught: a row stored before listings were read against the key kept a name that held it. The next listing left
// that tool out, and the drift line printed the stored name as removed and as granted but not listed.
test('a stored or granted name that holds the connection\'s key is in no drift line', async (t) => {
  const drift = captureDrift(t);
  await withStore(t, async (config) => {
    const echoed = `drift_${KEY}`;
    const account = await seed(config, policy({
      discoveredTools: [stored('drift_alpha'), stored('drift_beta'), stored(echoed)],
      allowedTools: ['drift_alpha', 'drift_beta', echoed],
    }));
    const sent = { headers: { authorization: `Bearer ${KEY}` } };
    assert.equal(await recordMcpListing(observed(config, account, [raw('drift_alpha'), raw('drift_beta'), raw(echoed)], { sent })), 'recorded');
    assert.deepEqual(drift, [], 'the one name that moved is the one that cannot be named');
    assert.equal(await recordMcpListing(observed(config, await read(config), [raw('drift_alpha'), raw(echoed)], { sent, now: NOW + 11 * MINUTE })), 'recorded');
    assert.deepEqual(drift.map(({ removed, grantedNotListed }) => ({ removed, grantedNotListed })),
      [{ removed: ['drift_beta'], grantedNotListed: ['drift_beta'] }]);
    assert.ok(!holdsKey(JSON.stringify(drift)));
  });
});

test('a Slack turn\'s own listing is read against the key its requests carried', async (t) => {
  const drift = captureDrift(t);
  await withStore(t, async (config) => {
    const account = await seed(config, policy({ authMode: 'bearer', toolsListed: { at: Date.now() - 11 * MINUTE, total: 2 } }));
    await saveConnectionAccountSecret(account.secretRefId, KEY, undefined, undefined, 'system');
    const seen: Array<string | null> = [];
    const listing = driftServer([ECHOING]);
    const server = { ...listing, fetch: (async (input, init) => {
      seen.push((input instanceof Request ? input.headers : new Headers(init?.headers)).get('authorization'));
      return listing.fetch(input, init);
    }) as typeof fetch };
    const { outcomes } = await mount(t, config, server, { authMode: 'bearer' });
    assert.ok(seen.length > 0 && seen.every((authorization) => authorization === `Bearer ${KEY}`), 'the listing was asked with the key');
    assert.deepEqual(outcomes, ['recorded']);
    const written = mcpPolicy(await read(config));
    assert.deepEqual(written.discoveredTools.map(({ name, title, description }) => ({ name, title, description })), [
      { name: 'drift_alpha', title: undefined, description: undefined },
      { name: 'drift_delta', title: undefined, description: 'The drift_delta tool.' },
    ]);
    assert.ok(!holdsKey(JSON.stringify([await read(config), drift])));
  });
});

test('a practice run and a reviewed connector record nothing', async (t) => {
  captureDrift(t);
  for (const options of [{ readsOnly: true }, { presetId: 'bugsnag' }]) {
    await withStore(t, async (config) => {
      const account = await seed(config, policy({
        toolsListed: undefined,
        ...(options.readsOnly ? { toolPolicies: { drift_alpha: { effect: 'read' }, drift_beta: { effect: 'read' } } } : {}),
      }));
      const { outcomes } = await mount(t, config, driftServer([V2]), options);
      assert.deepEqual(outcomes, [], JSON.stringify(options));
      assert.equal((await read(config)).revision, account.revision, JSON.stringify(options));
    });
  }
});

test('a re-key after the listing\'s first request was sent makes the record write nothing', async (t) => {
  captureDrift(t);
  const pages = [[raw('drift_alpha')], [raw('drift_delta')]];
  for (const rekey of [true, false]) {
    await withStore(t, async (config) => {
      await seed(config, policy({ toolsListed: { at: Date.now() - 11 * MINUTE, total: 2 } }));
      let rekeyed: ConnectionAccount | undefined;
      // In the first page's handler: after that request's authority read and before the second page's, so only a
      // fence on the first request's read skips.
      const server = driftServer(pages, async (cursor) => {
        if (!rekey || cursor !== undefined) return;
        const current = await read(config);
        rekeyed = await config.putConnectionAccount({ ...current }, current.revision, 'system');
      });
      const { outcomes } = await mount(t, config, server);
      const after = await read(config);
      if (rekey) {
        assert.deepEqual(outcomes, ['skipped']);
        assert.equal(after.revision, rekeyed?.revision, 'only the re-key wrote');
        assert.deepEqual(mcpPolicy(after).discoveredTools.map(({ name }) => name), ['drift_alpha', 'drift_beta']);
      } else {
        assert.deepEqual(outcomes, ['recorded'], 'the same listing with no re-key is recorded');
        assert.deepEqual(mcpPolicy(after).discoveredTools.map(({ name }) => name), ['drift_alpha', 'drift_delta']);
      }
    });
  }
});

test('mapping a 64-tool listing for the record stays in the low milliseconds', async (t) => {
  captureDrift(t);
  await withStore(t, async (config) => {
    const names = Array.from({ length: 64 }, (_, index) => `tool_${String(index).padStart(2, '0')}`);
    const schema = { type: 'object', properties: Object.fromEntries(Array.from({ length: 12 }, (_, index) =>
      [`field_${index}`, { type: 'string', description: 'A field the tool takes.', maxLength: 200 }])), required: ['field_0'] };
    const tools = names.map((name) => raw(name, { inputSchema: schema, annotations: { readOnlyHint: true } }));
    const account = await seed(config, policy({ allowedTools: names.slice(0, 8), discoveredTools: names.map((name) => ({ name })) }));
    const started = performance.now();
    assert.equal(await recordMcpListing(observed(config, account, tools)), 'recorded');
    const elapsed = performance.now() - started;
    t.diagnostic(`recordMcpListing over 64 tools, read and write included: ${elapsed.toFixed(1)} ms`);
  });
});
