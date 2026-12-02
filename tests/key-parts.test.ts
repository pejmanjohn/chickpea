/**
 * U6b-4: two to four keys an API takes together, each in its own header or
 * query parameter (an app ID header plus a secret header, a key plus a
 * signature). Every part goes through the one connection fetch and the same
 * redaction as a query key, lives in its own `.key.N` slot, and is asked for
 * on Chickpea's form, never in chat. The seam tests stub the platform fetch;
 * the door tests drive Core's own doors against the gauntlet target in process.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as v from 'valibot';

import {
  connectionAccountKeySlotSettingKey,
  connectionAccountSecretSettingKey,
  connectionAccountSlotSettingKeys,
  resolveConnectionAccountSecret,
  saveConnectionAccountSecret,
} from '../src/config/connector-secrets.ts';
import {
  createConnectionScopedFetch,
  createConnectorScopedBash,
  DEFAULT_EGRESS_POLICY,
  type ResolvedApiConnection,
} from '../src/config/egress.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import type { ConnectionAccount, ConnectionAccountApiPolicy, KeySending } from '../src/config/types.ts';
import { buildConnectionAccess } from '../src/connections/access.ts';
import { checkConnection, checkReplacementKey } from '../src/connections/connection-check.ts';
import { apiKeyPlacement, keyPartsLayout, keySlotValues } from '../src/connections/key-parts.ts';
import { keyPartsOf, sendableByThisBuild } from '../src/connections/key-sending.ts';
import { resolveConnectionAccountMcpSecrets } from '../src/config/profile-mcp.ts';
import { ConnectionKeyShapeUnsupportedError } from '../src/connections/errors.ts';
import { createConnectionRequestTool } from '../src/connections/request-tool.ts';
import { secretForms } from '../src/connections/response.ts';
import { apiConnectionsAfterWrite, type ManagementApiConnection } from '../src/management/agent-connections.ts';
import { FIVE_ZERO_TOOLS } from '../src/management/mcp-v5/tools.ts';
import type { WorkspaceManagementToolResult } from '../src/management/tool-adapter.ts';
import type { ManagementApplyResult } from '../src/management/types.ts';
import { saveSlackFormKey } from '../src/management/slack-key-save.ts';
import { encodeKeyFormMetadata, parseKeyFormMetadata } from '../src/slack/ui/key-card.ts';
import { withEnv } from './helpers/env.ts';
import {
  AGENT_ID,
  CHICKPEA_ORIGIN,
  createDoorFixture,
  TARGET_HOST,
  TARGET_ORIGIN,
  useSetupLink,
  withTargetNetwork,
  type DoorFixture,
} from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget, memoryTargetState } from '../qa/connection-gauntlet/target/app.ts';
import { APP_ID_HEADER, APP_SECRET_HEADER, GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';

/** Synthetic values with every character a query string encodes: `+`, `/` and `=`. */
const APP_ID = 'app+Id/0042=Zz';
const SECRET = 'sk+Ab/Cd=Ef0123456789==';
const SIGNATURE = 'sig+Gh/Ij=Kl9876543210==';
const VALUES = [APP_ID, SECRET, SIGNATURE] as const;
const HOST = 'metrics.example.com';

/** Every form a service may echo each part in. */
function assertNoPart(value: unknown, label: string, parts: readonly string[] = VALUES): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const part of parts) {
    for (const form of secretForms(part)) assert.ok(!text.includes(form), `${label} holds a part as ${form}: ${text}`);
  }
}

/** An app ID header, a secret header after "Token ", and a signature in the query. */
const PARTS: KeySending = {
  kind: 'parts',
  parts: [
    { label: 'App ID', header: 'X-App-Id' },
    { label: 'Secret key', header: 'X-App-Secret', prefix: 'Token ' },
    { label: 'Signature', query: 'sig' },
  ],
};

function metricsPolicy(overrides: Partial<ConnectionAccountApiPolicy> = {}): ConnectionAccountApiPolicy {
  return {
    kind: 'api', allowedHosts: [HOST], pathPrefixes: ['/v1'], headerName: 'X-App-Id',
    allowedMethods: ['GET'], authMode: 'credential', keySending: PARTS, ...overrides,
  };
}

const METRICS: ResolvedApiConnection = {
  allowedHosts: [HOST],
  pathPrefixes: ['/v1'],
  headerName: 'X-App-Id',
  ...apiKeyPlacement(metricsPolicy(), VALUES),
  allowedMethods: ['GET', 'HEAD'],
};

interface Sent {
  url: string;
  headers: Headers;
}

/** Stub the platform fetch: DoH answers a public address, and `respond` answers every other request. */
async function withStubbedNetwork<T>(respond: (url: URL, headers: Headers) => Response, run: (sent: Sent[]) => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://cloudflare-dns.com/dns-query')) {
      const type = new URL(url).searchParams.get('type');
      return Response.json({ Status: 0, Answer: type === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
    }
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    sent.push({ url, headers });
    return respond(new URL(url), headers);
  }) as typeof fetch;
  try {
    return await run(sent);
  } finally {
    globalThis.fetch = previous;
  }
}

function requestTool(connectors: ResolvedApiConnection[] = [METRICS]) {
  const tool = createConnectionRequestTool({
    agentId: 'agent_metrics',
    resolveAccess: async () => buildConnectionAccess(
      [{ policy: { id: 'conn_metrics', displayName: 'Metrics', headerName: 'X-App-Id' }, connectors }],
      { cloudflare: true, timeoutMs: 60_000 },
    ),
    log: () => undefined,
  });
  return async (data: Record<string, unknown>): Promise<any> => {
    const parsed = v.parse(tool.input as v.GenericSchema, data);
    const result = await (tool.run as (context: unknown) => Promise<{ output: unknown }>)({
      data: parsed, toolCallId: 'call_1', log: { info() {}, warn() {}, error() {} },
    });
    return JSON.parse(JSON.stringify(result.output));
  };
}

const encoded = (value: string) => encodeURIComponent(value);

test('a key fills its slots only part for part, and is placed where each part says', async () => {
  const policy = metricsPolicy();
  assert.equal(sendableByThisBuild(policy), true, 'an API\'s key parts are sendable since U6b-4');
  assert.deepEqual(keySlotValues(policy, [` ${APP_ID} `, SECRET, SIGNATURE]), [...VALUES], 'each value trimmed');
  for (const short of [[APP_ID, SECRET], [APP_ID, SECRET, ''], SECRET, [...VALUES, 'extra']]) {
    assert.equal(keySlotValues(policy, short), undefined, JSON.stringify(short));
    assert.equal(apiKeyPlacement(policy, short), undefined, JSON.stringify(short));
  }
  assert.deepEqual(apiKeyPlacement(policy, VALUES), {
    keyHeaders: { 'X-App-Id': APP_ID, 'X-App-Secret': `Token ${SECRET}` },
    query: [{ name: 'sig', value: SIGNATURE }],
    keyValues: [...VALUES],
  });
  const { keySending: _parts, ...unparted } = metricsPolicy();
  const legacy = { ...unparted, headerName: 'Authorization', headerValuePrefix: 'Bearer ' };
  assert.deepEqual(apiKeyPlacement(legacy, SECRET), { headerValue: `Bearer ${SECRET}`, keyValues: [SECRET] });
  assert.equal(apiKeyPlacement(legacy, [APP_ID, SECRET]), undefined, 'one header takes one key');
  const server = {
    id: 'mcp_one', displayName: 'One', url: 'https://mcp.example.com/', transport: 'streamable-http' as const, authMode: 'bearer' as const,
    headerNames: [], enabled: true, lifecycleStatus: 'ready' as const, statusText: '', discoveredTools: [], allowedTools: [],
  };
  await assert.rejects(resolveConnectionAccountMcpSecrets(server, async () => [APP_ID, SECRET]), ConnectionKeyShapeUnsupportedError,
    'an MCP server takes one key, so a reader that sends one sends none of two');
  assert.equal((await resolveConnectionAccountMcpSecrets(server, async () => SECRET)).bearer, SECRET);
});

// Defect caught: parts written to the legacy slot, a stale part left in a slot the count no longer uses, or a key
// read back with a part missing.
test('each part goes in its own v2 slot, every other slot is cleared, and a missing part reads as no key', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const ref = { secretRefId: 'secret_metrics', policy: metricsPolicy() };
    for (const slot of connectionAccountSlotSettingKeys(ref.secretRefId)) await settings.setSetting(slot, 'stale');
    await saveConnectionAccountSecret(ref, VALUES, undefined, settings);
    assert.equal(await settings.getSetting(connectionAccountSecretSettingKey(ref.secretRefId)), undefined);
    for (const [index, value] of [...VALUES, undefined].entries()) {
      assert.equal(await settings.getSetting(connectionAccountKeySlotSettingKey(ref.secretRefId, index + 1)), value);
    }
    assert.deepEqual(await resolveConnectionAccountSecret(ref, undefined, settings), [...VALUES]);
    await assert.rejects(saveConnectionAccountSecret(ref, [APP_ID, SECRET], undefined, settings), /empty/, 'too few parts write nothing');
    assert.deepEqual(await resolveConnectionAccountSecret(ref, undefined, settings), [...VALUES]);
    await settings.deleteSetting(connectionAccountKeySlotSettingKey(ref.secretRefId, 2));
    assert.equal(await resolveConnectionAccountSecret(ref, undefined, settings), undefined, 'a key with a part missing is none');
  } finally {
    settings.close();
  }
});

// Defect caught: a part reaching the model through the answer's URL, an echoed Location, a page's Link, a body that
// repeats it, or a header the request was sent with, in any encoding a service uses.
test('connection_request sends every part where it goes and shows none: url, location, link, body', async () => {
  await withStubbedNetwork((url) => {
    if (url.pathname === '/v1/old') {
      return new Response(null, { status: 302, headers: { location: `https://${HOST}/v1/items?page=1&sig=${encoded(SIGNATURE)}` } });
    }
    return Response.json({
      app: APP_ID,
      echo: `Token ${SECRET}`,
      escaped: JSON.stringify(SECRET),
      next: `https://${HOST}/v1/items?page=2&sig=${encoded(SIGNATURE)}`,
    }, {
      headers: {
        link: `<https://${HOST}/v1/items?sig=${encoded(SIGNATURE)}&page=2>; rel="next"`,
        location: `https://${HOST}/v1/items/9?app=${encoded(APP_ID)}&sig=${encoded(SIGNATURE)}`,
      },
    });
  }, async (sent) => {
    const output = await requestTool()({ url: `https://${HOST}/v1/old?page=1` });
    assert.equal(output.ok, true, JSON.stringify(output));
    const [first] = sent;
    assert.equal(first!.headers.get('x-app-id'), APP_ID, 'the app ID went in its header');
    assert.equal(first!.headers.get('x-app-secret'), `Token ${SECRET}`, 'the secret went in its header after its prefix');
    assert.equal(new URL(first!.url).searchParams.get('sig'), SIGNATURE, 'the signature went in its parameter');
    assert.equal(sent.length, 2, 'the redirect was followed, with every part again');
    assert.equal(sent[1]!.headers.get('x-app-secret'), `Token ${SECRET}`);
    assertNoPart(output, 'the result');
    assert.match(output.url, /\/v1\/items\?page=1$/);
  });
});

// Defect caught: a refused redirect's error, which names the URL it would have sent, showing a part.
test('a redirect off the connection\'s hosts is refused, and the error shows no part', async () => {
  await withStubbedNetwork(
    () => new Response(null, { status: 302, headers: { location: `https://evil.example.net/x?sig=${encoded(SIGNATURE)}&app=${encoded(APP_ID)}` } }),
    async (sent) => {
      const output = await requestTool()({ url: `https://${HOST}/v1/items` });
      assert.equal(output.ok, false, JSON.stringify(output));
      assert.equal(sent.length, 1, 'nothing went to the other host');
      assertNoPart(output, 'the refusal');
      const fetch = await createConnectionScopedFetch([METRICS], { cloudflare: true, timeoutMs: 5_000 });
      const error = await fetch!(`https://${HOST}/v1/items`, { method: 'GET', followRedirects: true }).then(() => undefined, (caught: unknown) => caught);
      assertNoPart(error instanceof Error ? `${error.name} ${error.message}` : String(error), 'the thrown error');
    },
  );
});

// Defect caught: the model naming a part's header or parameter, which would replace or shadow that part.
test('a request that names any part\'s header or parameter is refused before anything is sent', async () => {
  await withStubbedNetwork(() => Response.json({}), async (sent) => {
    const call = requestTool();
    for (const [data, reason] of [
      [{ url: `https://${HOST}/v1/items?SIG=guess` }, 'query_not_allowed'],
      [{ url: `https://${HOST}/v1/items`, query: { sig: 'guess' } }, 'query_not_allowed'],
      [{ url: `https://${HOST}/v1/items`, headers: { 'x-app-secret': 'guess' } }, 'headers_not_allowed'],
      [{ url: `https://${HOST}/v1/items`, headers: { 'X-App-Id': 'guess' } }, 'headers_not_allowed'],
    ] as const) {
      const output = await call(data);
      assert.equal(output.reason, reason, JSON.stringify(data));
      assert.equal(output.sent, false);
    }
    assert.deepEqual(sent, []);
  });
});

// Defect caught: a check's URL, excerpt or challenge quoting a service's answer that echoes a part.
test('a check sends every part and reports none of them in its URL, excerpt or challenge', async () => {
  await withStubbedNetwork((url, headers) => Response.json(
    { error: 'invalid_key', message: `App ${headers.get('x-app-id')} with ${headers.get('x-app-secret')} at ${url.href} was refused` },
    { status: 401, headers: { 'www-authenticate': `Token realm="metrics", app="${encoded(APP_ID)}"` } },
  ), async (sent) => {
    const check = await checkConnection(
      { kind: 'api', connection: metricsPolicy(), credential: VALUES, path: '/v1/me' },
      { cloudflare: true, timeoutMs: 5_000 },
    );
    assert.equal(sent[0]!.headers.get('x-app-id'), APP_ID);
    assert.equal(new URL(sent[0]!.url).searchParams.get('sig'), SIGNATURE);
    assert.equal(check.kind, 'key_rejected');
    assert.equal(check.url, `https://${HOST}/v1/me`, 'the URL it asked for, never the one it sent');
    assert.match((check as { detail?: string }).detail ?? '', /invalid_key/, 'the service\'s own words stay');
    assertNoPart(check, 'the check');
  });
});

// Defect caught: a check sending a key that fills fewer slots than the connection sends, as a partial request.
test('a check given a value for fewer parts than the connection sends sends nothing', async () => {
  await withStubbedNetwork(() => Response.json({}), async (sent) => {
    const check = await checkConnection(
      { kind: 'api', connection: metricsPolicy(), credential: [APP_ID, SECRET], path: '/v1/me' },
      { cloudflare: true, timeoutMs: 5_000 },
    );
    assert.equal(check.kind, 'inconclusive');
    assert.deepEqual(sent, []);
    // Every door's result carries this reason, so its next step names no one door's tool.
    assert.doesNotMatch(JSON.stringify(check), /request_setup|reconnect_service/);
    assertNoPart(check, 'the check');
  });
});

// Defect caught (security review S2): a probe that randomizes every part at once, so an address that reads only one
// part answers 2xx for a right app ID and a wrong secret, and the wrong pair replaces the working one.
test('a replacement check probes each part alone, so an address that reads only one part shows nothing about the rest', async () => {
  const replacement = [APP_ID, 'sk+Wrong/Secret=000000==', SIGNATURE];
  await withStubbedNetwork((_url, headers) => headers.get('x-app-id') === APP_ID
    ? Response.json({ ok: true })
    : Response.json({ error: 'unauthorized' }, { status: 401 }), async () => {
    const check = await checkReplacementKey(
      { kind: 'api', connection: metricsPolicy(), credential: replacement, path: '/v1/me' },
      { cloudflare: true, timeoutMs: 5_000 },
    );
    assert.equal(check.kind, 'inconclusive', 'the address answered without reading the secret');
    assertNoPart(check, 'the check', replacement);
  });
  await withStubbedNetwork((url, headers) => headers.get('x-app-id') === APP_ID &&
      headers.get('x-app-secret') === `Token ${SECRET}` && url.searchParams.get('sig') === SIGNATURE
    ? Response.json({ ok: true })
    : Response.json({ error: 'unauthorized' }, { status: 401 }), async (sent) => {
    const check = await checkReplacementKey(
      { kind: 'api', connection: metricsPolicy(), credential: VALUES, path: '/v1/me' },
      { cloudflare: true, timeoutMs: 5_000 },
    );
    assert.equal(check.kind, 'ok', 'an address that reads every part refuses each probe');
    assert.equal(sent.length, 1 + VALUES.length, 'one probe per part');
    sent.slice(1).forEach((probe, index) => {
      const real = [probe.headers.get('x-app-id') === APP_ID, probe.headers.get('x-app-secret') === `Token ${SECRET}`,
        new URL(probe.url).searchParams.get('sig') === SIGNATURE];
      assert.deepEqual(real, VALUES.map((_, at) => at !== index), `probe ${index + 1} keeps every part but its own`);
    });
  });
});

// Defect caught (security review S3): a header part sent after a prefix that doesn't end in a space ("key=",
// "Token token=") echoed back bare, which a list of whole header values and their tails after a space misses.
test('a part sent after a prefix with no space is redacted by its value as typed', async () => {
  for (const prefix of ['key=', 'Token token=']) {
    const policy = metricsPolicy({
      headerName: 'Authorization',
      keySending: { kind: 'parts', parts: [{ label: 'App ID', header: 'X-App-Id' }, { label: 'Secret', header: 'Authorization', prefix }] },
    });
    const connector: ResolvedApiConnection = {
      allowedHosts: [HOST], pathPrefixes: ['/v1'], headerName: 'Authorization', allowedMethods: ['GET'],
      ...apiKeyPlacement(policy, [APP_ID, SECRET]),
    };
    await withStubbedNetwork((_url, headers) => Response.json(
      { youSent: headers.get('authorization')?.slice(prefix.length), app: headers.get('x-app-id') },
      { headers: { link: `<https://${HOST}/v1/next?cursor=${encoded(SECRET)}>; rel="next"` } },
    ), async (sent) => {
      const output = await requestTool([connector])({ url: `https://${HOST}/v1/me` });
      assert.equal(output.ok, true, JSON.stringify(output));
      assert.equal(sent[0]!.headers.get('authorization'), `${prefix}${SECRET}`, 'sent after its prefix');
      assertNoPart(output, `the result after "${prefix}"`, [APP_ID, SECRET]);
    });
  }
});

// Defect caught: the shell mounting a connection's key parts, where curl would print or send them.
test('the shell never mounts a connection\'s key parts', async () => {
  const headerOnly: ResolvedApiConnection = { ...METRICS, keyHeaders: { 'X-App-Id': APP_ID, 'X-App-Secret': SECRET } };
  delete (headerOnly as { query?: unknown }).query;
  await withStubbedNetwork(() => Response.json({ ok: true }), async (sent) => {
    for (const connector of [METRICS, headerOnly]) {
      const sandbox = await createConnectorScopedBash(DEFAULT_EGRESS_POLICY, true, [connector]).createSandbox({} as never);
      const result = await sandbox.exec(`curl -sS -i https://${HOST}/v1/items`);
      assert.notEqual(result.exitCode, 0, 'the host is not reachable from the shell');
      assertNoPart(`${result.stdout}${result.stderr}`, 'the shell');
    }
    assert.deepEqual(sent, [], 'nothing left');
  });
  // The one shell a turn mounts takes only repository scopes (agents/slack-thread.ts).
  const source = readFileSync(new URL('../src/agents/slack-thread.ts', import.meta.url), 'utf8');
  const mounts = [...source.matchAll(/createConnectorScopedBash\((.*)\);$/gm)].map(([, args]) => args);
  assert.deepEqual(mounts, ['DEFAULT_EGRESS_POLICY, isCloudflareTarget(), access.connectors']);
});

// ---------------------------------------------------------------------------
// The doors, against the gauntlet target's two-header route

const NAME = 'Gauntlet Two Headers';
const PREFIX = '/rest/two-headers/v1';
const CHECK = `${PREFIX}/me`;
const GAUNTLET_PARTS = [
  { label: 'App ID', header: APP_ID_HEADER },
  { label: 'App secret', header: APP_SECRET_HEADER },
];
/** A second pair the service accepts once rotated, so a replacement can be told from the key it replaced. */
const ROTATED = ['gauntlet-fake-app-0042', 'gauntlet_fake_app_secret_rotated_77aa'] as const;
let fixtures = 0;
let applies = 0;

async function run(body: (f: DoorFixture, sent: Request[]) => Promise<void>): Promise<void> {
  const target = createGauntletTarget(memoryTargetState());
  const sent: Request[] = [];
  const recording = {
    ...target,
    app: {
      fetch: async (request: Request) => {
        sent.push(request.clone());
        // After rotation, the service also takes the rotated pair.
        const url = new URL(request.url);
        if (url.pathname.startsWith(PREFIX) && request.headers.get(APP_ID_HEADER) === ROTATED[0] &&
            request.headers.get(APP_SECRET_HEADER) === ROTATED[1]) {
          return Response.json({ id: 'gauntlet-user-1', shape: 'two-headers', rotated: true });
        }
        return target.app.fetch(request);
      },
    },
  } as unknown as typeof target;
  const f = await createDoorFixture(`key-parts-${fixtures += 1}`);
  try {
    await withTargetNetwork(recording, () => body(f, sent));
  } finally {
    target.closeStreams();
    f.close();
  }
}

function ok<T>(response: WorkspaceManagementToolResult): T {
  assert.equal(response.ok, true, JSON.stringify(response));
  return (response as { result: T }).result;
}

/** Adds or changes the connection from Slack, approving the card when the change is held; what the person is told. */
async function applyConnection(
  f: DoorFixture,
  connection: Partial<ManagementApiConnection>,
  message: string,
  { oneKey = false }: { oneKey?: boolean } = {},
): Promise<string> {
  const agent = await f.config.getAgent(AGENT_ID);
  const keyFields = oneKey ? {} : { keyParts: GAUNTLET_PARTS };
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `apply-${agent.revision}-${applies += 1}`,
    operations: [{
      itemId: 'apply', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
      patch: {
        apiConnections: [{
          id: 'pair', displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [PREFIX], headerName: 'Authorization',
          ...keyFields, allowedMethods: ['GET', 'HEAD'], enabled: true, authMode: 'credential', ...connection,
        }],
      },
    }],
  } as never, message);
  if (!result.ok) return JSON.stringify(result);
  const applied = (result as { result: ManagementApplyResult }).result;
  const held = applied.outcomes.find((outcome) => outcome.disposition === 'confirmation_required');
  return JSON.stringify(held?.proposalId ? await f.slackApprove(held.proposalId) : applied);
}

async function requestSetup(f: DoorFixture): Promise<string> {
  const setup = ok<ManagementApplyResult>(await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `setup-${Date.now()}-${Math.random()}`,
    operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'api_connection', agentId: AGENT_ID, connectionId: 'pair', path: CHECK } }],
  } as never, 'set it up')).outcomes[0]!;
  assert.ok(setup.setupOperationId, JSON.stringify(setup));
  return setup.setupOperationId;
}

async function account(f: DoorFixture): Promise<ConnectionAccount> {
  const accounts = await f.config.listConnectionAccounts(f.workspaceId);
  const found = accounts.find(({ providerId }) => providerId === 'pair');
  assert.ok(found, 'the connection exists');
  return found;
}

async function slots(f: DoorFixture, secretRefId: string): Promise<Array<string | undefined>> {
  return Promise.all(connectionAccountSlotSettingKeys(secretRefId).map((slot) => f.settings.getSetting(slot)));
}

/** A ready connection holding the gauntlet's pair, added from Slack through the Add key form. */
async function readyPair(f: DoorFixture): Promise<ConnectionAccount> {
  await applyConnection(f, {}, `connect ${NAME} at ${TARGET_ORIGIN}${PREFIX}; it takes an app ID and a secret`);
  const typed = await f.slackFormKey(await requestSetup(f), [GAUNTLET.appId, GAUNTLET.appSecret]);
  assert.deepEqual(typed, { kind: 'saved', check: 'ok' });
  const ready = await account(f);
  assert.equal(ready.lifecycle, 'ready');
  return ready;
}

// Defect caught: Slack taking one pasted value for a connection that sends two, or a form saving them anywhere but
// their own slots.
test('Slack: a connection with keyParts takes each value in the Add key form, never a key pasted in chat', async () => {
  await run(async (f, sent) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}${PREFIX}; the secret is ${GAUNTLET.appSecret}`;
    await applyConnection(f, {}, message);
    const added = await account(f);
    assert.deepEqual(added.policy.kind === 'api' && added.policy.keySending,
      { kind: 'parts', parts: [{ label: 'App ID', header: APP_ID_HEADER }, { label: 'App secret', header: APP_SECRET_HEADER }] });
    assert.equal(added.policy.kind === 'api' && added.policy.headerName, APP_ID_HEADER, 'the first header part is its legacy header');
    for (const [tool, args] of [
      ['save_connection_key', { connectionId: 'pair', key: GAUNTLET.appSecret, path: CHECK }],
      ['try_connection', { connectionId: 'pair', key: GAUNTLET.appSecret, path: CHECK, turnTriesLeft: 6 }],
    ] as const) {
      const refused = await f.slackTool(tool, args as never, message);
      assert.equal(refused.ok, false, tool);
      assert.match(JSON.stringify(refused), /sends 2 values together \(App ID, App secret\).*request_setup/, tool);
      assertNoPart(refused, tool, [GAUNTLET.appSecret]);
    }
    assert.equal(sent.length, 0, 'nothing was sent for a pasted key');

    const ready = await readyPair(f);
    assert.deepEqual(await slots(f, ready.secretRefId), [undefined, GAUNTLET.appId, GAUNTLET.appSecret, undefined, undefined]);
    const request = sent.at(-1)!;
    assert.equal(request.headers.get(APP_ID_HEADER), GAUNTLET.appId);
    assert.equal(request.headers.get(APP_SECRET_HEADER), GAUNTLET.appSecret);
    assert.equal(new URL(request.url).pathname, CHECK);

    // Slack's snapshot shows the parts, so a whole-object write can restate them; one that leaves them out but keeps
    // the header they stand for keeps them too (the carry rule).
    const snapshot = await f.slackTool('inspect_workspace', {} as never, 'show it');
    assert.match(JSON.stringify(snapshot), /"keyParts":\[\{"label":"App ID","header":"X-App-Id"\},\{"label":"App secret","header":"X-App-Secret"\}\]/);
    assertNoPart(snapshot, 'inspect_workspace', [GAUNTLET.appId, GAUNTLET.appSecret]);
    await applyConnection(f, { displayName: `${NAME} renamed`, headerName: APP_ID_HEADER }, 'rename it', { oneKey: true });
    const restated = await account(f);
    assert.equal(restated.lifecycle, 'ready');
    assert.equal(restated.policy.kind === 'api' && restated.policy.keySending?.kind, 'parts');
    assert.deepEqual(await slots(f, restated.secretRefId), [undefined, GAUNTLET.appId, GAUNTLET.appSecret, undefined, undefined]);
  });
});

// Defect caught: an edit that moves where a part goes dropping the saved parts, or keeping them unchecked.
test('a placement change keeps every slot and checks them again first', async () => {
  await run(async (f, sent) => {
    const ready = await readyPair(f);
    const before = sent.length;

    // The secret's header renamed to one the service doesn't read: the check fails, so nothing changes.
    const wrong = await applyConnection(f, {
      keyParts: [GAUNTLET_PARTS[0]!, { label: 'App secret', header: 'X-Secret' }],
    }, 'the secret goes in X-Secret');
    assert.match(wrong, /Nothing changed: .*saved key doesn't work with these settings/);
    assert.ok(sent.slice(before).some((request) => request.headers.get('x-secret') === GAUNTLET.appSecret),
      'the saved parts were checked under the new placement');
    const unchanged = await account(f);
    assert.equal(unchanged.revision, ready.revision, 'the connection is as it was');
    assert.deepEqual(await slots(f, unchanged.secretRefId), [undefined, GAUNTLET.appId, GAUNTLET.appSecret, undefined, undefined]);

    // A relabel is a placement change too: checked, and the parts stay.
    const relabelled = await applyConnection(f, {
      keyParts: [{ label: 'Application ID', header: APP_ID_HEADER }, GAUNTLET_PARTS[1]!],
    }, 'call the first one Application ID');
    assert.match(relabelled, /saved key with these settings, and it works/);
    const after = await account(f);
    assert.equal(after.lifecycle, 'ready');
    assert.equal(after.policy.kind === 'api' && after.policy.keySending?.kind === 'parts' && after.policy.keySending.parts[0]?.label, 'Application ID');
    assert.deepEqual(await slots(f, after.secretRefId), [undefined, GAUNTLET.appId, GAUNTLET.appSecret, undefined, undefined]);
  });
});

// Defect caught: a change to how many values a connection sends keeping a part in a slot the new count reads.
test('a count change drops every part and asks again', async () => {
  await run(async (f) => {
    await readyPair(f);
    await applyConnection(f, {
      keyParts: [...GAUNTLET_PARTS, { label: 'Region', queryParam: 'region' }],
    }, 'it also takes a region code');
    const after = await account(f);
    assert.equal(after.lifecycle, 'pending');
    assert.deepEqual(await slots(f, after.secretRefId), [undefined, undefined, undefined, undefined, undefined]);
    // And back to one header key: a family change, so nothing carries over either.
    await readyPair(f);
    await applyConnection(f, { headerName: APP_SECRET_HEADER, headerValuePrefix: '' }, 'just the secret header', { oneKey: true });
    const single = await account(f);
    assert.equal(single.lifecycle, 'pending');
    assert.deepEqual(await slots(f, single.secretRefId), [undefined, undefined, undefined, undefined, undefined]);
  });
});

// Defect caught: a replacement writing one part of a new pair beside an old one, or replacing a working pair with
// one its check refused.
test('Replace key over both parts replaces both, or neither when the check fails', async () => {
  await run(async (f) => {
    await readyPair(f);
    const refused = await f.slackFormKey(await requestSetup(f), [ROTATED[0], 'gauntlet_wrong_secret_0000']);
    assert.equal(refused.kind, 'rejected', JSON.stringify(refused));
    assert.equal((refused as { kept?: boolean }).kept, true);
    const kept = await account(f);
    assert.deepEqual(await slots(f, kept.secretRefId), [undefined, GAUNTLET.appId, GAUNTLET.appSecret, undefined, undefined], 'neither part replaced');

    const replaced = await f.slackFormKey(await requestSetup(f), [...ROTATED]);
    assert.deepEqual(replaced, { kind: 'saved', check: 'ok' });
    const rotated = await account(f);
    assert.equal(rotated.lifecycle, 'ready');
    assert.deepEqual(await slots(f, rotated.secretRefId), [undefined, ...ROTATED, undefined, undefined], 'both parts replaced');

    // Admin's Replace key takes each value too, by the same rule.
    const admin = await f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${rotated.id}/credential`, {
      expectedRevision: rotated.revision, keyParts: [GAUNTLET.appId, 'gauntlet_wrong_secret_1111'],
    });
    assert.equal(admin.status, 422, JSON.stringify(admin.body));
    assert.deepEqual(await slots(f, rotated.secretRefId), [undefined, ...ROTATED, undefined, undefined]);
    const short = await f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${rotated.id}/credential`, {
      expectedRevision: rotated.revision, keyParts: [GAUNTLET.appId, GAUNTLET.appSecret, 'extra'],
    });
    assert.equal(short.status, 400, 'a count the connection doesn\'t send is refused unsent');
    // One value for a connection that sends two, as a page loaded before the connection took key parts sends.
    const single = await f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${rotated.id}/credential`, {
      expectedRevision: rotated.revision, credential: GAUNTLET.appSecret,
    });
    assert.equal(single.status, 422, JSON.stringify(single.body));
    assert.deepEqual(await slots(f, rotated.secretRefId), [undefined, ...ROTATED, undefined, undefined], 'one value replaces neither part');
    const back = await f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${rotated.id}/credential`, {
      expectedRevision: rotated.revision, keyParts: [GAUNTLET.appId, GAUNTLET.appSecret],
    });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.deepEqual(await slots(f, rotated.secretRefId), [undefined, GAUNTLET.appId, GAUNTLET.appSecret, undefined, undefined]);
    assertNoPart(back.body, 'Admin\'s answer', [GAUNTLET.appSecret, ROTATED[1]]);
  });
});

// Defect caught: the MCP door's keyParts stored as one header key, named on the frozen surface, or the page asking
// for one key; get_agent naming a value.
test('MCP door: connect_service takes keyParts next-only, the page asks for each value, and get_agent names only labels', async () => {
  await run(async (f, sent) => {
    const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
    const added = (await f.mcpTool('connect_service', {
      agentId: AGENT_ID, version: agent.version, idempotencyKey: 'pair',
      custom: { kind: 'api', name: NAME, hosts: [TARGET_HOST], pathPrefixes: [PREFIX], keyParts: GAUNTLET_PARTS },
      checkPath: CHECK,
    })).structuredContent!;
    assert.equal(added.status, 'needs_setup', JSON.stringify(added));
    const link = String((added.setup as { url: string }).url);
    const setupId = decodeURIComponent(new URL(link).pathname.split('/')[2]!);
    assert.deepEqual((await f.management.getSetup(setupId))?.scopes, [`header:${APP_ID_HEADER}, header:${APP_SECRET_HEADER}`]);

    // The page asks for each value by its label, and says where each goes.
    const setup = (await f.management.getSetup(setupId))!;
    const app = f.setupPage(setup.createdAt);
    const claimed = await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/exchange`, {
      method: 'POST', headers: { origin: CHICKPEA_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ capability: new URL(link).hash.slice('#setup='.length) }),
    });
    const cookie = claimed.headers.get('set-cookie') ?? '';
    const html = await (await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}`, { headers: { cookie } })).text();
    assert.match(html, /<label>App ID<input type="password" name="key\.1" required/);
    assert.match(html, /<label>App secret<input type="password" name="key\.2" required/);
    assert.match(html, /App ID: the X-App-Id header<br>App secret: the X-App-Secret header/);
    assert.doesNotMatch(html, /name="credential"/);

    // One value alone is refused unsent; both are saved.
    const post = (fields: Record<string, string>) => app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/complete`, {
      method: 'POST',
      headers: { origin: CHICKPEA_ORIGIN, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
    const layout = /<input type="hidden" name="layout" value="([^"]+)">/.exec(html)?.[1];
    assert.ok(layout, 'the page carries the layout it shows');
    const before = sent.length;
    assert.notEqual((await post({ layout, 'key.2': GAUNTLET.appSecret })).status, 303, 'a missing value saves nothing');
    assert.equal(sent.length, before, 'and sends nothing');
    const saved = await post({ layout, 'key.1': GAUNTLET.appId, 'key.2': GAUNTLET.appSecret });
    assert.equal(saved.status, 303, await saved.text());
    assert.ok(sent.some((request) => request.headers.get(APP_SECRET_HEADER) === GAUNTLET.appSecret));
    const after = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
    const row = (after.connections as Array<{ name: string; custom?: Record<string, unknown> }>).find(({ name }) => name === NAME);
    assert.deepEqual(row?.custom?.keyParts, GAUNTLET_PARTS);
    assert.equal(row?.custom?.headerName, undefined, 'key parts each name their own header');
    assertNoPart(after, 'get_agent', [GAUNTLET.appId, GAUNTLET.appSecret]);

    // A contradiction is refused, and an MCP server takes no key parts.
    for (const custom of [
      { kind: 'api', name: 'Other', hosts: [TARGET_HOST], keyParts: GAUNTLET_PARTS, headerName: 'X-Api-Key' },
      { kind: 'api', name: 'Other', hosts: [TARGET_HOST], keyParts: [{ label: 'One', header: 'X-One', queryParam: 'one' }, GAUNTLET_PARTS[1]] },
      { kind: 'mcp', name: 'Other', url: `${TARGET_ORIGIN}/mcp/bearer`, keyParts: GAUNTLET_PARTS },
    ]) {
      const contradicted = await f.mcpTool('connect_service', { agentId: AGENT_ID, version: after.version, idempotencyKey: 'contradiction', custom });
      assert.equal(contradicted.isError, true, JSON.stringify(custom));
    }

    // update_connection: a placement change keeps the values, checked first; the frozen surface takes no keyParts.
    const checksBefore = sent.length;
    const moved = await f.mcpTool('update_connection', {
      agentId: AGENT_ID, connectionId: String((row as { connectionId?: string }).connectionId), version: after.version,
      changes: { keyParts: [GAUNTLET_PARTS[0], { label: 'Secret', header: APP_SECRET_HEADER }] }, idempotencyKey: 'relabel',
    });
    assert.notEqual(moved.isError, true, JSON.stringify(moved.structuredContent));
    const relabelled = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === NAME)!;
    assert.equal(relabelled.lifecycle, 'ready');
    assert.equal(relabelled.policy.kind === 'api' && relabelled.policy.keySending?.kind === 'parts' && relabelled.policy.keySending.parts[1]?.label, 'Secret');
    assert.ok(sent.slice(checksBefore).some((request) => request.headers.get(APP_SECRET_HEADER) === GAUNTLET.appSecret),
      'the saved values were checked under the new parts');
    assert.deepEqual(await slots(f, relabelled.secretRefId), [undefined, GAUNTLET.appId, GAUNTLET.appSecret, undefined, undefined]);
  });
  const frozen = FIVE_ZERO_TOOLS.connect_service.frozen;
  assert.ok(typeof frozen === 'object' && frozen.input, 'connect_service has a frozen input');
  const frozenInput = frozen.input as { safeParse(value: unknown): { success: boolean } };
  assert.equal(frozenInput.safeParse({
    agentId: AGENT_ID, version: 'v', idempotencyKey: 'x',
    custom: { kind: 'api', name: NAME, hosts: [TARGET_HOST], keyParts: GAUNTLET_PARTS },
  }).success, false, 'the frozen surface refuses keyParts');
  const frozenUpdate = FIVE_ZERO_TOOLS.update_connection.frozen;
  assert.ok(typeof frozenUpdate === 'object' && frozenUpdate.input, 'update_connection has a frozen input');
  assert.equal((frozenUpdate.input as { safeParse(value: unknown): { success: boolean } }).safeParse({
    agentId: AGENT_ID, connectionId: 'pair', version: 'v', changes: { keyParts: GAUNTLET_PARTS }, idempotencyKey: 'x',
  }).success, false, 'the frozen surface refuses keyParts on an update');
});

/** A ready two-header connection added through the MCP door's setup page; its connectionId and account. */
async function readyAtMcpDoor(f: DoorFixture): Promise<{ connectionId: string; account: () => Promise<ConnectionAccount> }> {
  const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
  const added = (await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: agent.version, idempotencyKey: `pair-${applies += 1}`,
    custom: { kind: 'api', name: NAME, hosts: [TARGET_HOST], pathPrefixes: [PREFIX], keyParts: GAUNTLET_PARTS },
    checkPath: CHECK,
  })).structuredContent!;
  const page = await useSetupLink(f, String((added.setup as { url: string }).url), { 'key.1': GAUNTLET.appId, 'key.2': GAUNTLET.appSecret });
  assert.equal(page.kind, 'saved', JSON.stringify(page));
  const after = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
  const row = (after.connections as Array<{ name: string; connectionId: string }>).find(({ name }) => name === NAME)!;
  return {
    connectionId: row.connectionId,
    account: async () => (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === NAME)!,
  };
}

// Defect caught (general review S1, S2): a change back to one key on a key-parts connection kept the parts when the
// header it names is the one the first part used, and nothing tested the door taking parts back to one key, on which
// the frozen update_connection's "deletes the saved key" rests.
test('MCP door: a change to the key header takes key parts back to one key and drops every value, on both surfaces', async () => {
  for (const [surface, changes] of [
    ['next', { headerName: APP_ID_HEADER }],
    ['next', { headerName: 'X-Api-Key' }],
    ['next', { keyQueryParam: 'api_key' }],
    ['directory-1.0', { headerName: 'X-Api-Key' }],
  ] as const) {
    await run(async (f) => {
      const { connectionId, account } = await readyAtMcpDoor(f);
      const version = String((await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!.version);
      const changed = await withEnv({ CHICKPEA_MCP_SURFACE: surface }, () => f.mcpTool('update_connection', {
        agentId: AGENT_ID, connectionId, version, changes, idempotencyKey: `one-key-${applies += 1}`,
      }));
      assert.notEqual(changed.isError, true, `${surface} ${JSON.stringify(changes)}: ${JSON.stringify(changed.structuredContent)}`);
      const after = await account();
      assert.equal(after.policy.kind === 'api' && keyPartsOf(after.policy), undefined, `${surface} ${JSON.stringify(changes)}: one key`);
      assert.equal(after.lifecycle, 'pending');
      assert.deepEqual(await slots(f, after.secretRefId), [undefined, undefined, undefined, undefined, undefined]);
    });
  }
  await run(async (f) => {
    const { connectionId, account } = await readyAtMcpDoor(f);
    const version = String((await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!.version);
    const renamed = await withEnv({ CHICKPEA_MCP_SURFACE: 'directory-1.0' }, () => f.mcpTool('update_connection', {
      agentId: AGENT_ID, connectionId, version, changes: { name: `${NAME} renamed` }, idempotencyKey: 'rename',
    }));
    assert.notEqual(renamed.isError, true, JSON.stringify(renamed.structuredContent));
    const after = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === `${NAME} renamed`) ?? await account();
    assert.equal(after.lifecycle, 'ready', 'a frozen rename keeps the parts and their values');
    assert.deepEqual(await slots(f, after.secretRefId), [undefined, GAUNTLET.appId, GAUNTLET.appSecret, undefined, undefined]);
  });
});

// Defect caught (security review S1): a setup page or Add key form drawn for one layout of the parts, submitted after
// an edit reordered them or moved one into the query, sending each value where the new layout says.
test('a page or form drawn for other key parts saves nothing and sends nothing', async () => {
  await run(async (f, sent) => {
    await applyConnection(f, {}, `connect ${NAME} at ${TARGET_ORIGIN}${PREFIX}`);
    const setupId = await requestSetup(f);
    const setup = (await f.management.getSetup(setupId))!;
    const drawnLayout = keyPartsLayout((await account(f)).policy as ConnectionAccountApiPolicy)!;
    // The parts swap and one moves into the query: same count, so the setup's binding still holds.
    await applyConnection(f, { keyParts: [{ label: 'App secret', header: APP_SECRET_HEADER }, { label: 'App ID', queryParam: 'app_id' }] }, 'the ID goes in the query');
    const before = sent.length;
    const typed = await saveSlackFormKey({
      setupOperationId: setupId,
      slackUserId: f.owner.binding.slackUserId,
      key: { values: [GAUNTLET.appId, GAUNTLET.appSecret], layout: drawnLayout },
      stores: { management: f.management, config: f.config, settings: f.settings, identity: f.identity, usage: undefined as never },
      options: { connectionCheck: { cloudflare: true } },
      now: () => setup.createdAt,
    });
    assert.notEqual(typed.kind, 'saved', JSON.stringify(typed));
    assert.notEqual(typed.kind, 'pending', JSON.stringify(typed));
    assert.equal(sent.length, before, 'nothing was sent');
    assert.deepEqual(await slots(f, (await account(f)).secretRefId), [undefined, undefined, undefined, undefined, undefined]);
  });
  const metadata = { cardId: 'a'.repeat(32), setupOperationId: 'setup_layout', binding: 'v3:abc', layout: 'L'.repeat(22) };
  assert.deepEqual(parseKeyFormMetadata(encodeKeyFormMetadata(metadata)), metadata, 'the form carries the layout it showed');
  assert.deepEqual(parseKeyFormMetadata('a'.repeat(32) + '|setup_layout|v3:abc'), { cardId: 'a'.repeat(32), setupOperationId: 'setup_layout', binding: 'v3:abc' });
});

// Defect caught (security delta D1): a write that names key parts and a sign-in together, accepted with the parts
// dropped and the token sent in the first part's header.
test('a write that names key parts beside a sign-in is refused', () => {
  const written = [{
    id: 'pair', displayName: 'Pair', allowedHosts: [HOST], pathPrefixes: ['/v1'], headerName: 'Authorization',
    keyParts: GAUNTLET_PARTS, allowedMethods: ['GET'], enabled: true,
    authMode: 'oauth' as const, oauthProvider: 'custom' as const, oauthGrant: 'client_credentials' as const,
    oauthServer: { tokenEndpoint: `https://${HOST}/oauth/token` },
  }];
  assert.throws(() => apiConnectionsAfterWrite([], written as never), /signs in, so it takes no keyParts/);
});
