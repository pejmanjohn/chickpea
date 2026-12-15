import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bash, createReadTool, type FlueEventContext, type FlueObservation, type Sandbox } from '@flue/runtime';
import { Bash, InMemoryFs } from 'just-bash';
import * as v from 'valibot';

import { runtimePlanAllowsConnectionRequests } from '../src/agents/slack-thread.ts';
import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from '../src/agents/names.ts';
import { toolActivityStatus } from '../src/activity/status.ts';
import { connectorSkillsForConnections } from '../src/config/connector-skills.ts';
import type { ResolvedApiConnection } from '../src/config/egress.ts';
import { buildConnectionAccess, type ConnectionAccess } from '../src/connections/access.ts';
import {
  CONNECTION_REQUEST_TOOL_NAME,
  createConnectionRequestTool,
  MAX_CONNECTION_REQUEST_BODY_BYTES,
  MAX_CONNECTION_RESPONSE_BYTES,
  MAX_CONNECTION_RESPONSE_CHARS,
  MAX_SAVED_RESPONSE_CHARS,
  MAX_SAVED_RESPONSES_CHARS,
  planConnectionSendsSavedKey,
  type ConnectionRequestLogEvent,
} from '../src/connections/request-tool.ts';
import {
  memoryToolPolicyInterceptor,
  observeMemoryToolPolicy,
  serializeCurrentRequestEnvelope,
} from '../src/memory/tool-policy.ts';

const TOKEN = 'asana-secret-token-0123456789';
const OTHER_TOKEN = 'second-asana-token-9876543210';

function asana(overrides: Partial<ResolvedApiConnection> = {}): ResolvedApiConnection {
  return {
    allowedHosts: ['app.asana.com'],
    pathPrefixes: ['/api/1.0'],
    headerName: 'Authorization',
    headerValue: `Bearer ${TOKEN}`,
    allowedMethods: ['GET', 'POST', 'PUT'],
    ...overrides,
  };
}

const GAMMA: ResolvedApiConnection = {
  allowedHosts: ['public-api.gamma.app'],
  pathPrefixes: ['/v1.0'],
  headerName: 'X-API-KEY',
  headerValue: 'sk-gamma-secret-value',
  allowedMethods: ['GET', 'POST'],
};

type Entry = { id: string; displayName: string; connectors: ResolvedApiConnection[] };

function access(entries: Entry[]): ConnectionAccess {
  return buildConnectionAccess(
    entries.map(({ id, displayName, connectors }) => ({
      policy: { id, displayName, headerName: connectors[0]!.headerName },
      connectors,
    })),
    { cloudflare: true, timeoutMs: 60_000 },
  );
}

const ASANA_ENTRY: Entry = { id: 'conn_asana', displayName: 'Asana', connectors: [asana()] };

interface CapturedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

/** Stub the platform fetch: DoH answers a public address, every other request is captured. */
async function withStubbedNetwork<T>(
  respond: (request: CapturedRequest) => Response,
  run: (requests: CapturedRequest[]) => Promise<T>,
): Promise<T> {
  const previous = globalThis.fetch;
  const requests: CapturedRequest[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://cloudflare-dns.com/dns-query')) {
      const type = new URL(url).searchParams.get('type');
      return Response.json({ Status: 0, Answer: type === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
    }
    const body = init?.body === undefined || init.body === null
      ? undefined
      : new TextDecoder().decode(new Uint8Array(await new Response(init.body).arrayBuffer()));
    const request = { url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body };
    requests.push(request);
    return respond(request);
  }) as typeof fetch;
  try {
    return await run(requests);
  } finally {
    globalThis.fetch = previous;
  }
}

function requestTool(
  entries: Entry[] | (() => Promise<ConnectionAccess>),
  logs: ConnectionRequestLogEvent[] = [],
  onCredentialRejected?: (connectionId: string) => Promise<string | undefined>,
  sandbox?: Sandbox,
) {
  const tool = createConnectionRequestTool({
    agentId: 'agent_support',
    resolveAccess: typeof entries === 'function' ? entries : async () => access(entries),
    log: (event) => logs.push(event),
    ...(onCredentialRejected ? { onCredentialRejected } : {}),
  });
  let calls = 0;
  return async (data: Record<string, unknown>): Promise<any> => {
    const parsed = v.parse(tool.input as v.GenericSchema, data);
    const result = await (tool.run as (context: unknown) => Promise<{ output: unknown }>)({
      data: parsed,
      toolCallId: `call_${++calls}`,
      log: { info() {}, warn() {}, error() {} },
      // Flue's harness throws for a sandbox the agent never declared.
      harness: { get sandbox() { if (!sandbox) throw new Error('no sandbox'); return sandbox; } },
    });
    return JSON.parse(JSON.stringify(result.output));
  };
}

/** A sandbox as a runtime plan's turn gets one: just-bash over an empty in-memory filesystem. */
async function turnSandbox(): Promise<Sandbox> {
  return await bash(() => new Bash({ fs: new InMemoryFs() })).createSandbox!({ id: 'connection-request' } as never) as Sandbox;
}

/** Run inside a managed submission whose model input has (or lacks) the current-request envelope. */
async function inSubmission<T>(withEnvelope: boolean, run: () => Promise<T>): Promise<T> {
  const context = { agentName: CHICKPEA_SLACK_AGENT_NAME, submissionId: 'connection-request' };
  return memoryToolPolicyInterceptor(
    { type: 'agent', operationId: 'connection-request', operationKind: 'prompt' },
    context as never,
    async () => {
      observeMemoryToolPolicy({
        type: 'turn_request', purpose: 'agent', request: {
          input: {
            messages: [{
              role: 'user',
              content: withEnvelope ? serializeCurrentRequestEnvelope('File it in Asana', false) : 'File it in Asana',
            }],
          },
        },
      } as unknown as FlueObservation, context as unknown as FlueEventContext);
      return run();
    },
  );
}

test('a GET through the connection injects its credential and returns parsed JSON', async () => {
  const logs: ConnectionRequestLogEvent[] = [];
  const run = requestTool([ASANA_ENTRY], logs);
  await withStubbedNetwork(
    () => Response.json(
      { data: { gid: '1', name: 'Me', echoed: `Bearer ${TOKEN}` } },
      { headers: { 'x-ratelimit-remaining': '99', 'set-cookie': 'session=abc', server: 'asana' } },
    ),
    async (requests) => {
      const output = await run({
        url: 'https://app.asana.com/api/1.0/users/me',
        query: { opt_fields: 'name,email', tag: ['a', 'b'] },
      });
      assert.equal(requests.length, 1);
      const [request] = requests;
      assert.equal(request!.url, 'https://app.asana.com/api/1.0/users/me?opt_fields=name%2Cemail&tag=a&tag=b');
      assert.equal(request!.method, 'GET');
      assert.equal(request!.headers.get('authorization'), `Bearer ${TOKEN}`);
      assert.equal(request!.headers.get('accept'), 'application/json');
      assert.equal(output.ok, true);
      assert.equal(output.status, 200);
      assert.equal(output.connection, 'conn_asana');
      assert.equal(output.displayName, 'Asana');
      assert.equal(output.response.data.name, 'Me');
      assert.deepEqual(Object.keys(output.headers).sort(), ['content-type', 'x-ratelimit-remaining']);
      assert.doesNotMatch(JSON.stringify(output), new RegExp(TOKEN));
      assert.equal(logs.length, 1);
      assert.deepEqual(
        { ...logs[0], durationMs: 0 },
        {
          agentId: 'agent_support', connectionId: 'conn_asana', method: 'GET', host: 'app.asana.com',
          pathname: '/api/1.0/users/me', status: 200, durationMs: 0, responseBytes: logs[0]!.responseBytes, truncated: false,
        },
      );
      assert.doesNotMatch(JSON.stringify(logs), /opt_fields|secret/);
    },
  );
});

test('a JSON write sends its body with the content type and requires the current-request envelope', async () => {
  const run = requestTool([ASANA_ENTRY]);
  await withStubbedNetwork(() => Response.json({ data: { gid: '9' } }, { status: 201 }), async (requests) => {
    const created = await inSubmission(true, () => run({
      method: 'POST',
      url: 'https://app.asana.com/api/1.0/tasks',
      json: { data: { name: 'Bug', projects: ['123'] } },
    }));
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.status, 201);
    assert.equal(requests[0]!.headers.get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(requests[0]!.body!), { data: { name: 'Bug', projects: ['123'] } });

    const refused = await inSubmission(false, () => run({
      method: 'PUT', url: 'https://app.asana.com/api/1.0/tasks/9', json: { data: { completed: true } },
    }));
    assert.equal(refused.reason, 'write_not_allowed');
    assert.equal(refused.sent, false);
    const read = await inSubmission(false, () => run({ url: 'https://app.asana.com/api/1.0/tasks/9' }));
    assert.equal(read.ok, true, 'reads need no envelope');
    assert.equal(requests.length, 2);
  });
});

test('URLs, methods, headers, and bodies the connection does not allow are refused before any request', async () => {
  const run = requestTool([ASANA_ENTRY]);
  await withStubbedNetwork(() => Response.json({}), async (requests) => {
    const cases: [Record<string, unknown>, string][] = [
      [{ url: 'https://evil.example/api/1.0/users/me' }, 'url_not_allowed'],
      [{ url: 'https://app.asana.com/api/10/users/me' }, 'url_not_allowed'],
      [{ url: 'https://app.asana.com/api/1.0x/users/me' }, 'url_not_allowed'],
      [{ url: 'http://app.asana.com/api/1.0/users/me' }, 'url_not_allowed'],
      [{ url: 'https://user:pw@app.asana.com/api/1.0/users/me' }, 'url_not_allowed'],
      [{ url: '/api/1.0/users/me' }, 'url_not_allowed'],
      [{ url: 'https://app.asana.com/api/1.0/tasks/1', method: 'DELETE' }, 'method_not_allowed'],
      [{ url: 'https://app.asana.com/api/1.0/users/me', headers: { Authorization: 'Bearer mine' } }, 'headers_not_allowed'],
      [{ url: 'https://app.asana.com/api/1.0/users/me', headers: { cookie: 'a=b' } }, 'headers_not_allowed'],
      [{ url: 'https://app.asana.com/api/1.0/users/me', body: 'x' }, 'body_not_allowed'],
      [{ url: 'https://app.asana.com/api/1.0/tasks', method: 'POST', body: 'x'.repeat(MAX_CONNECTION_REQUEST_BODY_BYTES + 1) }, 'body_too_large'],
      [{ url: 'https://app.asana.com/api/1.0/users/me', connection: 'conn_missing' }, 'no_connection'],
    ];
    for (const [input, reason] of cases) {
      const output = await run(input);
      assert.equal(output.reason, reason, JSON.stringify(input));
      assert.equal(output.sent, false);
    }
    assert.equal(requests.length, 0);
    assert.throws(() => v.parse(
      createConnectionRequestTool({ agentId: 'a', resolveAccess: async () => access([]) }).input as v.GenericSchema,
      { url: 'https://app.asana.com/api/1.0/tasks', json: {}, body: 'x' },
    ));
  });
});

test('a custom header shape injects its own header and refuses the same header from the request', async () => {
  const run = requestTool([{ id: 'conn_gamma', displayName: 'Gamma', connectors: [GAMMA] }]);
  await withStubbedNetwork(() => Response.json({ id: 'gen_1' }), async (requests) => {
    const ok = await run({ url: 'https://public-api.gamma.app/v1.0/generations/gen_1', headers: { 'X-Trace': 't1' } });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(requests[0]!.headers.get('x-api-key'), 'sk-gamma-secret-value');
    assert.equal(requests[0]!.headers.get('authorization'), null);
    assert.equal(requests[0]!.headers.get('x-trace'), 't1');
    const refused = await run({ url: 'https://public-api.gamma.app/v1.0/generations', headers: { 'x-api-key': 'mine' } });
    assert.equal(refused.reason, 'headers_not_allowed');
    assert.equal(requests.length, 1);
  });
});

test('two connections on one host: the chosen one sends with its own credential, and omission is ambiguous', async () => {
  const second: Entry = { id: 'conn_asana_2', displayName: 'Asana (Marketing)', connectors: [asana({ headerValue: `Bearer ${OTHER_TOKEN}` })] };
  const run = requestTool([ASANA_ENTRY, second]);
  await withStubbedNetwork(() => Response.json({ data: {} }), async (requests) => {
    const ambiguous = await run({ url: 'https://app.asana.com/api/1.0/users/me' });
    assert.equal(ambiguous.reason, 'ambiguous_connection');
    assert.deepEqual(ambiguous.connections.map(({ id }: { id: string }) => id), ['conn_asana', 'conn_asana_2']);
    const chosen = await run({ url: 'https://app.asana.com/api/1.0/users/me', connection: 'conn_asana_2' });
    assert.equal(chosen.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.headers.get('authorization'), `Bearer ${OTHER_TOKEN}`);
  });
});

test('a connection revoked, disabled, or narrowed mid-turn is refused on the next call', async () => {
  let authorized = true;
  let entries: Entry[] = [{ ...ASANA_ENTRY, connectors: [asana({ authorize: async () => authorized })] }];
  const run = requestTool(async () => access(entries));
  await withStubbedNetwork(() => Response.json({ data: {} }), async (requests) => {
    assert.equal((await run({ url: 'https://app.asana.com/api/1.0/users/me' })).ok, true);
    authorized = false;
    assert.equal((await run({ url: 'https://app.asana.com/api/1.0/users/me' })).reason, 'url_not_allowed');
    entries = [{ ...ASANA_ENTRY, connectors: [asana({ allowedMethods: ['GET'] })] }];
    assert.equal((await inSubmission(true, () => run({
      method: 'POST', url: 'https://app.asana.com/api/1.0/tasks', json: {},
    }))).reason, 'method_not_allowed');
    entries = [];
    assert.equal((await run({ url: 'https://app.asana.com/api/1.0/users/me' })).reason, 'no_connection');
    assert.equal(requests.length, 1);
  });
});

test('reads follow redirects only within the scope; a write reports a redirect instead of following it', async () => {
  const run = requestTool([ASANA_ENTRY]);
  await withStubbedNetwork((request) => {
    if (request.url.endsWith('/moved')) return new Response(null, { status: 302, headers: { location: 'https://app.asana.com/api/1.0/users/me' } });
    if (request.url.endsWith('/offsite')) return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
    return Response.json({ data: { gid: '1' } });
  }, async (requests) => {
    const followed = await run({ url: 'https://app.asana.com/api/1.0/moved' });
    assert.equal(followed.ok, true, JSON.stringify(followed));
    assert.equal(requests.length, 2);
    const offsite = await run({ url: 'https://app.asana.com/api/1.0/offsite' });
    assert.equal(offsite.reason, 'url_not_allowed');
    assert.ok(requests.every(({ url }) => !url.startsWith('https://evil.example')));
    const write = await inSubmission(true, () => run({ method: 'POST', url: 'https://app.asana.com/api/1.0/moved', json: {} }));
    assert.equal(write.ok, false);
    assert.equal(write.status, 302);
    assert.match(write.note, /does not follow redirects for writes/);
    assert.equal(requests.at(-1)!.url, 'https://app.asana.com/api/1.0/moved');
  });
});

test('responses are bounded, redacted, and summarized when binary', async () => {
  const run = requestTool([ASANA_ENTRY]);
  const long = 'x'.repeat(MAX_CONNECTION_RESPONSE_CHARS + 10);
  await withStubbedNetwork((request) => {
    if (request.url.includes('/long')) return Response.json({ data: long });
    if (request.url.includes('/text')) return new Response(`token Bearer ${TOKEN} here`, { headers: { 'content-type': 'text/plain' } });
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'content-type': 'image/png' } });
  }, async () => {
    const truncated = await run({ url: 'https://app.asana.com/api/1.0/long' });
    assert.equal(truncated.responseTruncated, true);
    assert.equal(typeof truncated.response, 'string');
    assert.equal(truncated.response.length, MAX_CONNECTION_RESPONSE_CHARS);
    const whole = JSON.stringify({ data: long }).length;
    assert.equal(truncated.responseChars, whole);
    // No sandbox here, so nothing is saved, and the hint says to ask for less.
    assert.equal(truncated.savedTo, undefined);
    assert.equal(
      truncated.hint,
      `Cut: this is only the first 48,000 of ${whole.toLocaleString('en-US')} characters, so don't answer as if it were all of it. ` +
        'Chickpea didn\'t keep the rest. Ask the service for less, such as fewer records per page or fewer fields, and follow its next-page cursor or link to read it all.',
    );
    const text = await run({ url: 'https://app.asana.com/api/1.0/text' });
    assert.doesNotMatch(text.response, new RegExp(TOKEN));
    const binary = await run({ url: 'https://app.asana.com/api/1.0/file.png' });
    assert.deepEqual(
      { binary: binary.binary, byteLength: binary.byteLength, contentType: binary.contentType, response: binary.response },
      { binary: true, byteLength: 4, contentType: 'image/png', response: undefined },
    );
  });
});

/** A list a service pages, about 5,000 characters a record: 50 of them is about 250,000 characters. */
function chats(count: number) {
  return {
    chats: Array.from({ length: count }, (_, index) => ({ id: `chat_${index + 1}`, topic: `Topic ${index + 1}`, transcript: `line ${index + 1} `.repeat(500) })),
    next_cursor: 'page_2',
  };
}

test('a cut response says how much the Agent got, and saves the whole of it for the Agent to read in order', async () => {
  const sandbox = await turnSandbox();
  const logs: ConnectionRequestLogEvent[] = [];
  const run = requestTool([ASANA_ENTRY], logs, undefined, sandbox);
  const body = chats(50);
  const sent = JSON.stringify(body);
  await withStubbedNetwork(() => Response.json(body), async () => {
    const result = await run({ url: 'https://app.asana.com/api/1.0/chats', query: { limit: 50 } });
    assert.equal(result.ok, true);
    assert.equal(result.responseTruncated, true);
    assert.equal(result.response, sent.slice(0, MAX_CONNECTION_RESPONSE_CHARS));
    assert.equal(result.responseChars, sent.length);
    const path = '/home/user/connection-responses/call_1.json';
    assert.equal(result.savedTo, path);
    const lines = JSON.stringify(body, null, 2).split('\n').length;
    assert.equal(
      result.hint,
      `Cut: this is only the first 48,000 of ${sent.length.toLocaleString('en-US')} characters, so don't answer as if it were all of it. ` +
        `The whole response is saved at ${path} (${lines.toLocaleString('en-US')} lines of indented JSON). ` +
        'Read the rest there before you answer: read with offset and limit, grep, or jq in bash. ' +
        'It is working data for this request, so attach it only if someone asks for the file. ' +
        'Or ask the service for less, such as fewer records per page or fewer fields.',
    );

    // The Agent's own read tool pages through the file, first line to last, and gets every record back.
    const read = createReadTool(sandbox);
    const pages: string[] = [];
    for (let offset = 1; offset <= lines; offset += 40) {
      const page = await read.execute(`read_${offset}`, { path, offset, limit: 40 }) as { content: Array<{ text: string }> };
      pages.push(page.content[0]!.text);
    }
    assert.deepEqual(JSON.parse(pages.join('\n')), body);
    // And jq counts and picks the records without reading them all.
    assert.equal((await sandbox.exec(`jq '.chats | length' ${path}`)).stdout, '50\n');
    assert.equal((await sandbox.exec(`jq -r '.next_cursor' ${path}`)).stdout, 'page_2\n');
  });
  assert.deepEqual(
    { truncated: logs.at(-1)!.truncated, saved: logs.at(-1)!.saved, responseBytes: logs.at(-1)!.responseBytes },
    { truncated: true, saved: true, responseBytes: sent.length },
  );
});

test('a response that fits is unchanged, and nothing is saved for it', async () => {
  const sandbox = await turnSandbox();
  const logs: ConnectionRequestLogEvent[] = [];
  const run = requestTool([ASANA_ENTRY], logs, undefined, sandbox);
  const body = chats(5);
  await withStubbedNetwork((request) => request.url.includes('/text')
    ? new Response('a line of text', { headers: { 'content-type': 'text/plain' } })
    : Response.json(body), async () => {
    const json = await run({ url: 'https://app.asana.com/api/1.0/chats' });
    assert.deepEqual(json.response, body);
    const text = await run({ url: 'https://app.asana.com/api/1.0/text' });
    assert.equal(text.response, 'a line of text');
    for (const result of [json, text]) {
      for (const key of ['responseTruncated', 'responseChars', 'savedTo', 'hint']) assert.equal(result[key], undefined, key);
    }
  });
  assert.equal(await sandbox.exists('/home/user/connection-responses'), false);
  assert.deepEqual(logs.map(({ truncated, saved }) => ({ truncated, saved })), [{ truncated: false, saved: undefined }, { truncated: false, saved: undefined }]);
});

test('a saved response is redacted like the part the Agent reads', async () => {
  const sandbox = await turnSandbox();
  const run = requestTool([ASANA_ENTRY], [], undefined, sandbox);
  // The credential sits past the cut, so only the saved file holds it, in a JSON string with an escape.
  const body = { ...chats(20), echoed: `Bearer ${TOKEN}`, escaped: `Bearer ${TOKEN.replace('-', '\\u002d')}` };
  await withStubbedNetwork(() => new Response(JSON.stringify(body).replace('\\\\u002d', '\\u002d'), {
    headers: { 'content-type': 'application/json' },
  }), async () => {
    const result = await run({ url: 'https://app.asana.com/api/1.0/chats' });
    const saved = await sandbox.readFile(result.savedTo);
    assert.doesNotMatch(saved, new RegExp(TOKEN));
    assert.match(saved, /"echoed": "\[credential redacted\]"/);
    assert.match(saved, /"escaped": "\[credential redacted\]"/);
  });
});

test('a cut response past the save bounds, or with no sandbox, says the rest was not kept', async () => {
  const sandbox = await turnSandbox();
  const logs: ConnectionRequestLogEvent[] = [];
  const run = requestTool([ASANA_ENTRY], logs, undefined, sandbox);
  const text = (chars: number) => new Response('x'.repeat(chars), { headers: { 'content-type': 'text/plain' } });
  await withStubbedNetwork((request) => text(request.url.includes('/huge') ? MAX_SAVED_RESPONSE_CHARS + 1 : MAX_SAVED_RESPONSE_CHARS), async () => {
    const huge = await run({ url: 'https://app.asana.com/api/1.0/huge' });
    assert.equal(huge.savedTo, undefined);
    assert.match(huge.hint, /^Cut: this is only the first 48,000 of 2,000,001 characters.* Chickpea didn't keep the rest\./);
    // A turn saves up to its bound in all; the response that would pass it is not saved.
    const fits = MAX_SAVED_RESPONSES_CHARS / MAX_SAVED_RESPONSE_CHARS;
    for (let index = 0; index < fits; index += 1) {
      const saved = await run({ url: 'https://app.asana.com/api/1.0/page' });
      assert.match(saved.savedTo, /^\/home\/user\/connection-responses\/call_\d+\.txt$/);
      assert.match(saved.hint, /lines\)\. Read the rest there before you answer: read with offset and limit, grep, or bash\./);
    }
    const over = await run({ url: 'https://app.asana.com/api/1.0/page' });
    assert.equal(over.savedTo, undefined);
    assert.match(over.hint, /Chickpea didn't keep the rest\./);
  });
  assert.deepEqual(logs.map(({ saved }) => saved), [false, ...Array(MAX_SAVED_RESPONSES_CHARS / MAX_SAVED_RESPONSE_CHARS).fill(true), false]);
});

test('the turn\'s save bound holds across the tools Flue builds for each model call', async () => {
  const sandbox = await turnSandbox();
  const logs: ConnectionRequestLogEvent[] = [];
  const text = () => new Response('x'.repeat(MAX_SAVED_RESPONSE_CHARS), { headers: { 'content-type': 'text/plain' } });
  await withStubbedNetwork(text, async () => {
    // One tool per model call, as the agent function renders it, all over the turn's one sandbox.
    for (let call = 0; call < MAX_SAVED_RESPONSES_CHARS / MAX_SAVED_RESPONSE_CHARS; call += 1) {
      const saved = await requestTool([ASANA_ENTRY], logs, undefined, sandbox)({ url: 'https://app.asana.com/api/1.0/page' });
      assert.equal(typeof saved.savedTo, 'string');
    }
    const over = await requestTool([ASANA_ENTRY], logs, undefined, sandbox)({ url: 'https://app.asana.com/api/1.0/page' });
    assert.equal(over.savedTo, undefined);
    assert.match(over.hint, /Chickpea didn't keep the rest\./);
    // Another turn's sandbox starts its own count.
    const next = await requestTool([ASANA_ENTRY], logs, undefined, await turnSandbox())({ url: 'https://app.asana.com/api/1.0/page' });
    assert.equal(typeof next.savedTo, 'string');
  });
});

test('a response over the fetch limit is too large, not a network failure', async () => {
  const logs: ConnectionRequestLogEvent[] = [];
  const run = requestTool([ASANA_ENTRY], logs);
  await withStubbedNetwork(() => new Response(new Uint8Array(MAX_CONNECTION_RESPONSE_BYTES + 1), {
    headers: { 'content-type': 'application/json' },
  }), async () => {
    const read = await run({ url: 'https://app.asana.com/api/1.0/export' });
    assert.deepEqual(read, {
      ok: false,
      reason: 'response_too_large',
      message: 'The service\'s response was over 10 MB, the most Chickpea reads from one request, so none of it was kept. ' +
        'Ask for less: fewer records per page, fewer fields, or a narrower range.',
    });
    const write = await inSubmission(true, () => run({ method: 'POST', url: 'https://app.asana.com/api/1.0/export', json: {} }));
    assert.equal(write.reason, 'response_too_large');
    assert.match(write.message, / Check whether the change took effect before you retry it\.$/);
  });
  assert.deepEqual(logs.map(({ refusal }) => refusal), ['response_too_large', 'response_too_large']);
});

test('a network failure is reported with a static message', async () => {
  const run = requestTool([ASANA_ENTRY]);
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).startsWith('https://cloudflare-dns.com/')) {
      return Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] });
    }
    throw new Error(`socket closed while sending Bearer ${TOKEN}`);
  }) as typeof fetch;
  try {
    const output = await run({ url: 'https://app.asana.com/api/1.0/users/me' });
    assert.equal(output.reason, 'failed');
    assert.doesNotMatch(JSON.stringify(output), new RegExp(TOKEN));
  } finally {
    globalThis.fetch = previous;
  }
});

test('a DNS resolver outage is a transient failure, not a scope refusal', async () => {
  const run = requestTool([ASANA_ENTRY]);
  const previous = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith('https://cloudflare-dns.com/')) return new Response('unavailable', { status: 503 });
    requests.push(url);
    return Response.json({});
  }) as typeof fetch;
  try {
    const output = await run({ url: 'https://app.asana.com/api/1.0/users/me' });
    assert.equal(output.reason, 'failed', JSON.stringify(output));
    assert.equal(requests.length, 0);
  } finally {
    globalThis.fetch = previous;
  }
});

test('only a connection that sends a saved key reports a 401 as one; a Google sign-in has no key to replace', () => {
  const plan = { apiConnections: [{ id: 'conn_asana', authMode: 'credential' as const }, { id: 'conn_google', authMode: 'oauth' as const }] };
  assert.equal(planConnectionSendsSavedKey(plan, 'conn_asana'), true);
  assert.equal(planConnectionSendsSavedKey(plan, 'conn_google'), false);
  assert.equal(planConnectionSendsSavedKey(plan, 'conn_gone'), false);
});

test('the tool mounts for any API connection with an actor, and narration names the call', () => {
  const plan = {
    actorMembershipId: 'mem_1',
    apiConnections: [{ id: 'conn_asana', allowedHosts: ['app.asana.com'], pathPrefixes: ['/api/1.0'], allowedMethods: ['GET'], headerName: 'Authorization', authMode: 'credential' }],
  } as unknown as RuntimePlanV2;
  assert.equal(runtimePlanAllowsConnectionRequests(plan), true, 'read-only connections still mount');
  assert.equal(runtimePlanAllowsConnectionRequests({ ...plan, actorMembershipId: undefined } as unknown as RuntimePlanV2), false);
  assert.equal(runtimePlanAllowsConnectionRequests({ ...plan, apiConnections: [] } as RuntimePlanV2), false);
  assert.deepEqual(
    toolActivityStatus(CONNECTION_REQUEST_TOOL_NAME, { url: 'https://app.asana.com/api/1.0/users/me' }),
    toolActivityStatus(CONNECTION_REQUEST_TOOL_NAME, {}),
  );
  assert.match(JSON.stringify(toolActivityStatus(CONNECTION_REQUEST_TOOL_NAME, {})), /Calling/);
});

test('the Google Workspace skill teaches connection_request, not curl', () => {
  const [google] = connectorSkillsForConnections({ apiConnections: [{
    id: 'connection_google',
    allowedHosts: ['www.googleapis.com'], pathPrefixes: ['/drive/v3'], allowedMethods: ['GET'],
    presetId: 'google-workspace', oauthScopes: ['https://www.googleapis.com/auth/drive.readonly'],
  }] });
  assert.equal(google?.name, 'google-workspace');
  assert.doesNotMatch(google!.instructions, /\bcurl\b/);
  assert.match(google!.instructions, /`connection_request`/);
});

test('a 401 reports the connection once and carries the health note only when Chickpea acted on it', async () => {
  const note = 'Asana rejected its saved key twice (HTTP 401), so Chickpea turned it off.';
  for (const [status, answer, expected] of [
    [401, note, note],
    [401, undefined, undefined],
    [401, 'throws', undefined],
    [200, note, undefined],
    [403, note, undefined],
    [429, note, undefined],
    [500, note, undefined],
  ] as const) {
    const reported: string[] = [];
    const run = requestTool([ASANA_ENTRY], [], async (connectionId) => {
      reported.push(connectionId);
      if (answer === 'throws') throw new Error('health check broke');
      return answer;
    });
    await withStubbedNetwork(
      () => Response.json({ error: 'answer' }, { status }),
      async () => {
        const output = await run({ url: 'https://app.asana.com/api/1.0/users/me' });
        assert.equal(output.status, status);
        assert.equal(output.connectionHealth, expected, `${status} ${answer}`);
        assert.deepEqual(reported, status === 401 ? ['conn_asana'] : [], `${status} ${answer}`);
      },
    );
  }
});
