/**
 * U6b-3: an API key a connection sends as a named query parameter. The key
 * goes on the URL only at the fetch boundary, and never comes back in a
 * result's URL, a redirect, a page link, a failure, a check or a body. The
 * seam tests stub the platform fetch; the door tests drive Core's own doors
 * against the gauntlet target in process.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMcpConnection } from '@flue/runtime';
import * as v from 'valibot';

import {
  connectionAccountKeySlotSettingKey,
  connectionAccountSecretSettingKey,
  saveConnectionAccountSecret,
} from '../src/config/connector-secrets.ts';
import {
  createConnectionScopedFetch,
  createConnectorScopedBash,
  DEFAULT_EGRESS_POLICY,
  type ResolvedApiConnection,
} from '../src/config/egress.ts';
import { discoverMcpTools } from '../src/config/mcp-test.ts';
import { resolveRuntimePlanMcpConnections } from '../src/config/profile-mcp.ts';
import { getConfigStore, getIdentityStore, getSettingsStore } from '../src/config/state-backend.ts';
import type { ConnectionAccountApiPolicy, ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { buildConnectionAccess } from '../src/connections/access.ts';
import { checkConnection } from '../src/connections/connection-check.ts';
import { queryKeySending } from '../src/connections/key-sending.ts';
import { cleanedError, queryKeyCleaner } from '../src/connections/query-key.ts';
import { McpBlockedUrlError } from '../src/config/mcp-errors.ts';
import { createConnectionRequestTool } from '../src/connections/request-tool.ts';
import { secretForms } from '../src/connections/response.ts';
import type { ManagementApiConnection } from '../src/management/agent-connections.ts';
import type { WorkspaceManagementToolResult } from '../src/management/tool-adapter.ts';
import type { ManagementApplyResult, SaveConnectionKeyResult, TryConnectionResult } from '../src/management/types.ts';
import {
  AGENT_ID,
  createDoorFixture,
  TARGET_HOST,
  TARGET_ORIGIN,
  useSetupLink,
  withTargetNetwork,
  workersGuardedFetch,
  type DoorFixture,
} from '../qa/connection-gauntlet/harness.ts';
import { withEnv } from './helpers/env.ts';
import { createGauntletTarget, memoryTargetState } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET, QUERY_KEY_PARAM } from '../qa/connection-gauntlet/target/credentials.ts';

/** A key with every character a query string encodes: `+`, `/` and `=`. */
const KEY = 'qk+Ab/Cd=Ef0123456789==';
const PARAM = 'api_key';
const HOST = 'maps.example.com';

/** Every form a service may echo the key in, and the encoded form it travels in. */
function assertNoKey(value: unknown, label: string, key = KEY): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const form of secretForms(key)) assert.ok(!text.includes(form), `${label} holds the key as ${form}: ${text}`);
}

const MAPS: ResolvedApiConnection = {
  allowedHosts: [HOST],
  pathPrefixes: ['/v1'],
  headerName: 'Authorization',
  query: [{ name: PARAM, value: KEY }],
  allowedMethods: ['GET', 'HEAD'],
};

interface Sent {
  url: string;
  authorization: string | null;
}

/** Stub the platform fetch: DoH answers a public address, and `respond` answers every other request. */
async function withStubbedNetwork<T>(respond: (url: URL) => Response, run: (sent: Sent[]) => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://cloudflare-dns.com/dns-query')) {
      const type = new URL(url).searchParams.get('type');
      return Response.json({ Status: 0, Answer: type === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
    }
    sent.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    return respond(new URL(url));
  }) as typeof fetch;
  try {
    return await run(sent);
  } finally {
    globalThis.fetch = previous;
  }
}

function requestTool(connectors: ResolvedApiConnection[] = [MAPS]) {
  const tool = createConnectionRequestTool({
    agentId: 'agent_maps',
    resolveAccess: async () => buildConnectionAccess(
      [{ policy: { id: 'conn_maps', displayName: 'Maps', headerName: 'Authorization' }, connectors }],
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

const encoded = encodeURIComponent(KEY);
const lowerHex = encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());

// Defect caught: a key in the query reaching the model through the answer's URL, an echoed Location, a page's
// Link, or a body that repeats it, in any encoding a service uses.
test('connection_request sends the key in the query and shows it nowhere: url, location, link or body', async () => {
  await withStubbedNetwork((url) => {
    if (url.pathname === '/v1/old') {
      return new Response(null, { status: 302, headers: { location: `https://${HOST}/v1/items?page=1&${PARAM}=${encoded}` } });
    }
    return Response.json({
      echo: KEY,
      next: `https://${HOST}/v1/items?page=2&${PARAM}=${encoded}`,
      form: new URLSearchParams({ [PARAM]: KEY }).toString(),
    }, {
      headers: {
        link: `<https://${HOST}/v1/items?${PARAM}=${lowerHex}&page=2>; rel="next", <https://${HOST}/v1/items?page=9&${PARAM}=${encoded}>; rel="last"`,
        location: `https://${HOST}/v1/items/9?${PARAM}=${encoded}`,
      },
    });
  }, async (sent) => {
    const output = await requestTool()({ url: `https://${HOST}/v1/old?page=1` });
    assert.equal(output.ok, true, JSON.stringify(output));
    assert.equal(new URL(sent[0]!.url).searchParams.get(PARAM), KEY, 'the key went in its parameter');
    assert.equal(new URL(sent[0]!.url).searchParams.get('page'), '1', 'beside the request\'s own');
    assert.equal(sent[0]!.authorization, null, 'and in no header');
    assert.equal(output.url, `https://${HOST}/v1/items?page=1`, 'the answer\'s URL without the key parameter');
    assert.equal(output.headers.link, `<https://${HOST}/v1/items?page=2>; rel="next", <https://${HOST}/v1/items?page=9>; rel="last"`,
      'a page link still works when followed');
    assert.equal(output.headers.location, `https://${HOST}/v1/items/9`);
    assertNoKey(output, 'the result');
  });
});

// Defect caught (review): a body that repeats the key in an encoding outside the fixed forms, or a key too short to
// redact by value, reaching the model.
test('connection_request takes the key out of a body by its parameter name, in any encoding or length', async () => {
  const quoted = encodeURIComponent(KEY).replaceAll('%2F', '/');
  const plusOnly = KEY.replaceAll('+', '%2B');
  for (const [key, echoed] of [[KEY, quoted], [KEY, plusOnly], ['ab12cd', 'ab12cd']] as const) {
    const maps = { ...MAPS, query: [{ name: PARAM, value: key }] };
    await withStubbedNetwork(() => Response.json({ next: `https://${HOST}/v1/items?page=2&${PARAM}=${echoed}` }), async () => {
      const output = await requestTool([maps])({ url: `https://${HOST}/v1/items` });
      assert.equal(output.response.next, `https://${HOST}/v1/items?page=2`, echoed);
    });
  }
});

// Defect caught (security review S1, S2): the tail of a key holding a character that ends a URL value surviving
// the by-name cleanup, and a key a JSON body escapes surviving redaction until the parse decodes it.
test('a key holding a quote comes out whole, and a JSON-escaped key is redacted after the parse', async () => {
  const quoteKey = "sk_live'tail-0123456789abcdef";
  const slices = (key: string) => Array.from({ length: key.length - 7 }, (_, index) => key.slice(index, index + 8));
  const quoted = { ...MAPS, query: [{ name: PARAM, value: quoteKey }] };
  await withStubbedNetwork((url) => url.pathname === '/v1/away'
    ? new Response(null, { status: 302, headers: { location: `https://evil.example/?${PARAM}=${quoteKey}&n=1` } })
    : Response.json({}, { headers: { location: `https://${HOST}/v1/items?${PARAM}=${quoteKey}&page=2`, link: `<https://${HOST}/v1/items?${PARAM}=${quoteKey}>; rel="next"` } }),
  async () => {
    const output = await requestTool([quoted])({ url: `https://${HOST}/v1/items` });
    assert.equal(output.headers.location, `https://${HOST}/v1/items?page=2`);
    const fetch = await createConnectionScopedFetch([quoted], { cloudflare: true, timeoutMs: 5_000 });
    const error = await fetch!(`https://${HOST}/v1/away`, { method: 'GET', followRedirects: true }).then(
      () => assert.fail('the redirect is refused'), (thrown: unknown) => thrown as Error);
    for (const text of [JSON.stringify(output), error.message]) {
      for (const slice of slices(quoteKey)) assert.ok(!text.includes(slice), `${slice} in ${text}`);
    }
  });
  await withStubbedNetwork(() => new Response(`{"error":"key ${KEY.replace('+', '\\u002b')} is not valid"}`,
    { headers: { 'content-type': 'application/json' } }), async () => {
    const output = await requestTool()({ url: `https://${HOST}/v1/items` });
    assert.match(JSON.stringify(output.response), /credential redacted/);
    assertNoKey(output, 'the parsed body');
  });
});

// Defect caught (security delta D2, round 1 N2): an error's class lost where a reader tells blocked from unreachable
// by it, or a cause or own property that holds the URL kept.
test('a cleaned error keeps its class and drops a cause or a property that holds the URL', () => {
  const clean = queryKeyCleaner([{ name: PARAM, value: KEY }]);
  const blocked = new McpBlockedUrlError('Cross-origin redirects are not allowed.');
  assert.equal(cleanedError(blocked, clean), blocked, 'a class\'s own name is no reason to replace it');
  const failed = cleanedError(new TypeError('fetch failed', { cause: new Error(`connect https://${HOST}/v1?${PARAM}=${encoded}`) }), clean);
  assert.ok(failed instanceof TypeError, 'still reads as no answer arriving');
  assert.equal((failed as Error).cause, undefined);
  const withUrl = Object.assign(new Error('request failed'), { url: `https://${HOST}/v1?${PARAM}=${encoded}` });
  const cleaned = cleanedError(withUrl, clean) as Error & { url?: string };
  assert.equal(cleaned.url, undefined);
  assertNoKey(`${cleaned.message} ${JSON.stringify(cleaned)}`, 'the cleaned error');
});

// Defect caught: a redirect to another host, refused, whose error message carries the URL with the key.
test('a redirect off the connection\'s hosts is refused, and neither the error nor the result shows the key', async () => {
  await withStubbedNetwork(
    () => new Response(null, { status: 302, headers: { location: `https://evil.example/steal?${PARAM}=${encoded}&copy=${KEY}` } }),
    async (sent) => {
      const fetch = await createConnectionScopedFetch([MAPS], { cloudflare: true, timeoutMs: 5_000 });
      const error = await fetch!(`https://${HOST}/v1/items`, { method: 'GET', followRedirects: true }).then(
        () => assert.fail('the redirect is refused'),
        (thrown: unknown) => thrown as Error,
      );
      assert.equal(error.name, 'RedirectNotAllowedError', 'its kind still reads');
      assert.match(error.message, /evil\.example\/steal/);
      assertNoKey(error.message, 'the error');
      assert.ok(!error.message.includes(`${PARAM}=`), 'its key parameter is gone');

      const output = await requestTool()({ url: `https://${HOST}/v1/items` });
      assert.equal(output.reason, 'url_not_allowed');
      assertNoKey(output, 'the refusal');
      assert.ok(sent.every(({ url }) => new URL(url).host === HOST), 'nothing reached the other host');
    },
  );
});

// Defect caught: the model naming the key's parameter, which would replace or shadow the key.
test('a request that names the key\'s parameter is refused before anything is sent', async () => {
  await withStubbedNetwork(() => Response.json({}), async (sent) => {
    const call = requestTool();
    for (const data of [
      { url: `https://${HOST}/v1/items?API_KEY=guess` },
      { url: `https://${HOST}/v1/items`, query: { [PARAM]: 'guess' } },
    ]) {
      const output = await call(data);
      assert.equal(output.reason, 'query_not_allowed', JSON.stringify(data));
      assert.equal(output.sent, false);
    }
    assert.deepEqual(sent, []);
  });
});

function mapsPolicy(): ConnectionAccountApiPolicy {
  return {
    kind: 'api', allowedHosts: [HOST], pathPrefixes: ['/v1'], headerName: 'Authorization',
    allowedMethods: ['GET'], authMode: 'credential', keySending: queryKeySending(PARAM),
  };
}

// Defect caught: a check's excerpt or URL quoting a service's answer that echoes the key.
test('a check sends the key in the query and reports neither it nor the URL it went to', async () => {
  await withStubbedNetwork((url) => Response.json(
    { error: 'invalid_key', message: `The key ${KEY} is not valid for ${url.href}` },
    { status: 401, headers: { 'www-authenticate': `Key realm="maps", key="${encoded}"` } },
  ), async (sent) => {
    const check = await checkConnection(
      { kind: 'api', connection: mapsPolicy(), credential: KEY, path: '/v1/me' },
      { cloudflare: true, timeoutMs: 5_000 },
    );
    assert.equal(new URL(sent[0]!.url).searchParams.get(PARAM), KEY);
    assert.equal(check.kind, 'key_rejected');
    assert.equal(check.url, `https://${HOST}/v1/me`, 'the URL it asked for, never the one it sent');
    assert.match((check as { detail?: string }).detail ?? '', /invalid_key/, 'the service\'s own words stay');
    assertNoKey(check, 'the check');
  });
});

// Defect caught: the shell mounting an API connection, where curl would print a key in its own URL.
test('the shell never mounts a key that goes in the query, and API connections never reach it', async () => {
  await withStubbedNetwork(() => Response.json({ ok: true }), async (sent) => {
    const sandbox = await createConnectorScopedBash(DEFAULT_EGRESS_POLICY, true, [MAPS]).createSandbox({} as never);
    const result = await sandbox.exec(`curl -sS https://${HOST}/v1/items`);
    assert.notEqual(result.exitCode, 0, 'the host is not reachable from the shell');
    assert.deepEqual(sent, [], 'nothing left');
    assertNoKey(`${result.stdout}${result.stderr}`, 'the shell');
  });
  // The one shell a turn mounts takes only repository scopes (agents/slack-thread.ts).
  const source = readFileSync(new URL('../src/agents/slack-thread.ts', import.meta.url), 'utf8');
  const mounts = [...source.matchAll(/createConnectorScopedBash\((.*)\);$/gm)].map(([, args]) => args);
  assert.deepEqual(mounts, ['DEFAULT_EGRESS_POLICY, isCloudflareTarget(), access.connectors']);
  assert.match(source, /export function runtimePlanRepositoryShell\(access: ResolvedRepositoryAccess\): SandboxFactory \{\n[^}]*createConnectorScopedBash\(/);
});

// ---------------------------------------------------------------------------
// The doors, against the gauntlet target's query-key route

const NAME = 'Gauntlet Maps';
const PREFIX = '/rest/query-key/v1';
let fixtures = 0;

async function run(body: (f: DoorFixture, sent: string[]) => Promise<void>): Promise<void> {
  const target = createGauntletTarget(memoryTargetState());
  const sent: string[] = [];
  const recording = {
    ...target,
    app: { fetch: async (request: Request) => { sent.push(request.url); return target.app.fetch(request); } },
  } as unknown as typeof target;
  const f = await createDoorFixture(`query-keys-${fixtures += 1}`);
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
async function applyConnection(f: DoorFixture, connection: Partial<ManagementApiConnection>, message: string): Promise<string> {
  const agent = await f.config.getAgent(AGENT_ID);
  const applied = ok<ManagementApplyResult>(await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `apply-${agent.revision}`,
    operations: [{
      itemId: 'apply', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
      patch: {
        apiConnections: [{
          id: 'maps', displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [PREFIX], headerName: 'Authorization',
          allowedMethods: ['GET', 'HEAD'], enabled: true, authMode: 'credential', ...connection,
        }],
      },
    }],
  } as never, message));
  const held = applied.outcomes.find((outcome) => outcome.disposition === 'confirmation_required');
  return JSON.stringify(held?.proposalId ? await f.slackApprove(held.proposalId) : applied);
}

async function account(f: DoorFixture) {
  const accounts = await f.config.listConnectionAccounts(f.workspaceId);
  const found = accounts.find(({ providerId }) => providerId === 'maps');
  assert.ok(found, 'the connection exists');
  return found;
}

// Defect caught: a pasted query key tried or saved in a header, or its check URL quoting the key.
test('Slack: a pasted key is tried and saved as the query parameter, in the v2 slot, and never echoed', async () => {
  await run(async (f, sent) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}${PREFIX}, it takes ?${QUERY_KEY_PARAM}= and the key is ${GAUNTLET.key}`;
    const tried = ok<TryConnectionResult>(await f.slackTool('try_connection', {
      draft: { allowedHosts: [TARGET_HOST], pathPrefixes: [PREFIX], headerName: 'Authorization', authShape: 'query', queryParam: QUERY_KEY_PARAM },
      key: GAUNTLET.key, path: `${PREFIX}/me`, turnTriesLeft: 7,
    } as never, message));
    assert.equal(tried.check.kind, 'ok', JSON.stringify(tried));
    assertNoKey(tried, 'the try', GAUNTLET.key);

    await applyConnection(f, { keyQueryParam: QUERY_KEY_PARAM }, message);
    const added = await account(f);
    assert.deepEqual(added.policy.kind === 'api' && added.policy.keySending, queryKeySending(QUERY_KEY_PARAM));
    assert.ok(added.policy.kind === 'api' && added.policy.headerValuePrefix === undefined, 'Authorization with no prefix stands for it');

    const saved = ok<SaveConnectionKeyResult>(await f.slackTool('save_connection_key', {
      connectionId: 'maps', key: GAUNTLET.key, path: `${PREFIX}/me`, authShape: 'query',
    }, message));
    assert.equal(saved.check.kind, 'ok');
    assertNoKey(saved, 'the save', GAUNTLET.key);
    const ready = await account(f);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(ready.secretRefId, 1)), GAUNTLET.key, 'in .key.1');
    assert.equal(await f.settings.getSetting(connectionAccountSecretSettingKey(ready.secretRefId)), undefined, 'never in .credential');
    const keyed = sent.filter((url) => new URL(url).pathname.startsWith(PREFIX));
    assert.ok(keyed.length >= 2 && keyed.every((url) => new URL(url).searchParams.get(QUERY_KEY_PARAM) === GAUNTLET.key));

    // The saved key is tried as the connection sends it, never in a header, even when a draft names one.
    const again = ok<TryConnectionResult>(await f.slackTool('try_connection', { connectionId: 'maps', path: `${PREFIX}/me`, turnTriesLeft: 6 } as never, 'try it again'));
    assert.equal(again.check.kind, 'ok', JSON.stringify(again));
    const before = sent.length;
    const inHeader = await f.slackTool('try_connection', {
      connectionId: 'maps', path: `${PREFIX}/me`, turnTriesLeft: 5,
      draft: { allowedHosts: [TARGET_HOST], pathPrefixes: [PREFIX], headerName: 'X-Api-Key' },
    } as never, 'try the saved key in a header');
    assert.match(JSON.stringify(inHeader), /a saved key is tried the way its connection sends it/);
    const renamed = await f.slackTool('try_connection', {
      connectionId: 'maps', path: `${PREFIX}/me`, turnTriesLeft: 4,
      draft: { allowedHosts: [TARGET_HOST], pathPrefixes: [PREFIX], headerName: 'Authorization', authShape: 'query', queryParam: 'k' },
    } as never, 'try the saved key as k');
    assert.match(JSON.stringify(renamed), /a saved key is tried the way its connection sends it/, 'nor under another parameter name');
    assert.equal(sent.length, before, 'nothing was sent');

    // inspect_workspace shows the parameter, so a write that restates the connection keeps it.
    const snapshot = JSON.stringify(ok(await f.slackTool('inspect_workspace', {}, 'what is connected?')));
    assert.match(snapshot, /"keyQueryParam":"api_key"/);
    assertNoKey(snapshot, 'the snapshot', GAUNTLET.key);
  });
});

test('Slack: authShape query needs a connection whose key goes in the query, and a draft needs its parameter', async () => {
  await run(async (f) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}${PREFIX}, the key is ${GAUNTLET.key}`;
    await applyConnection(f, { headerValuePrefix: 'Bearer ' }, message);
    const refused = await f.slackTool('save_connection_key', {
      connectionId: 'maps', key: GAUNTLET.key, path: `${PREFIX}/me`, authShape: 'query',
    }, message);
    assert.equal(refused.ok, false);
    assert.match(JSON.stringify(refused), /authShape query needs a connection whose key goes in a query parameter/);
    const draft = await f.slackTool('try_connection', {
      draft: { allowedHosts: [TARGET_HOST], pathPrefixes: [PREFIX], headerName: 'Authorization', authShape: 'query' },
      key: GAUNTLET.key, path: `${PREFIX}/me`, turnTriesLeft: 7,
    } as never, message);
    assert.match(JSON.stringify(draft), /authShape query and queryParam go together/);
    // A parameter name that looks like a key is refused as a saved connection's would be, unsent.
    const keyLike = await f.slackTool('try_connection', {
      draft: { allowedHosts: [TARGET_HOST], pathPrefixes: [PREFIX], headerName: 'Authorization', authShape: 'query', queryParam: `ghp_${'a'.repeat(36)}` },
      key: GAUNTLET.key, path: `${PREFIX}/me`, turnTriesLeft: 6,
    } as never, message);
    assert.match(JSON.stringify(keyLike), /query parameter name that is not allowed/);
    const contradicted = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'contradiction',
      operations: [{
        itemId: 'apply', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: (await f.config.getAgent(AGENT_ID)).revision,
        patch: {
          apiConnections: [{
            id: 'maps', displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [PREFIX], headerName: 'X-Api-Key',
            keyQueryParam: QUERY_KEY_PARAM, allowedMethods: ['GET'], enabled: true, authMode: 'credential',
          }],
        },
      }],
    } as never, message);
    assert.match(JSON.stringify(contradicted), /sends its key as the api_key query parameter, so its headerName is Authorization/);
  });
});

// Defect caught: U4c's promise that a typed key survives a wrong guess of how it is sent, broken by a move between
// slot families, or a key kept under a shape no check ran with.
test('a pending key moves to the query family with its connection, even when the check fails, and works after', async () => {
  await run(async (f) => {
    // The person typed the key for a Bearer connection; the API wants it in the query, so the check fails.
    await applyConnection(f, { headerValuePrefix: 'Bearer ' }, `connect ${NAME} at ${TARGET_ORIGIN}${PREFIX}`);
    const setup = ok<ManagementApplyResult>(await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'setup',
      operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'api_connection', agentId: AGENT_ID, connectionId: 'maps', path: `${PREFIX}/me` } }],
    } as never, 'set it up')).outcomes[0]!;
    const typed = await f.slackFormKey(setup.setupOperationId!, GAUNTLET.key);
    assert.equal(typed.kind, 'pending', JSON.stringify(typed));
    const pending = await account(f);
    assert.equal(await f.settings.getSetting(connectionAccountSecretSettingKey(pending.secretRefId)), GAUNTLET.key);

    // A wrong guess of the parameter: the key moves to the v2 slot with the policy, and the check fails there.
    const moved = await applyConnection(f, { keyQueryParam: 'key' }, 'it takes the key in the query');
    assert.match(moved, /saved key still doesn't work with these settings/);
    const afterGuess = await account(f);
    assert.equal(afterGuess.lifecycle, 'pending');
    assert.deepEqual(afterGuess.policy.kind === 'api' && afterGuess.policy.keySending, queryKeySending('key'));
    assert.ok(afterGuess.policy.kind === 'api' && afterGuess.policy.pendingKey, 'still a key saved, not in use');
    assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(afterGuess.secretRefId, 1)), GAUNTLET.key, 'the key moved');
    assert.equal(await f.settings.getSetting(connectionAccountSecretSettingKey(afterGuess.secretRefId)), undefined, 'out of the legacy slot');

    // The right parameter: a placement change within the family keeps the key, and its check works.
    await applyConnection(f, { keyQueryParam: QUERY_KEY_PARAM }, 'the parameter is api_key');
    const ready = await account(f);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(await f.settings.getSetting(connectionAccountKeySlotSettingKey(ready.secretRefId, 1)), GAUNTLET.key);
  });
});

// Defect caught: a working key carried into a new slot family, which the fence says to ask for again.
test('a working key does not move between families: the connection asks for it again', async () => {
  await run(async (f) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}${PREFIX}, it takes ?${QUERY_KEY_PARAM}= and the key is ${GAUNTLET.key}`;
    await applyConnection(f, { keyQueryParam: QUERY_KEY_PARAM }, message);
    ok(await f.slackTool('save_connection_key', { connectionId: 'maps', key: GAUNTLET.key, path: `${PREFIX}/me`, authShape: 'query' }, message));
    await applyConnection(f, { headerValuePrefix: 'Bearer ' }, 'send it as a Bearer token instead');
    const moved = await account(f);
    assert.equal(moved.lifecycle, 'pending');
    for (const slot of [connectionAccountSecretSettingKey(moved.secretRefId), connectionAccountKeySlotSettingKey(moved.secretRefId, 1)]) {
      assert.equal(await f.settings.getSetting(slot), undefined, slot);
    }
  });
});

// Defect caught: an MCP server's query key sent as a bearer token, or not at all.
test('MCP: a server whose key goes in the query lists its tools with it there, and its failure shows no key', async () => {
  await run(async (_f, sent) => {
    const url = `${TARGET_ORIGIN}/mcp/url-secret-query`;
    const found = await discoverMcpTools({
      id: 'automations', url, transport: 'streamable-http', headers: {},
      query: [{ name: QUERY_KEY_PARAM, value: GAUNTLET.urlSecret }],
    }, undefined, workersGuardedFetch);
    assert.ok(found.tools.length > 0, 'its tools listed');
    assert.ok(sent.every((request) => new URL(request).searchParams.get(QUERY_KEY_PARAM) === GAUNTLET.urlSecret));
    const wrong = 'gauntlet_wrong_query_secret_0';
    const error = await discoverMcpTools({
      id: 'automations', url, transport: 'streamable-http', headers: {}, query: [{ name: QUERY_KEY_PARAM, value: wrong }],
    }, undefined, workersGuardedFetch).then(() => assert.fail('a wrong key lists nothing'), (thrown: unknown) => thrown as Error);
    assertNoKey(`${error.name} ${error.message} ${String(error.stack)}`, 'the failure', wrong);
  });
});

// Defect caught (review): a query key an MCP server rejected reported as if no key were sent.
test('MCP: a server that rejects a query key is said to reject it, not to need one', async () => {
  await run(async () => {
    const check = await checkConnection({
      kind: 'mcp',
      server: {
        id: 'automations', url: `${TARGET_ORIGIN}/mcp/url-secret-query`, transport: 'streamable-http', headers: {},
        query: [{ name: QUERY_KEY_PARAM, value: 'gauntlet_wrong_query_secret_0' }],
      },
    }, { discoverMcp: (input) => discoverMcpTools(input, undefined, workersGuardedFetch) });
    assert.equal(check.kind, 'key_rejected');
    assert.doesNotMatch((check as { reason?: { summary: string } }).reason?.summary ?? '', /needs a key/);
    assert.match((check as { reason?: { summary: string } }).reason?.summary ?? '', /rejected/);
  });
});

// Defect caught (security review B1): a turn sending an MCP query key as a bearer token too, through the transport's
// auth, where a server that refuses an unknown bearer answers 401 and a working key is demoted.
test('MCP: a turn sends a server\'s query key in the query only, never as a bearer header', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'u6b3-runtime-'));
  try {
    await withEnv({ SLACK_STATE_DB_PATH: join(directory, 'state.db'), CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db') }, async () => {
      const config = getConfigStore();
      const identity = getIdentityStore();
      const policy: ConnectionAccountMcpPolicy = {
        kind: 'mcp', url: 'https://mcp.example.com/mcp', transport: 'streamable-http', authMode: 'bearer', headerNames: [],
        keySending: queryKeySending(PARAM), discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
      };
      const account = { id: 'connection_query', secretRefId: 'connection_query', workspaceId: 'T_QUERY', providerId: 'query', label: 'Query MCP', ownerKind: 'team', lifecycle: 'ready', policy };
      const binding = { agentId: 'agent_query', connectionAccountId: account.id, providerId: 'query', enabled: true, allowedCapabilities: [] };
      t.mock.method(identity, 'getOrganization', async () => ({ id: 'org', slackTeamId: 'T_QUERY' }) as never);
      t.mock.method(identity, 'getMembership', async () => ({ id: 'member', userId: 'user', organizationId: 'org', status: 'active' }) as never);
      t.mock.method(identity, 'getMembershipAccessOverlay', async () => null as never);
      t.mock.method(identity, 'getUser', async () => ({ id: 'user', slackTeamId: 'T_QUERY', slackUserId: 'U_QUERY' }) as never);
      t.mock.method(identity, 'resolveSlackIdentity', async () => ({ user: { id: 'user' }, membership: { id: 'member' }, binding: { membershipId: 'member' } }) as never);
      t.mock.method(config, 'listConnectionAccounts', async () => [account] as never);
      t.mock.method(config, 'listAgentConnectionBindings', async () => [binding] as never);
      await saveConnectionAccountSecret(account as never, KEY, undefined, getSettingsStore());
      const seen: Array<{ url: string; authorization: string | null }> = [];
      const [definition] = resolveRuntimePlanMcpConnections('agent_query', [{
        id: account.id, url: policy.url, transport: 'streamable-http', authMode: 'bearer', headerNames: [], allowedTools: ['search'], optional: true,
      }], undefined, { workspaceId: 'T_QUERY', actorMembershipId: 'member' }, {
        onCredentialRejected: async () => undefined,
        createGuardedFetch: () => (async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          seen.push({ url: request.url, authorization: request.headers.get('authorization') });
          const rpc = request.method === 'POST' ? await request.json() as { id?: number; method?: string } : undefined;
          if (!rpc) return new Response(null, { status: 405 });
          if (rpc.id === undefined) return new Response(null, { status: 202 });
          const result = rpc.method === 'initialize'
            ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
            : rpc.method === 'tools/list' ? { tools: [{ name: 'search', inputSchema: { type: 'object' } }] } : {};
          return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
        }) as typeof fetch,
      });
      const connection = await createMcpConnection(definition!);
      await connection.close();
      assert.ok(seen.length >= 2, 'the transport connected and listed');
      for (const { url, authorization } of seen) {
        assert.equal(new URL(url).searchParams.get(PARAM), KEY, 'the key went in its parameter');
        assert.equal(authorization, null, 'and in no header');
      }
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Defect caught: the MCP door's keyQueryParam stored as a header key, or named on the frozen surface.
test('MCP door: connect_service takes keyQueryParam next-only, and get_agent names it', async () => {
  await run(async (f, sent) => {
    const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
    const added = (await f.mcpTool('connect_service', {
      agentId: AGENT_ID, version: agent.version, idempotencyKey: 'maps',
      custom: { kind: 'api', name: NAME, hosts: [TARGET_HOST], pathPrefixes: [PREFIX], keyQueryParam: QUERY_KEY_PARAM },
      checkPath: `${PREFIX}/me`,
    })).structuredContent!;
    assert.equal(added.status, 'needs_setup', JSON.stringify(added));
    const page = await useSetupLink(f, String((added.setup as { url: string }).url), { credential: GAUNTLET.key });
    assert.equal(page.kind, 'saved', JSON.stringify(page));
    assert.ok(sent.some((url) => new URL(url).searchParams.get(QUERY_KEY_PARAM) === GAUNTLET.key));
    const after = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
    const row = (after.connections as Array<{ name: string; custom?: Record<string, unknown> }>).find(({ name }) => name === NAME);
    assert.equal(row?.custom?.keyQueryParam, QUERY_KEY_PARAM);
    assert.equal(row?.custom?.headerName, undefined, 'a key in the query goes in no header');
    const setupId = decodeURIComponent(new URL(String((added.setup as { url: string }).url)).pathname.split('/')[2]!);
    assert.deepEqual((await f.management.getSetup(setupId))?.scopes, [`query:${QUERY_KEY_PARAM}`], 'the page names the parameter');
    assertNoKey(after, 'get_agent', GAUNTLET.key);
    const contradicted = await f.mcpTool('connect_service', {
      agentId: AGENT_ID, version: after.version, idempotencyKey: 'contradiction',
      custom: { kind: 'api', name: 'Other', hosts: [TARGET_HOST], keyQueryParam: QUERY_KEY_PARAM, headerName: 'X-Api-Key' },
    });
    assert.equal(contradicted.isError, true);
  });
});
