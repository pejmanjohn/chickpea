import assert from 'node:assert/strict';
import { test } from 'node:test';

import { connectionAccountSecretSettingKey } from '../src/config/connector-secrets.ts';
import { discoverMcpTools } from '../src/config/mcp-test.ts';
import type { ConnectionAccount } from '../src/config/types.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import { saveSlackFormKey } from '../src/management/slack-key-save.ts';
import { saveKeyFromForm } from '../src/slack/key-form.ts';
import { isKeyCard } from '../src/slack/ui/key-card.ts';
import { withConnectionNetwork } from './helpers/connection-network.ts';
import { withDirectSlackInstall } from './helpers/direct-slack-install.ts';
import {
  capturingLogs, dump, formContext, formSubmission, keyedAgent, MCP_TASKS, postCard, principalOf, surface, type Stores,
} from './helpers/key-form.ts';

/** Split so no scanner reads the test's keys as real ones. */
const KEY = ['sk', 'boundary', '3c9e1f7a5b2d8064'].join('-');
const WORKING_KEY = ['sk', 'boundary', '6a0b4c8d2e1f9375'].join('-');
/** A key that is all digits, as a service can send back in a header read as a number. */
const NUMERIC_KEY = '58213';

type Rpc = { id?: number; method: string; params?: Record<string, unknown> };

/** An MCP server over fetch: `answer` for a request it names, otherwise an initialize and one listed tool. */
function mcpServer(answer: (rpc: Rpc) => Response | undefined = () => undefined): typeof fetch {
  return (async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const rpc = await request.json() as Rpc;
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const result = rpc.method === 'initialize'
      ? { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'tasks', version: '1.0.0' } }
      : { tools: [{ name: 'list_tasks', description: 'Lists tasks.', inputSchema: { type: 'object' } }] };
    return answer(rpc) ?? Response.json({ jsonrpc: '2.0', id: rpc.id, result });
  }) as typeof fetch;
}

const tasks = async (stores: Stores) => (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
const storedKey = async (stores: Stores, account: ConnectionAccount) =>
  await stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)) ?? undefined;

// Defect caught: a 429's Retry-After, and the digits in a JSON-RPC error's message, reached the wake's next step as a wait and a status.
test('a service that sends a typed key back as a Retry-After or in a JSON-RPC error leaves none of it in a row, card, notice, wake or log', async () => {
  const cases = [{
    what: 'an API\'s 429 whose Retry-After is the key',
    target: 'api.tasks.example' as const,
    key: NUMERIC_KEY,
    echoed: /about \d+ (?:seconds|minutes|hours)|retryAfter/,
    run: <T>(_: unknown, submit: () => Promise<T>) => withConnectionNetwork(
      () => Response.json({ message: `Slow down, ${NUMERIC_KEY}` }, { status: 429, headers: { 'retry-after': NUMERIC_KEY } }), submit),
    note: /got HTTP 429: api\.tasks\.example is limiting requests right now, so Chickpea couldn't finish its check\.[^]*Next step: api\.tasks\.example answered 429\. Wait a minute, then try again\./,
  }, {
    what: 'an MCP server\'s JSON-RPC error whose message holds a status and the key',
    target: MCP_TASKS,
    key: KEY,
    echoed: /HTTP 418|answered 418|sk-boundary/,
    run: <T>(context: ReturnType<typeof formContext>['context'], submit: () => Promise<T>) => {
      const said = (id: number) => Response.json({
        jsonrpc: '2.0', id, error: { code: -32000, message: `Error POSTing to endpoint (HTTP 418): token ${KEY} refused` },
      });
      context.checkOptions = { discoverMcp: (input) => discoverMcpTools(input, undefined, () => mcpServer((rpc) => said(rpc.id!))) };
      return submit();
    },
    note: /one request to mcp\.tasks\.example: Chickpea couldn't connect to mcp\.tasks\.example\./,
  }];
  for (const { what, target, key, echoed, run, note } of cases) {
    await withDirectSlackInstall({}, async ({ stores }) => {
      const fixture = await keyedAgent(stores, target);
      const { setupOperationId } = await fixture.requestSetup('D1', 'im');
      const card = await postCard(stores, fixture);
      const { context, updates, notices, woken } = formContext(stores);
      const submitted = await formSubmission(stores, card, setupOperationId!, key);
      const { logs } = await capturingLogs(() => run(context, () => saveKeyFromForm(context, submitted)));
      const settled = await surface(stores, card.id);
      assert.ok(isKeyCard(settled));
      assert.equal(settled.spec.rows[0]!.state.is, 'pending', what);
      assert.equal(await storedKey(stores, await tasks(stores)), key, `${what}: the key waits in its own slot`);
      assert.equal(woken.length, 1, what);
      assert.match(woken[0]!.wake.note, note, what);
      for (const [where, text] of [
        ['the card, the setup or any other row of the Slack state and management stores', dump(stores.slackState) + dump(stores.management)],
        ['the connection, whose saved reason is kept in the clear', JSON.stringify(await stores.config.listConnectionAccounts('T1'))],
        ['a card redraw or a notice sent to Slack', JSON.stringify({ updates, notices })],
        ['the Agent\'s wake: its note and the notice the thread shows', JSON.stringify(woken)],
        ['a log line', logs],
      ] as const) {
        assert.doesNotMatch(text, echoed, `${what}: ${where} holds what the service sent back`);
      }
    });
  }
});

interface Fenced {
  log: string[];
  outcome: Awaited<ReturnType<typeof saveSlackFormKey>>;
  before: ConnectionAccount;
  after: ConnectionAccount;
  key: string | undefined;
}

/**
 * One submission of the key form whose place stops taking the key at its
 * `losesAt`-th ask: every ask, every request that carried the key and every
 * write of the account or the key, in order.
 */
type FencedKind = 'api' | 'api replacing' | 'api held' | 'mcp' | 'mcp replacing';

async function fencedSubmission(
  kind: FencedKind,
  losesAt: number,
  { key: typed = KEY, keyWriteFails = false }: { key?: string; keyWriteFails?: boolean } = {},
): Promise<Fenced> {
  let fenced: Fenced | undefined;
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, kind.startsWith('mcp') ? MCP_TASKS : 'api.tasks.example', { method: 'GET', path: '/v1/tasks' });
    if (kind.endsWith('replacing')) {
      const pending = await tasks(stores);
      await new ConnectionAccountService({ config: stores.config, settings: stores.settings }).setCredentialForAgent({
        principal: principalOf(fixture.owner), agentId: fixture.agent.id, connectionAccountId: pending.id,
        expectedRevision: pending.revision, credential: WORKING_KEY,
      });
    }
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const before = await tasks(stores);
    const log: string[] = [];
    const logging = <Store extends object>(store: Store, writes: (method: string) => string | undefined): Store => new Proxy(store, {
      get(target, property) {
        const member = Reflect.get(target, property, target) as unknown;
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => {
          const write = writes(String(property));
          if (write) log.push(write);
          return (member as (...all: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    let asked = 0;
    const submit = () => saveSlackFormKey({
      setupOperationId: setupOperationId!, slackUserId: 'U1', key: typed,
      stores: {
        ...stores,
        config: logging(stores.config, (method) => /^(?:put|update|record|set)/.test(method) ? 'write account' : undefined),
        settings: logging(stores.settings, (method) => {
          if (method !== 'applySettingsPatch') return undefined;
          if (keyWriteFails) throw new Error('The key store is down.');
          return 'write key';
        }),
      },
      stillTaken: async () => {
        log.push('ask');
        return (asked += 1) !== losesAt;
      },
      options: {
        connectionCheck: { cloudflare: true },
        // The guard's contract: its fence is asked before each request leaves.
        discoverMcp: (input) => discoverMcpTools(input, undefined, (guard) => async (request, init) => {
          await guard.authorizeRequest?.();
          log.push('send');
          return mcpServer()(request, init);
        }),
        identifyMcp: async (input) => {
          await input.authorizeRequest?.();
          log.push('send');
          return { accountName: 'ada@tasks.example' };
        },
      },
    });
    // A working key's replacement is checked twice over: the key, moved once, then a key that cannot work.
    const outcome = await withConnectionNetwork((request) => {
      log.push('send');
      if (request.url.endsWith('/v1/tasks')) return new Response(null, { status: 307, headers: { location: '/v1/tasks/all' } });
      return kind !== 'api held' && request.headers.get('authorization') === `Bearer ${KEY}`
        ? Response.json({ tasks: [] }) : new Response(null, { status: 401 });
    }, submit);
    const after = await tasks(stores);
    fenced = { log, outcome, before, after, key: await storedKey(stores, after) };
  });
  return fenced!;
}

// Defect caught: the place a key was typed was asked once before its check and once before its save, so New chat or a lost
// chat rule in between still let a request carry the key to the service, or the key be written.
test('the place a key was typed is asked before every request that carries it and before every write of it', async () => {
  // The first ask is the submission's own. An API's check is redirected once; a replacement also sends a key that cannot
  // work. An MCP check initializes, confirms and lists, is asked once more as it ends, then reads the account.
  // A write of the account beside the key follows the last ask, with none between the two: a refusal there once left a
  // replacement's account identity and tool list beside the key it did not replace.
  const expected: Record<FencedKind, string> = {
    api: 'ask ask send ask send ask write key write account',
    'api replacing': 'ask ask send ask send ask send ask send ask write account write key',
    'api held': 'ask ask send ask send ask write account write key',
    mcp: 'ask ask send ask send ask send ask ask send ask write key write account',
    'mcp replacing': 'ask ask send ask send ask send ask ask send ask write account write key',
  };
  for (const kind of Object.keys(expected) as FencedKind[]) {
    const allowed = await fencedSubmission(kind, 0);
    assert.equal(allowed.outcome.kind, kind === 'api held' ? 'pending' : 'saved', kind);
    assert.equal(allowed.key, KEY, kind);
    assert.equal(allowed.log.join(' '), expected[kind], kind);
    if (kind === 'mcp replacing') {
      assert.deepEqual(allowed.after.identity, { accountName: 'ada@tasks.example' }, 'a replacement that lands names its account');
    }
    const asks = allowed.log.filter((event) => event === 'ask').length;
    for (let losesAt = 1; losesAt <= asks; losesAt += 1) {
      const { log, outcome, before, after, key } = await fencedSubmission(kind, losesAt);
      const where = `${kind}, refused at ask ${losesAt} of ${asks}: ${log.join(' ')}`;
      const refusal = log.lastIndexOf('ask');
      assert.equal(log.filter((event) => event === 'ask').length, losesAt, `${where}: one refusal ends the asking`);
      assert.deepEqual(outcome, { kind: 'access_lost' }, `${where}: and it is no finding about the key`);
      assert.deepEqual(log.slice(refusal + 1), [], `${where}: nothing is sent or written after it`);
      assert.equal(key, kind.endsWith('replacing') ? WORKING_KEY : undefined, `${where}: the key is in no slot`);
      assert.deepEqual(after, before, `${where}: the connection, its account identity, tool list and revision are as they were`);
    }
  }
});

// Defect caught: a replacement's account write stayed when its key's write then failed, so the row named the new key's
// account and tools while the Agent still sent the old key.
test('a replacement whose key cannot be written puts its connection back as it was', async () => {
  const { log, outcome, before, after, key } = await fencedSubmission('mcp replacing', 0, { keyWriteFails: true });
  assert.deepEqual(outcome, { kind: 'not_saved' });
  assert.deepEqual(log.slice(-2), ['write account', 'write account'], 'the account is written, then written back');
  assert.equal(key, WORKING_KEY);
  assert.deepEqual([after.lifecycle, after.policy, after.identity], [before.lifecycle, before.policy, before.identity]);
});

// Defect caught: a key that is a common word was read into the schema's own words, so `{ type: 'object' }` held the key
// OBJECT, every tool was left out, and the connection was saved ready with no tools and no word of why.
test('a key that is a JSON Schema word keeps the server\'s tools, and a listing with no tool left is reported, not saved', async () => {
  const kept = await fencedSubmission('mcp', 0, { key: 'OBJECT' });
  assert.deepEqual(kept.outcome, { kind: 'saved', check: 'ok' });
  assert.ok(kept.after.policy.kind === 'mcp');
  assert.deepEqual(kept.after.policy.discoveredTools.map(({ name }) => name), ['list_tasks']);

  const dropped = await fencedSubmission('mcp', 0, { key: 'tasks' });
  assert.ok(dropped.outcome.kind === 'pending');
  assert.equal(dropped.outcome.reason.code, 'discovery_failed');
  assert.match(dropped.outcome.reason.summary, /couldn't check its list of tools/);
  assert.equal(dropped.after.lifecycle, dropped.before.lifecycle, 'the connection is not ready');
  assert.ok(dropped.after.policy.kind === 'mcp');
  assert.deepEqual(dropped.after.policy.discoveredTools, []);
});
