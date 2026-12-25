import assert from 'node:assert/strict';
import { readFileSync, globSync } from 'node:fs';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { runInNewContext } from 'node:vm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import ts from 'typescript';

import { AgentInstanceExistsError, FlueError } from '@flue/runtime';
import { coreErrorNames } from '../src/core-error.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import { lazyRoutes, requestError } from '../src/http/lazy-routes.ts';
import { errorFacts, errorFrames, errorKind, knownErrorKind, serializedProviderFailure } from '../src/observability/error-facts.ts';
import { CapabilityNotLoadedError } from '../src/runtime/on-demand.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import { WorkStateError } from '../src/work/types.ts';
import { workerEntries } from './helpers/import-graph.ts';

const token = 'private_word';
const source = (file: string) => readFileSync(file, 'utf8');

test('all Core error classes use the common base or explicitly register a dependency subclass', () => {
  const classes = new Map<string, { file: string; base: string; registered: boolean }>();
  for (const file of globSync('src/**/*.ts')) {
    const text = source(file);
    if (!text.includes('extends')) continue;
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isClassLike(node)) {
        const base = node.heritageClauses?.find(h => h.token === ts.SyntaxKind.ExtendsKeyword)
          ?.types[0]?.expression.getText();
        if (base) classes.set(node.name?.text ?? file + node.pos, {
          file, base, registered: node.getText().includes('registerCoreError(this)'),
        });
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  const names: string[] = [];
  const missing: string[] = [];
  for (const [name, declaration] of classes) {
    // Follow indirect subclasses too, including ones whose names omit Error.
    let current = declaration;
    while (classes.has(current.base)) current = classes.get(current.base)!;
    if (!/Error$/.test(current.base)) continue;
    names.push(name);
    if (!current.registered) missing.push(declaration.file + ' ' + name);
  }
  assert.deepEqual(missing, []);
  assert.deepEqual([...coreErrorNames].sort(), names.sort());
  for (const name of names) assert.equal(errorFacts({ name, code: token }).kind, name);
});

test('serialized Core kinds are stable even before the isolate has constructed one', async () => {
  const record = { name: 'IdentityStateError', code: token };
  assert.deepEqual(errorFacts(record), { kind: record.name });
  const { IdentityStateError } = await import('../src/identity/errors.ts');
  const actual = new IdentityStateError('identity_invalid', token);
  assert.equal(errorFacts(actual).code, 'identity_invalid');
  assert.deepEqual(errorFacts(record), { kind: record.name });
});

test('DOM and validation failures retain a recognized name', () => {
  for (const name of ['DataCloneError', 'OperationError', 'QuotaExceededError', 'NotAllowedError', 'ValiError']) {
    assert.deepEqual(errorFacts(new DOMException(token, name)), { kind: name });
  }
  assert.equal(errorFacts(new DOMException(token, token)).kind, 'unknown');
});

test('Core kinds and codes come from the class, never mutable name or constructor properties', () => {
  const failure = new CapabilityNotLoadedError(token);
  failure.name = token;
  assert.equal(errorKind(failure), 'CapabilityNotLoadedError');
  assert.equal(errorFacts(failure).kind, 'CapabilityNotLoadedError');
  const work = new WorkStateError('work_new_case', token);
  assert.equal(errorKind(work), 'work_new_case');
  assert.equal(errorFacts(work).workStateCode, 'work_new_case');
  assert.equal(errorFacts(new WorkStateError('bad code', token)).code, undefined);
  assert.equal(errorFacts({ name: 'WorkStateError', constructor: WorkStateError, code: token }).code, undefined);
  assert.equal(errorFacts(new (class PrivateError extends Error {})()).kind, 'Error');
});

test('a token-shaped provider canary is neither a code nor a type', () => {
  const http = '429 ' + JSON.stringify({ error: { type: token, code: token } });
  const stream = 'Error Code ' + token + ': prose';
  for (const record of [serializedProviderFailure(stream), serializedProviderFailure(http),
    errorFacts({ name: 'APIError', code: token, message: http }),
    errorFacts({ name: 'RateLimitError', code: token, meta: { reason: stream } }),
    errorFacts({ name: 'SlackTransportError', code: token, operation: 'private.method' }),
    errorFacts({ name: 'SlackRefused', code: token })]) {
    assert.doesNotMatch(inspect(record), /private_word|private\.method/);
  }
});

test('only a Core Slack transport error can supply an API method', () => {
  for (const method of ['files.getUploadURLExternal', 'usergroups.users.update', 'conversations.members']) {
    assert.equal(errorFacts(new SlackTransportError(method, 'not_in_channel')).operation, method);
  }
  assert.equal(errorFacts(new SlackTransportError('files.get?secret', 'invalid')).operation, undefined);
  assert.equal(errorFacts({ name: 'SlackTransportError', operation: 'chat.update' }).operation, undefined);
});

test('Worker failures preserve only closed storage and resource codes', () => {
  for (const [message, code] of [
    ['no such table: private_word: SQLITE_ERROR', 'SQLITE_ERROR'],
    ['UNIQUE constraint failed: private_word: SQLITE_CONSTRAINT', 'SQLITE_CONSTRAINT'],
    ['Gateway session checkpoint is invalid.', 'gateway_checkpoint_invalid'],
    ['Too many subrequests.', 'subrequest_limit'],
    ['Worker exceeded CPU time limit.', 'cpu_limit'],
    ['Worker exceeded memory limit.', 'memory_limit'],
    ['Durable Object is overloaded. Too many requests queued.', 'overloaded'],
  ]) assert.deepEqual(errorFacts(new Error(message)), { kind: 'Error', code });
  for (const message of ['private_word SQLITE_PRIVATE', 'SQLITE_BUSY private_word']) {
    assert.deepEqual(errorFacts(new Error(message)), { kind: 'Error' });
  }
});

test('every entry loads the console filter ahead of its other imports', () => {
  for (const file of [...workerEntries(), 'src/node-background.ts', 'src/db.node.ts',
    'src/channels/slack.ts', 'src/sandbox/native/engine-worker.ts']) {
    assert.match(source(file).match(/^import .*/m)![0], /observability\/flue-console\.ts/, file);
  }
});

test('every rendered Flue and sandbox type is recognized', () => {
  const files = globSync('node_modules/@flue/runtime/dist/errors-*.mjs');
  assert.equal(files.length, 1);
  const types = new Set([...source(files[0]!).matchAll(/type: "([a-z_]+)"/g)].map(m => m[1]!));
  assert.equal(types.size, 39);
  for (const type of [...types, 'sandbox_unavailable', 'sandbox_session_cap_reached', 'sandbox_connection_dropped']) {
    assert.ok(knownErrorKind(type), type);
  }
});

test('frames skip multiline messages and non-frames and hash only the file name', () => {
  const error = new Error('bad\n    at secret (secret.js:7:8)');
  error.stack = 'Error: ' + error.message + '\n    detail (/path/raw.js:9:9)\n    at run (/path/raw.js:12:4)';
  assert.deepEqual(errorFrames(error), [{ fileRef: opaqueId('errorfile', 'raw.js'), line: 12, column: 4 }]);
});

test('Flue keeps one line per call, even on bad accessors, and leaves unrelated calls alone', async t => {
  const calls: unknown[][] = [];
  let fail = false;
  t.mock.method(console, 'error', (...args: unknown[]) => {
    if (fail) { fail = false; throw new Error(token); }
    calls.push(args);
  });
  t.mock.method(console, 'warn', (...args: unknown[]) => { calls.push(args); });
  await import('../src/observability/flue-console.ts');
  const error = new TypeError(token + '\n    at ' + token + ' (private.js:3:4)');
  const fields = { operation: 'process', outcome: 'failed' };
  console.error('[flue:submission-processing]', fields, error, new RangeError(token));
  console.error('[flue:compaction] Failed: ' + token);
  console.error('[flue] [internal_error] ' + token + '\n  caused by: ' + token);
  console.error('[flue:observe] subscriber failed:', Object.defineProperty(new Error(token), 'stack', {
    get() { throw new Error(token); },
  }));
  console.error('[flue:observe] subscriber failed:', runInNewContext('new Error("private_word")'));
  console.error('prefix [flue]', error);
  assert.equal(calls.length, 6);
  assert.equal(calls[0]![1], fields);
  assert.match(inspect(calls[0]), /TypeError/);
  assert.match(inspect(calls[0]), /RangeError/);
  assert.ok((calls[0]![2] as { frames: unknown[] }).frames.length > 0);
  assert.equal(calls[1]![0], '[flue:compaction] Failed:');
  assert.doesNotMatch(inspect(calls.slice(0, 5), { depth: null }), /private_word|private\.js/);
  assert.equal(calls[5]![1], error);
  console.warn('[flue] ' + token, error);
  console.error('[flue] [' + token + '] ' + token);
  console.error('[flue] [route_not_found] ' + token);
  fail = true;
  console.error('[flue:observe] subscriber failed:', error);
  assert.doesNotMatch(inspect(calls.slice(6)), /private_word/);
  assert.deepEqual(calls.slice(7), [['[flue]'], ['[flue] [route_not_found]'], ['[flue]', { kind: 'unknown' }]]);

  const init = (name: string, store: string, code: string) =>
    console.error('[flue] Error: [flue] Cloudflare durable agent class "' + name +
      '" could not initialize its SQLite ' + store + '. Underlying error: ' + token + ': ' + code +
      '\n    at ' + token + ' (private.js:1:2)\n  caused by: Error: ' + token);
  init('FlueChickpeaSlackV2Agent', 'execution store', 'SQLITE_CANTOPEN');
  init('ChickpeaSlackThread', 'conversation stores', 'SQLITE_ERROR');
  init(token, 'execution store', 'SQLITE_PRIVATE');
  assert.deepEqual(calls.slice(10), [
    ['[flue] SQLite initialization failed', { agentClass: 'FlueChickpeaSlackV2Agent', store: 'execution', code: 'SQLITE_CANTOPEN' }],
    ['[flue] SQLite initialization failed', { agentClass: 'ChickpeaSlackThread', store: 'conversation', code: 'SQLITE_ERROR' }],
    ['[flue] SQLite initialization failed', { store: 'execution' }],
  ]);
});

test('Slack channel route exceptions stop at Core, before the Flue renderer', async t => {
  const { channel } = await import('../src/channels/slack.ts');
  const log = t.mock.method(console, 'error', () => {});
  let thrown: Error = new RangeError(token);
  const app = new Hono().use('*', async (c, next) => {
    Object.defineProperty(c, 'env', { get() { throw thrown; } });
    await next();
  }).route('/', channel.route());
  for (const route of channel.routes) {
    const response = await app.request(route.path, { method: 'POST' });
    assert.equal(response.status, 500);
    const ref = response.headers.get('flue-error-ref');
    assert.ok(ref);
    const body = await response.json() as { error: { ref: string } };
    assert.equal(body.error.ref, ref);
    assert.doesNotMatch(JSON.stringify(body), /private_word/);
    assert.deepEqual(log.mock.calls.at(-1)?.arguments, [
      '[chickpea] Slack channel route failed:', { ref, route: route.path, kind: 'RangeError', frames: errorFrames(thrown) },
    ]);
  }
  thrown = new AgentInstanceExistsError({ id: 'sample', uid: 'inst_existing' });
  const conflict = await app.request('/events', { method: 'POST' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.headers.has('flue-error-ref'), false);
  assert.deepEqual(await conflict.json(), { error: {
    type: 'agent_instance_exists', message: thrown.message, details: (thrown as FlueError).details,
    meta: { uid: 'inst_existing' },
  } });
  thrown = new FlueError({ type: 'sandbox_unavailable', message: 'Public message', details: 'Public details', dev: '' });
  const response = await app.request('/interactions', { method: 'POST' });
  assert.equal(response.status, 500);
  const ref = response.headers.get('flue-error-ref');
  assert.ok(ref);
  assert.deepEqual(await response.json(), { error: {
    type: 'sandbox_unavailable', message: thrown.message, details: 'Public details', ref,
  } });
  assert.deepEqual(log.mock.calls.at(-1)?.arguments, [
    '[chickpea] Slack channel route failed:', { ref, route: '/interactions', kind: 'sandbox_unavailable', frames: errorFrames(thrown) },
  ]);
});

test('lazy load and handler failures log only the method, matched pattern and facts', async t => {
  const log = t.mock.method(console, 'error', () => {});
  for (const load of [async () => { throw new TypeError(token); },
    async () => new Hono().post('/thing/:id', () => { throw new TypeError(token); })]) {
    const app = lazyRoutes('sample', ['/thing/:id'], load);
    const response = await app.request('/thing/' + token + '?q=' + token, { method: 'POST' });
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'Internal Server Error');
    const line = inspect(log.mock.calls.at(-1)?.arguments);
    assert.doesNotMatch(line, /private_word/);
    assert.match(line, /POST/);
    assert.match(line, /\/thing\/:id/);
    assert.match(line, /TypeError/);
  }
  const app = lazyRoutes('sample', ['/thing'], async () =>
    new Hono().get('/thing', () => { throw new HTTPException(403, { message: 'Denied' }); }));
  const denied = await app.request('/thing');
  assert.equal(denied.status, 403);
  assert.equal(await denied.text(), 'Denied');
  assert.equal(log.mock.calls.length, 2);
  assert.match(source('src/app.ts'), /\.onError\(requestError\)/);
});

test('a later wildcard cannot obscure a route and an unrecognized HTTP method is never logged', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const app = new Hono().onError(requestError)
    .use('*', () => { throw new Error(token); })
    .get('/admin/api/agents/:id', c => c.text('ok'))
    .all('/admin/*', c => c.text('fallback'));
  for (const [method, route] of [['GET', '/admin/api/agents/:id'], ['PRIVATE', '/admin/*']] as const) {
    const response = await app.request('/admin/api/agents/' + token, { method });
    assert.equal(response.status, 500);
    assert.deepEqual(log.mock.calls.at(-1)?.arguments[1], {
      method: method === 'GET' ? 'GET' : 'other', route, kind: 'Error',
    });
  }
});

test('admin failures identify the matched route or auth step and both intake paths keep frames', () => {
  const routes = source('src/admin/routes.ts');
  assert.ok(/admin API failure:[\s\S]{0,90}requestFacts\(c\)/.test(routes));
  assert.match(routes, /Deferred auth audit write failed:[\s\S]{0,90}step: 'audit_write'/);
  assert.match(routes, /Admin authentication initialization failed:[\s\S]{0,90}step: 'auth_service'/);
  assert.equal(source('src/channels/slack.ts').match(/Slack event intake failed:', errorWithFrames\(error\)/g)?.length, 2);
});
