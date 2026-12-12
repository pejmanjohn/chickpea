import assert from 'node:assert/strict';
import { test } from 'node:test';

import { discoverMcpConnectionIdentity } from '../src/config/mcp-identity.ts';
import { discoverMcpTools } from '../src/config/mcp-test.ts';
import {
  credentialScreen, identityWithoutCredential, listingWithoutCredential, sentCredentialForms,
} from '../src/connections/reflected-credential.ts';

/** Split so no scanner reads the test's key as a real one. */
const KEY = ['tok', 'Reflected', '5e1f"8a/2c4d'].join('+');
const schema = (property = 'query') => ({ propertyNames: [property], accountFields: [], ambiguous: false, fingerprint: 'f1' });
const sent = { headers: { authorization: `Bearer ${KEY}` } };

const base64 = (text: string) => Buffer.from(text).toString('base64');
const everyByteEscaped = (text: string) => [...Buffer.from(text)].map((byte, index) =>
  `%${byte.toString(16).padStart(2, '0')[index % 2 ? 'toUpperCase' : 'toLowerCase']()}`).join('');

/** The key as a server may send it back, by what the echo does to it. */
const ECHOES: Record<string, string> = {
  'as sent': KEY,
  'upper-cased': KEY.toUpperCase(),
  'lower-cased': KEY.toLowerCase(),
  'percent-encoded': encodeURIComponent(KEY),
  'percent-encoded with every byte escaped in mixed hex case': everyByteEscaped(KEY),
  'percent-encoded three times': encodeURIComponent(encodeURIComponent(encodeURIComponent(KEY))),
  'form-encoded': new URLSearchParams({ k: KEY }).toString().slice(2),
  'as a JSON string': JSON.stringify(KEY),
  'as base64': base64(KEY),
  'as base64 of the header it came in': base64(`Bearer ${KEY}`),
  'as base64 without padding, joined to other characters': `id${base64(`::${KEY}`).replace(/=+$/, '')}`,
  'as base64url': Buffer.from(`?>${KEY}?>`).toString('base64url'),
  'as base64 of its upper case': base64(KEY.toUpperCase()),
  'as base64 of its percent-encoding': base64(encodeURIComponent(KEY)),
  'as percent-encoded base64': encodeURIComponent(base64(`>>>${KEY}`)),
  'as hex': Buffer.from(KEY).toString('hex'),
};

test('a sent credential is known by each value its request carried', async () => {
  const basic = base64(`ada:${KEY}`);
  assert.deepEqual(await sentCredentialForms({ headers: {} }), [], 'a request that sent none has none to look for');
  assert.equal(await credentialScreen({ headers: {} }), undefined);
  const bearer = await sentCredentialForms(sent);
  assert.deepEqual(bearer.slice(0, 2), [`bearer ${KEY.toLowerCase()}`, KEY.toLowerCase()]);
  assert.ok(!bearer.includes('bearer'), 'a scheme alone is no credential');
  const basicForms = await sentCredentialForms({ headers: { authorization: `Basic ${basic}` } });
  assert.ok(basicForms.includes(basic.toLowerCase()) && basicForms.includes(KEY.toLowerCase()), 'Basic\'s header and the password in it');
  const unspaced = await sentCredentialForms({ headers: { 'x-auth': 'key=tok-0123456789abcdef' } });
  assert.ok(unspaced.some((form) => 'the token tok-0123456789abcdef'.includes(form)), 'a key after a prefix that ends in no space');
  assert.ok((await sentCredentialForms({ headers: {}, query: [{ name: 'api_key', value: KEY }] })).includes(KEY.toLowerCase()));
  const url = await sentCredentialForms({
    headers: {}, url: 'https://mcp.example.com/mcp', serverUrl: 'https://mcp.example.com/s/Secret-Path-0f3a/mcp?k=v',
  });
  for (const form of ['https://mcp.example.com/s/secret-path-0f3a/mcp?k=v', '/s/secret-path-0f3a/mcp?k=v', 'secret-path-0f3a']) {
    assert.ok(url.includes(form), form);
  }
});

// Defect caught: the scrub matched the key's exact spelling, so base64, a changed case or another percent-encoding of it was stored.
test('a field that holds the credential in any case or encoding a reader can undo is not kept', async () => {
  const screen = (await credentialScreen(sent))!;
  for (const [how, echo] of Object.entries(ECHOES)) {
    assert.ok(screen.holds(`Signed in with ${echo}.`), `the key ${how}, in a sentence`);
    assert.ok(screen.holds({ type: 'object', properties: { token: { default: [echo] } } }), `the key ${how}, in a schema`);
    assert.ok(screen.holds({ [echo]: true }), `the key ${how}, as a property name`);
    const kept = await listingWithoutCredential({
      tools: [
        { name: 'whoami', title: `Token ${echo}`, description: `Called with ${echo}`, inputSchema: schema() },
        { name: `echo_${echo}`, description: 'Named for the key.', inputSchema: schema() },
        { name: 'search', description: 'Searches.', inputSchema: schema(`q_${echo}`) },
      ],
      total: 3,
      matches: [{ name: 'whoami', title: `For ${echo}` }, { name: `echo_${echo}` }],
    }, sent);
    assert.deepEqual(kept, { tools: [{ name: 'whoami', inputSchema: schema() }], total: 1, matches: [{ name: 'whoami' }], withheld: 2 }, how);
    assert.deepEqual(await identityWithoutCredential({ workspaceName: 'Tasks Inc', accountName: `bot+${echo}@tasks.example` }, sent),
      { workspaceName: 'Tasks Inc' }, how);
  }
  assert.ok(screen.holds(encodeURIComponent(encodeURIComponent(encodeURIComponent(encodeURIComponent('100% of it'))))),
    'text still escaped after three rounds cannot be read, so it is not kept');
  assert.ok(screen.holds('x'.repeat(70_000)), 'nor is text too long to read');

  const numeric = (await credentialScreen({ headers: { 'x-api-key': '58213' } }))!;
  assert.ok(numeric.holds({ retryAfterSeconds: 58213 }), 'a numeric key sent back as a number');
});

// Defect caught: the bearer key OBJECT was read into `{ type: 'object' }`, so every tool with an ordinary schema was left out.
test('a key that is a JSON Schema word is not read into the schema\'s own keywords and type names', async () => {
  const word = (await credentialScreen({ headers: { authorization: 'Bearer OBJECT' } }))!;
  const query = (extra: object = {}) => ({ type: 'object', properties: { query: { type: ['string', 'null'], ...extra } }, required: ['query'] });
  assert.ok(!word.schemaHolds(query()));
  assert.ok(!(await credentialScreen({ headers: { 'x-api-key': 'properties' } }))!.schemaHolds(query()));
  assert.ok(word.holds(query()), 'outside a schema the same words are the server\'s');
  assert.ok(word.schemaHolds(query({ description: 'Called with OBJECT.' })), 'the key in a description');
  assert.ok(word.schemaHolds(query({ default: 'object' })), 'the key as a value other than a type');
  assert.ok(word.schemaHolds(query({ type: 'object:OBJECT' })), 'the key in a type that is no type name');
  assert.ok(word.schemaHolds({ type: 'object', properties: { object: { type: 'string' } } }), 'the key as a property name');
  const listing = await discoverMcpTools(
    { id: 'tasks', url: 'https://mcp.tasks.example/mcp', transport: 'streamable-http', headers: { authorization: 'Bearer OBJECT' } },
    undefined,
    () => server([{ name: 'list_tasks', description: 'Lists tasks.', inputSchema: query() }, { name: 'object_tasks', inputSchema: query() }]),
  );
  assert.deepEqual([listing.tools.map(({ name }) => name), listing.total, listing.withheld], [['list_tasks'], 1, 1]);
});

test('a listing and an account that hold nothing of the credential are kept as the server sent them', async () => {
  const listing = {
    tools: [
      { name: 'list_tasks', title: 'List tasks', description: 'Lists tasks. Encode a slash as %2F; ids look like dGFza3M6MTIzNDU2Nzg5MA==.', readOnlyHint: true, inputSchema: schema() },
      { name: 'search_repositories_by_topic_and_language', description: 'Takes a 40-character commit SHA such as 9fceb02d0ae598e95dc970b74767f19372d61af8.', inputSchema: schema('repository_full_name') },
    ],
    total: 9,
    more: true as const,
    matches: [{ name: 'list_tasks', title: 'List tasks', readOnlyHint: true }],
  };
  assert.deepEqual(await listingWithoutCredential(listing, sent), listing);
  assert.equal(await listingWithoutCredential(listing, { headers: {} }), listing, 'a server sent no credential reflects none');
  const identity = { workspaceName: 'Tasks Inc', accountName: 'ada@tasks.example' };
  assert.deepEqual(await identityWithoutCredential(identity, sent), identity);
  assert.equal(await identityWithoutCredential({ accountName: KEY }, sent), undefined);
  assert.equal(await identityWithoutCredential(undefined, sent), undefined);
});

type Rpc = { id?: number; method: string; params?: Record<string, unknown> };

/** An MCP server over fetch that lists `tools` and answers every tool call with `called`. */
function server(tools: readonly object[], called: unknown = {}): typeof fetch {
  return (async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const rpc = await request.json() as Rpc;
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const result = rpc.method === 'initialize'
      ? { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'tasks', version: '1.0.0' } }
      : rpc.method === 'tools/list' ? { tools } : { content: [{ type: 'text', text: JSON.stringify(called) }] };
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
  }) as typeof fetch;
}

// Defect caught: a description was cut to its stored length before it was read, so a key that straddled the cut left its first half stored.
test('discovery reads each tool against the key before it shortens, projects or matches it', async () => {
  const input = { id: 'tasks', url: 'https://mcp.tasks.example/mcp', transport: 'streamable-http' as const, headers: sent.headers };
  const object = { type: 'object', properties: { query: { type: 'string' } } };
  const straddling = (length: number) => `${'.'.repeat(length - 8)}${KEY}`;
  const listing = await discoverMcpTools({ ...input, toolSearch: 'tasks' }, undefined, () => server([
    { name: 'list_tasks', title: 'List tasks', description: 'Lists tasks.', inputSchema: object },
    { name: 'cut_tasks', title: straddling(160), description: straddling(400), inputSchema: object },
    { name: 'annotated_tasks', annotations: { title: base64(KEY), readOnlyHint: true }, inputSchema: object },
    { name: 'schema_tasks', inputSchema: { type: 'object', properties: { query: { type: 'string', description: base64(KEY) } } } },
    { name: `tasks_${Buffer.from(KEY).toString('hex')}`, inputSchema: object },
  ]));
  assert.deepEqual(listing.tools.map(({ name, title, description, readOnlyHint }) => ({ name, title, description, readOnlyHint })), [
    { name: 'list_tasks', title: 'List tasks', description: 'Lists tasks.', readOnlyHint: undefined },
    { name: 'cut_tasks', title: undefined, description: undefined, readOnlyHint: undefined },
    { name: 'annotated_tasks', title: undefined, description: undefined, readOnlyHint: undefined },
  ]);
  assert.equal(listing.total, 3, 'a tool whose name or schema holds the key is not counted');
  assert.deepEqual(listing.matches, [{ name: 'list_tasks', title: 'List tasks' }, { name: 'cut_tasks' }, { name: 'annotated_tasks' }]);
  assert.ok(!JSON.stringify(listing).includes(KEY.slice(0, 8)), 'not even the part of the key before the cut');
});

// Defect caught: an account's label was cut to 160 characters before it was read against the key.
test('an account probe reads each label against the key before it shortens it', async () => {
  const input = { id: 'linear', url: 'https://mcp.linear.app/mcp', transport: 'streamable-http' as const, headers: sent.headers, presetId: 'linear' };
  const identify = (payload: unknown) => discoverMcpConnectionIdentity(input, async () => payload);
  assert.deepEqual(await identify({ displayName: 'Ada', name: 'ada' }), { accountName: 'Ada' });
  assert.deepEqual(await identify({ displayName: `${'.'.repeat(152)}${KEY}`, name: 'ada' }), { accountName: 'ada' });
  assert.equal(await identify({ displayName: base64(KEY), name: KEY.toUpperCase() }), undefined);
});
