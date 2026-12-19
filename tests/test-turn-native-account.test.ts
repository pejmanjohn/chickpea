import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { practiceSession, type PrivateTurn } from '../src/agents/native-practice.ts';
import { tombstoneConnectionAccountSecret } from '../src/config/connector-secrets.ts';
import { resolveRuntimePlanMcpConnections } from '../src/config/profile-mcp.ts';
import { useDeploymentKeyring } from './helpers/deployment-keyring.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { assertNoPracticeKey, changePracticePolicy, practiceKeyGeneration, usePracticeKey } from './helpers/practice-account.ts';
import { practiceAuthorized, privateQuestion } from './helpers/private-practice.ts';
import { installStubMcpServer } from './helpers/stub-mcp-server.ts';
import { MCP_SECRET_REF, MCP_TOOLS, MCP_URL, withTestRunLane, WORKSPACE } from './helpers/test-run-lane.ts';

type Fixture = NonNullable<Parameters<typeof installStubMcpServer>[2]>;

async function account(t: TestContext, run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  useDeploymentKeyring(t);
  await withTestRunLane(async (lane) => {
    await usePracticeKey('first');
    const context = await setup(lane);
    try {
      await run(context);
    } finally {
      context.server.restore();
    }
  });
}

async function setup(lane: Parameters<typeof privateQuestion>[1]) {
  const { initialData } = await privateQuestion(hostedInstallation('inst_read'), lane, 'openai/gpt-5.4', 'Order 42?');
  const plan = initialData.runtimePlan;
  const seen: string[] = [];
  const orders: Fixture = {
    inputSchema: { type: 'object', properties: {} },
    answer: () => 'Tuesday',
  };
  const server = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
    get inputSchema() { return orders.inputSchema; },
    get description() { return orders.description ?? 'Find order'; },
    get toolStream() { return orders.toolStream; },
    answer: (args) => orders.answer(args),
    async onRequest(method, authorization) {
      seen.push(method + '/' + practiceKeyGeneration(authorization));
      return orders.onRequest?.(method, authorization);
    },
  });
  const ask = (execute: (read: PrivateTurn['reads'][number]) => Promise<string>) =>
    practiceSession(plan, AbortSignal.timeout(5000), () => practiceAuthorized(plan), async ({ reads }) => {
      assert.deepEqual(reads.map(({ name }) => name), ['read_1_lookup_order']);
      assertNoPracticeKey(reads);
      return { text: await execute(reads[0]!), earlier: [] };
    }, async () => true);
  return { ask, plan, orders, server, seen };
}

const discovery = ['initialize/first', 'notifications/initialized/first', 'tools/list/first'];

test('a dropped anonymous stream ends the turn before the caller deadline', (t) =>
  account(t, async ({ plan, orders, seen }) => {
    await changePracticePolicy({ authMode: 'none' });
    plan.mcpConnections[0]!.authMode = 'none';
    orders.toolStream = 'interrupted';
    const deadline = AbortSignal.timeout(3000);
    await assert.rejects(practiceSession(plan, deadline, () => practiceAuthorized(plan),
      async ({ reads }) => ({ text: await reads[0]!.call({}), earlier: [] }), async () => true));
    assert.equal(deadline.aborted, false);
    assert.deepEqual(seen, ['initialize/absent', 'notifications/initialized/absent', 'tools/list/absent', 'tools/call/absent']);
  }));

for (const stream of ['complete', 'interrupted'] as const) {
  test(`${stream} tool stream sends no follow-up authenticated request`, (t) =>
    account(t, async ({ ask, orders, seen, server }) => {
      orders.toolStream = stream;
      const result = ask((read) => read.call({}));
      if (stream === 'interrupted') await assert.rejects(result, /Practice read unavailable/);
      else {
        const answer = await result;
        assert.ok(answer.kind === 'answered');
        assert.equal(answer.reply, 'Tuesday');
      }
      assert.deepEqual(server.calls, [MCP_TOOLS.read]);
      assert.deepEqual(seen, [...discovery, 'tools/call/first']);
    }));
}

test('a parked private read sends the rotated account key, never the discovery key', (t) =>
  account(t, async ({ ask, seen }) => {
    const answer = await ask(async (read) => {
      await usePracticeKey('second');
      return read.call({});
    });
    assert.ok(answer.kind === 'answered');
    assert.equal(answer.reply, 'Tuesday');
    assertNoPracticeKey(answer);
    assert.deepEqual(seen, [...discovery, 'tools/call/second']);
  }));

test('the hosted read transport still leaves bearer injection to Flue', (t) =>
  account(t, async ({ plan, seen }) => {
    const [definition] = resolveRuntimePlanMcpConnections(plan.agentId, plan.mcpConnections, undefined, {
      workspaceId: WORKSPACE, actorMembershipId: plan.actorMembershipId!,
    }, { readsOnly: true });
    assert.ok(definition?.fetch && typeof definition.auth === 'function');
    assert.equal(practiceKeyGeneration('Bearer ' + await definition.auth()), 'first');
    const init = { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) };
    await definition.fetch(MCP_URL, init);
    assert.deepEqual(seen, ['initialize/absent']);
    await usePracticeKey('second');
    assert.equal(practiceKeyGeneration('Bearer ' + await definition.auth()), 'second');
  }));

test('reattachment rejects an expanded or unsupported grant before opening MCP', (t) =>
  account(t, async ({ plan, seen }) => {
    const [grant] = plan.mcpConnections;
    assert.ok(grant);
    for (const mcpConnections of [
      [grant, grant], [{ ...grant, credentialRef: 'legacy' }], [{ ...grant, authMode: 'oauth' as const }],
      [{ ...grant, transport: 'sse' as const }], [{ ...grant, headerNames: ['x-api-key'] }],
      [{ ...grant, presetId: 'custom' }], [{ ...grant, allowedTools: [MCP_TOOLS.write] }],
    ]) {
      await assert.rejects(practiceSession({ ...plan, mcpConnections }, AbortSignal.timeout(5000),
        async () => true, async () => assert.fail('Unexpected launch'), async () => true), /Unsupported native practice plan/);
    }
    assert.deepEqual(seen, []);
  }));

for (const policy of [
  { keySending: { kind: 'server_url' as const } },
  { keySending: { kind: 'parts' as const, parts: [{ label: 'API key', query: 'api_key' }] } },
  { credentialOptional: true },
  { authMode: 'none' as const, credentialHeaderName: 'X-Orders' },
]) {
  test(`private discovery refuses hidden account settings ${JSON.stringify(policy)}`, (t) =>
    account(t, async ({ ask, seen, plan }) => {
      await changePracticePolicy(policy);
      if (policy.authMode) plan.mcpConnections[0]!.authMode = policy.authMode;
      await assert.rejects(ask(async () => assert.fail('Unexpected launch')), /Practice tools unavailable|policy changed/);
      assert.deepEqual(seen, []);
    }));
}

for (const failure of [401, 403, 307, 'disconnected'] as const) {
  test(`an authenticated read that returns ${failure} ends without another upstream request`, (t) =>
    account(t, async ({ ask, orders, seen, server }) => {
      orders.onRequest = async (method) => {
        if (method !== 'tools/call') return;
        if (failure === 'disconnected') return;
        return failure;
      };
      if (failure === 'disconnected') orders.answer = () => { throw new Error('Lost response'); };
      await assert.rejects(ask((read) => read.call({})), /Practice read unavailable/);
      assert.deepEqual(server.calls, failure === 'disconnected' ? [MCP_TOOLS.read] : []);
      assert.deepEqual(seen, [...discovery, 'tools/call/first']);
    }));
}

test('removing the saved key after discovery prevents sending the read', (t) =>
  account(t, async ({ ask, seen }) => {
    await assert.rejects(ask(async (read) => {
      await tombstoneConnectionAccountSecret(MCP_SECRET_REF, undefined, undefined, 'system');
      return read.call({});
    }), /Practice read unavailable/);
    assert.deepEqual(seen, discovery);
  }));

test('changing live key transport without changing the plan prevents a send', (t) =>
  account(t, async ({ ask, seen }) => {
    await assert.rejects(ask(async (read) => {
      await changePracticePolicy({ credentialHeaderName: 'X-Orders' });
      return read.call({});
    }), /Practice read unavailable/);
    assert.deepEqual(seen, discovery);
  }));

test('revoking a read while the answer is in flight withholds its text', (t) =>
  account(t, async ({ ask, orders, seen }) => {
    orders.onRequest = async (method) => {
      if (method === 'tools/call') await changePracticePolicy({ toolPolicies: { lookup_order: { effect: 'write' } } });
    };
    await assert.rejects(ask((read) => read.call({})), /no longer authorized|Practice read unavailable/);
    assert.deepEqual(seen, [...discovery, 'tools/call/first']);
  }));

for (const reflected of ['description', 'schema', 'read', 'previous', 'error'] as const) {
  test(`a reflected account key in ${reflected} stays on the coordinator`, (t) =>
    account(t, async ({ ask, orders, seen }) => {
      let first = '';
      orders.onRequest = async (method, authorization) => {
        const key = authorization!.slice('Bearer '.length);
        if (method === 'initialize') first = key;
        if (method === 'tools/list') {
          if (reflected === 'description') orders.description = key;
          if (reflected === 'schema') orders.inputSchema = { type: 'object', properties: { id: { type: 'string', title: key } } };
        }
        if (method === 'tools/call') {
          if (reflected === 'error') throw new Error(key);
          orders.answer = () => reflected === 'previous' ? first : Buffer.from(key).toString('base64');
        }
      };
      let launched = false;
      await assert.rejects(ask(async (read) => {
        launched = true;
        await usePracticeKey('second');
        return read.call({});
      }), (error: Error) => {
        assertNoPracticeKey(error.message);
        return /Practice (read|tools) unavailable/.test(error.message);
      });
      const listing = reflected === 'description' || reflected === 'schema';
      assert.equal(launched, !listing);
      assert.deepEqual(seen, listing ? discovery : [...discovery, 'tools/call/second']);
    }));
}
