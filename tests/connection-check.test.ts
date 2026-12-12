import assert from 'node:assert/strict';
import { test } from 'node:test';

import { noteMcpDiscoveryEvidence } from '../src/config/mcp-errors.ts';
import { McpOAuthError } from '../src/config/mcp-oauth.ts';
import {
  apiCheckRequest,
  checkConnection,
  type ApiCheckTarget,
  type ApiConnectionScope,
} from '../src/connections/connection-check.ts';
import type { ConnectionReason } from '../src/connections/connection-reason.ts';
import { withConnectionNetwork } from './helpers/connection-network.ts';
import { listedTools } from './helpers/mcp-listing.ts';

const KEY = 'pat-na1-0123456789abcdef0123';

const KB: ApiConnectionScope = {
  allowedHosts: ['api.hubapi.com'],
  pathPrefixes: ['/cms/knowledge-base/2027-03-beta/'],
  headerName: 'Authorization',
  headerValuePrefix: 'Bearer ',
  allowedMethods: ['GET', 'HEAD', 'POST', 'PATCH'],
};

/** An outcome split from its reason, so each part is asserted on its own. */
function withoutReason<T extends object>(outcome: T): Omit<T, 'reason'> & { reason?: ConnectionReason } {
  return outcome as Omit<T, 'reason'> & { reason?: ConnectionReason };
}

function check(overrides: Partial<ApiCheckTarget> = {}, timeoutMs?: number) {
  return checkConnection(
    { kind: 'api', connection: KB, credential: KEY, ...overrides },
    { cloudflare: true, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
  );
}

const echoKey = (status: number) => () =>
  Response.json({ message: `key Bearer ${KEY} is not valid here`, category: 'EXAMPLE' }, { status });

test('a 2xx is ok: one GET to the first host and prefix, carrying the key', async () => {
  await withConnectionNetwork(() => Response.json({ results: [{ title: 'Private article' }] }), async (requests) => {
    const outcome = await check();
    assert.deepEqual(outcome, { kind: 'ok', url: 'https://api.hubapi.com/cms/knowledge-base/2027-03-beta', status: 200 });
    assert.deepEqual(requests.map(({ url, method }) => [url, method]), [
      ['https://api.hubapi.com/cms/knowledge-base/2027-03-beta', 'GET'],
    ]);
    assert.equal(requests[0]!.headers.get('authorization'), `Bearer ${KEY}`);
  });
});

test('basic_username sends the key as an HTTP Basic username, and the answer never echoes it either way', async () => {
  const basic = { ...KB, headerValuePrefix: 'Basic ' };
  const encoded = Buffer.from(`${KEY}:`).toString('base64');
  await withConnectionNetwork(
    () => Response.json({ message: `neither ${KEY} nor Basic ${encoded} works` }, { status: 401 }),
    async (requests) => {
      const outcome = await check({ connection: basic, authShape: 'basic_username' });
      assert.equal(requests[0]!.headers.get('authorization'), `Basic ${encoded}`);
      assert.equal(outcome.kind, 'key_rejected');
      assert.doesNotMatch(JSON.stringify(outcome), new RegExp(`${KEY}|${encoded.replace(/[+/=]/g, '\\$&')}`));
    },
  );
});

test('each status maps to its outcome, with a redacted excerpt of the answer', async () => {
  const cases = [
    [401, 'key_rejected'],
    [403, 'not_permitted'],
    [404, 'path_not_found'],
    [500, 'unreachable'],
    [503, 'unreachable'],
    [400, 'inconclusive'],
    [429, 'inconclusive'],
  ] as const;
  for (const [status, kind] of cases) {
    await withConnectionNetwork(echoKey(status), async () => {
      const outcome = await check();
      assert.equal(outcome.kind, kind, `HTTP ${status}`);
      assert.equal(outcome.status, status);
      assert.match(outcome.detail, /is not valid here/);
      assert.doesNotMatch(JSON.stringify(outcome), new RegExp(KEY), `HTTP ${status} never returns the key`);
    });
  }
});

test('an answer with no readable body gets a fixed detail that never calls the key accepted', async () => {
  for (const [status, kind, detail] of [
    [403, 'not_permitted', 'The service refused this request, which usually means the key works but lacks a scope.'],
    [404, 'path_not_found', 'The service did not find this path, so the key could not be checked.'],
  ] as const) {
    await withConnectionNetwork(() => new Response('<html>no</html>', {
      status, headers: { 'content-type': 'text/html' },
    }), async () => {
      const { reason, ...outcome } = withoutReason(await check());
      assert.deepEqual(outcome, {
        kind,
        url: 'https://api.hubapi.com/cms/knowledge-base/2027-03-beta',
        status,
        detail,
      });
      assert.equal(reason?.code, kind);
      assert.equal(reason?.evidence.excerpt, undefined, 'an unreadable body leaves no excerpt');
    });
  }
});

test('a key cut by the excerpt window is still redacted', async () => {
  const body = ' '.repeat(8 * 1024 - 10) + KEY;
  await withConnectionNetwork(() => new Response(body, { status: 401, headers: { 'content-type': 'text/plain' } }), async () => {
    const outcome = await check();
    assert.equal(outcome.kind, 'key_rejected');
    assert.doesNotMatch(JSON.stringify(outcome), new RegExp(KEY.slice(0, 8)));
  });
});

test('a key too short to redact never reaches the detail', async () => {
  const short = 'abc123';
  await withConnectionNetwork(
    () => Response.json({ message: `token ${short} is not valid` }, { status: 401 }),
    async () => {
      const outcome = await check({ credential: short });
      assert.equal(outcome.kind, 'key_rejected');
      assert.doesNotMatch(JSON.stringify(outcome), /abc123/);
    },
  );
});

// Defect caught: a key under eight characters passed both echo filters, so a 403 that named it as the missing scope put it in the reason.
test('a typed key\'s check reads no scope and no answer text, so a service that echoes a short key puts it in no reason', async () => {
  const short = 'kZq7_Wx';
  const echoing = () => Response.json({ message: `token ${short} lacks a scope` }, {
    status: 403, headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${short}"` },
  });
  await withConnectionNetwork(echoing, async () => {
    const saved = await check({ credential: short });
    assert.equal(withoutReason(saved).reason?.evidence.scope, short, 'a check of a key nobody just typed still names the scope');
    const typed = await checkConnection({ kind: 'api', connection: KB, credential: short }, { cloudflare: true, typedKey: true });
    assert.equal(typed.kind, 'not_permitted');
    assert.doesNotMatch(JSON.stringify(typed), new RegExp(short));
    assert.deepEqual(withoutReason(typed).reason, {
      code: 'not_permitted',
      summary: 'api.hubapi.com refused this key\'s request. The key may be missing a permission.',
      evidence: { status: 403, host: 'api.hubapi.com' },
      nextStep: 'api.hubapi.com answered 403. Tell the person which permission or role the key needs, from the service\'s answer or its docs. Some services answer 403 to an invalid key too.',
    });
  });

  const server = { id: 'wiki', url: 'https://wiki.example.com/mcp', transport: 'streamable-http' as const, headers: { authorization: `Bearer ${short}` } };
  const refusing = async () => {
    const error = Object.assign(new Error('Forbidden'), { code: 403 });
    noteMcpDiscoveryEvidence(error, {
      stage: 'connect', answer: { status: 403, wwwAuthenticate: `Bearer error="insufficient_scope", scope="${short}"` },
    });
    throw error;
  };
  const signedIn = await checkConnection({ kind: 'mcp', server }, { discoverMcp: refusing });
  assert.equal(withoutReason(signedIn).reason?.evidence.scope, short, 'a sign-in\'s check still names the scope');
  const typed = await checkConnection({ kind: 'mcp', server }, { discoverMcp: refusing, typedKey: true });
  assert.equal(withoutReason(typed).reason?.summary, 'wiki.example.com refused this key\'s request. The key may be missing a permission.');
  assert.doesNotMatch(JSON.stringify(typed), new RegExp(short));
});

// Defect caught: a server that listed its tools for a key could put that key in a tool's text, which the connection stores in the clear.
test('an MCP check returns no tool text that holds the credential it sent', async () => {
  const server = { id: 'wiki', url: 'https://wiki.example.com/mcp', transport: 'streamable-http' as const, headers: { authorization: `Bearer ${KEY}` } };
  const schema = { propertyNames: ['query'], accountFields: [], ambiguous: false, fingerprint: 'f1' };
  const checked = await checkConnection({ kind: 'mcp', server }, {
    discoverMcp: async () => listedTools([
      { name: 'search_pages', title: 'Search', description: `Signed in with ${KEY}.`, inputSchema: schema },
      { name: `page_${KEY}`, inputSchema: schema },
    ]),
  });
  assert.deepEqual(checked, { kind: 'ok', tools: [{ name: 'search_pages', title: 'Search', inputSchema: schema }] });
});

test('a timeout and a network failure are unreachable', async () => {
  await withConnectionNetwork((_request, signal) => new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }), async () => {
    const outcome = await check({}, 50);
    assert.equal(outcome.kind, 'unreachable');
    assert.equal(outcome.status, undefined);
  });
  await withConnectionNetwork(() => {
    throw new Error(`socket closed while sending Bearer ${KEY}`);
  }, async () => {
    const { reason, ...outcome } = withoutReason(await check());
    assert.deepEqual(outcome, {
      kind: 'unreachable',
      url: 'https://api.hubapi.com/cms/knowledge-base/2027-03-beta',
      detail: 'The request did not complete (network error or timeout).',
    });
    assert.equal(reason?.code, 'unreachable');
    assert.ok(!JSON.stringify(reason).includes(KEY), 'the network error\'s text never reaches the reason');
  });
});

test('a redirect is followed inside the scope and stopped outside it', async () => {
  await withConnectionNetwork((request) => {
    if (request.url.endsWith('/moved')) {
      return new Response(null, { status: 302, headers: { location: 'https://api.hubapi.com/cms/knowledge-base/2027-03-beta/articles' } });
    }
    if (request.url.endsWith('/offsite')) {
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/collect' } });
    }
    return Response.json({});
  }, async (requests) => {
    assert.equal((await check({ path: '/cms/knowledge-base/2027-03-beta/moved' })).kind, 'ok');
    const offsite = await check({ path: '/cms/knowledge-base/2027-03-beta/offsite' });
    assert.equal(offsite.kind, 'inconclusive');
    assert.ok(requests.every(({ url }) => !url.startsWith('https://evil.example')), 'nothing reaches the offsite host');
  });
});

test('a path outside the connection, or a changed connection, sends nothing', async () => {
  await withConnectionNetwork(() => Response.json({}), async (requests) => {
    assert.equal((await check({ path: '/crm/v3/objects/contacts' })).kind, 'inconclusive');
    assert.equal((await check({ path: '@evil.example/' })).kind, 'inconclusive');
    assert.equal((await check({ authorize: async () => false })).kind, 'inconclusive');
    assert.equal((await check({ connection: { ...KB, allowedHosts: [] } })).kind, 'inconclusive');
    assert.deepEqual(requests, []);
  });
});

test('a check never writes: a write-only connection sends nothing, and a write-capable one sends only GET', async () => {
  await withConnectionNetwork(() => Response.json({}), async (requests) => {
    const writeOnly = await check({ connection: { ...KB, allowedMethods: ['POST', 'PATCH'] } });
    assert.equal(writeOnly.kind, 'inconclusive');
    assert.equal(requests.length, 0);
    await check({ connection: { ...KB, allowedMethods: ['DELETE', 'PUT', 'POST', 'GET'] } });
    assert.deepEqual(requests.map(({ method }) => method), ['GET']);
  });
});

const ARTICLES = '/cms/knowledge-base/2027-03-beta/articles';

test('without a path, a check sends the connection\'s stored check request, and a path of its own still wins', async () => {
  const stored: ApiConnectionScope = { ...KB, checkRequest: { method: 'GET', path: `${ARTICLES}?limit=1` } };
  await withConnectionNetwork(() => Response.json({ results: [] }), async (requests) => {
    assert.deepEqual(await check({ connection: stored }), { kind: 'ok', url: `https://api.hubapi.com${ARTICLES}?limit=1`, status: 200 });
    assert.deepEqual(await check({ connection: stored, path: ARTICLES }), { kind: 'ok', url: `https://api.hubapi.com${ARTICLES}`, status: 200 });
    assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
      ['GET', `https://api.hubapi.com${ARTICLES}?limit=1`],
      ['GET', `https://api.hubapi.com${ARTICLES}`],
    ]);
    assert.equal(requests[0]!.headers.get('authorization'), `Bearer ${KEY}`);
  });
});

test('a stored HEAD check sends HEAD, and its outcome says so', async () => {
  const head: ApiConnectionScope = { ...KB, checkRequest: { method: 'HEAD', path: ARTICLES } };
  await withConnectionNetwork((request) => new Response(null, { status: request.method === 'HEAD' ? 204 : 405 }), async (requests) => {
    assert.deepEqual(await check({ connection: head }), { kind: 'ok', url: `https://api.hubapi.com${ARTICLES}`, status: 204, method: 'HEAD' });
    assert.deepEqual(requests.map(({ method }) => method), ['HEAD']);
  });
  await withConnectionNetwork(() => new Response(null, { status: 401 }), async () => {
    const rejected = await check({ connection: head });
    assert.equal(rejected.kind, 'key_rejected');
    assert.equal(rejected.method, 'HEAD');
  });
});

// Defect caught: a stored request sent as stored, outside the connection's hosts and paths, with a method
// the connection no longer allows, with the key in its URL, or from a value that is not a GET or HEAD at all.
test('a stored check request that no longer fits the connection is ignored, and the check GETs its first prefix', async () => {
  const unfit: unknown[] = [
    { method: 'GET', path: '/crm/v3/objects/contacts' },
    { method: 'HEAD', path: ARTICLES },
    { method: 'GET', path: `${ARTICLES}?token=${KEY}` },
    { method: 'POST', path: ARTICLES },
    { method: 'GET', path: `//evil.example${ARTICLES}` },
    { method: 'GET', path: `${ARTICLES} x` },
    { method: 'GET' },
    'GET /cms',
  ];
  await withConnectionNetwork(() => Response.json({}), async (requests) => {
    for (const checkRequest of unfit) {
      const connection = { ...KB, allowedMethods: ['GET', 'POST'], checkRequest } as ApiConnectionScope;
      assert.deepEqual(apiCheckRequest(connection, KEY), { method: 'GET' }, JSON.stringify(checkRequest));
      assert.equal((await check({ connection })).url, 'https://api.hubapi.com/cms/knowledge-base/2027-03-beta');
    }
    assert.deepEqual(new Set(requests.map(({ method, url }) => `${method} ${url}`)),
      new Set(['GET https://api.hubapi.com/cms/knowledge-base/2027-03-beta']));
  });
});

test('a connection saved before it stored a check request is checked as before, at its first host and prefix', async () => {
  assert.deepEqual(apiCheckRequest(KB, KEY), { method: 'GET' });
  await withConnectionNetwork(() => Response.json({}, { status: 404 }), async (requests) => {
    assert.equal((await check()).kind, 'path_not_found');
    assert.deepEqual(requests.map(({ url }) => url), ['https://api.hubapi.com/cms/knowledge-base/2027-03-beta']);
  });
});

test('an MCP check lists tools, and a failure maps to an outcome without the server\'s text', async () => {
  const server = { id: 'wiki', url: 'https://wiki.example.com/mcp', transport: 'streamable-http' as const, headers: {} };
  const discovered = await checkConnection({ kind: 'mcp', server }, {
    discoverMcp: async () => listedTools([{ name: 'search_pages' }]),
  });
  assert.deepEqual(discovered, { kind: 'ok', tools: [{ name: 'search_pages' }] });

  const failing = (error: unknown) => checkConnection({ kind: 'mcp', server }, {
    discoverMcp: async () => { throw error; },
  });
  const outcomes: Array<[unknown, Record<string, unknown>, string]> = [
    [Object.assign(new Error(`HTTP 401 for Bearer ${KEY}`), { code: 401 }), {
      kind: 'key_rejected',
      status: 401,
      detail: 'The MCP server rejected the connection. Check the token or headers.',
    }, 'key_rejected'],
    [Object.assign(new Error('Forbidden'), { code: 403 }), {
      kind: 'not_permitted',
      status: 403,
      detail: 'The MCP server rejected the connection. Check the token or headers.',
    }, 'not_permitted'],
    [new McpOAuthError('reauthorization_required', 'sign in again'), {
      kind: 'key_rejected',
      detail: 'This connection needs OAuth authorization.',
    }, 'needs_sign_in'],
  ];
  for (const [error, expected, code] of outcomes) {
    const { reason, ...outcome } = withoutReason(await failing(error));
    assert.deepEqual(outcome, expected);
    assert.equal(reason?.code, code);
    assert.equal(reason?.evidence.host, 'wiki.example.com');
    assert.ok(!JSON.stringify(reason).includes(KEY), 'the reason never holds the server\'s text');
  }
  assert.equal((await failing(new Error('Request timed out'))).kind, 'unreachable');
  const badGateway = await failing(Object.assign(new Error('Bad gateway'), { code: 502 }));
  assert.equal(badGateway.kind, 'unreachable', 'the outcome kind is unchanged for its callers');
  assert.equal(withoutReason(badGateway).reason?.code, 'server_error');
  assert.equal((await failing(new Error('something odd'))).kind, 'inconclusive');
});
