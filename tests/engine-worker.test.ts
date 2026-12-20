import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import type { EngineLinkCall, EngineRpc } from '../src/sandbox/native/engine-contract.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';
import { codexOperatorMode } from './fixtures/engine-binding.ts';
import { availableOwner } from './fixtures/engine-storage.ts';
import { reachable } from './helpers/import-graph.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' +
      'export class WorkerEntrypoint extends DurableObject {}';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { NativeEngine, EngineOutbound, default: worker } = await import('../src/sandbox/native/engine-worker.ts');
hooks.deregister();

test('the companion exposes only the engine and spare RPCs and alarm, no public service or Sandbox SDK', () => {
  assert.deepEqual(Object.getOwnPropertyNames(NativeEngine.prototype).sort(), ['alarm', 'codexMemberReady', 'constructor', 'engineEgress', 'engineLink', 'spare']);
  assert.equal(worker.fetch().status, 404);
  const graph = reachable(['src/sandbox/native/engine-worker.ts'], true);
  for (const dependency of ['@cloudflare/sandbox', 'src/work/admission.ts', 'node:sqlite', 'node:child_process']) {
    assert.equal(graph.get(dependency), undefined);
  }
});

test('both intercepts reach the owning object and deny spoofed hosts, tenancy and a mismatched namespace', async t => {
  const { container, storage } = setup(t);
  const owner = 'a'.repeat(64);
  let objectId = owner;
  let tokenReads = 0;
  const opened: string[] = [];
  const env = {
    CHICKPEA_TENANCY: 'standalone',
    CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId, engine: 'claude-code' }]),
    get NATIVE_ENGINE_CLAUDE_TOKEN() { tokenReads++; return 'sk-ant-oat01-cpe-' + 'b'.repeat(32); },
    ENGINE_OWNER: { getByName: () => availableOwner },
    ENGINE: {
      idFromName: () => objectId,
      idFromString: (id: string) => id,
      get(id: string) { opened.push(id); return rpc; },
    },
  };
  const ctx = {
    id: owner, container: container.api, storage,
    exports: { EngineOutbound({ props }: { props: unknown }) {
      assert.deepEqual(props, { containerId: owner, engine: 'claude-code' });
      return Reflect.construct(EngineOutbound, [{ props }, env]);
    } },
  };
  const rpc: EngineRpc = new NativeEngine(ctx as never, env as never);
  const job = jobFor();
  const call = { op: 'claim' as const, turn, request: { job, command: startCommand } };
  env.CHICKPEA_TENANCY = 'installation';
  assert.equal((await rpc.engineLink(call)).ok, false);
  env.CHICKPEA_TENANCY = 'standalone';
  objectId = 'b'.repeat(64);
  assert.equal((await rpc.engineLink(call)).ok, false);
  assert.equal(container.calls.started.length, 0);
  objectId = owner;
  assert.ok((await rpc.engineLink(call)).ok);
  const headers = { authorization: 'Bearer ' + container.launches[0]!.placeholder, 'x-container-id': 'b'.repeat(64) };
  const http = container.calls.http[0]! as unknown as InstanceType<typeof EngineOutbound>;
  const https = container.calls.https[0]! as unknown as InstanceType<typeof EngineOutbound>;
  assert.equal((await http.fetch(new Request('http://api.anthropic.com/api/settings', { headers }))).status, 520);
  assert.equal((await https.fetch(new Request('https://api.github.com/api/settings', { headers }))).status, 520);
  assert.equal((await https.fetch(new Request('https://api.anthropic.com/api/settings', { headers }))).status, 404);
  assert.deepEqual(opened, [owner]);
  assert.equal(tokenReads, 0);
});

test('a legacy companion sees a strict claim while a current companion persists the Claude budget', async t => {
  const f = setup(t);
  const owner = 'a'.repeat(64);
  const ref = { ...turn, apiModel: 'claude-catalog-unknown' };
  const job = { ...jobFor(), model: 'anthropic/' + ref.apiModel };
  const strict = { ...startCommand.turn, effort: 'low' as const, maxOutputTokens: 64_000 };
  const claim = { op: 'claim' as const, turn: ref, request: { job, command: {
    kind: 'start' as const, turn: { ...strict, maxThinkingTokens: 2048 },
  } } };
  const legacy = { async engineLink(call: EngineLinkCall) {
    assert.equal(call.op, 'claim');
    assert.deepEqual(call.request.command.turn, strict);
    return { ok: true as const };
  } };
  let target: Pick<EngineRpc, 'engineLink'> = legacy;
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId, engine: 'claude-code' }]),
    ENGINE_OWNER: { getByName: () => availableOwner },
    ENGINE: { idFromName: () => owner, get: () => target },
  };
  const send = () => connectEngine(env, engineSandboxId(turn.turnJobId)).engineLink(claim);
  assert.ok((await send()).ok);
  target = new NativeEngine({ id: owner, container: f.container.api, storage: f.storage,
    exports: { EngineOutbound: () => ({}) } } as never, env as never);
  assert.ok((await send()).ok);
  assert.ok((await target.engineLink({ op: 'exchange', request: { job, command: { kind: 'permit', seq: 1 } } })).ok);
  const slot = await f.deps.store.read();
  assert.equal(slot.phase, 'active');
  assert.deepEqual(slot.grant.claude, { effort: 'low', maxOutputTokens: 64_000, maxThinkingTokens: 2048 });
  assert.equal((await target.engineLink({ ...claim, request: { job, command: { kind: 'start', turn: strict } } })).ok, false,
    'the same launch cannot lose the budget on retry');
});

test('cold boot sets the claimed idle timeout', async t => {
  const f = setup(t);
  await f.started(jobFor(f.clock.now + 600_000));
  assert.equal(f.container.calls.timeout, 9_660_000);
});

test('Worker reconstruction restores the claimed idle timeout', async t => {
  const f = setup(t);
  await f.started(jobFor(f.clock.now + 600_000));
  f.container.calls.timeout = 0;
  let restored: Promise<void> | undefined;
  const ctx = {
    id: 'test', container: f.container.api, storage: f.storage,
    blockConcurrencyWhile(run: () => Promise<void>) { restored = run(); },
  };
  new NativeEngine(ctx as never, { CHICKPEA_NATIVE_ENGINES: '[]' } as never);
  await restored;
  assert.equal(f.container.calls.timeout, 9_660_000);
});

test('the engine validates its instance before reserving and starts the selected shape', async t => {
  const logs = t.mock.method(console, 'info', () => {});
  for (const shape of [undefined, 'standard-1', 'standard-2', 'standard-4', 'custom-4-2', '', 'lite', 'constructor']) {
    const { container, storage } = setup(t);
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (task: Promise<unknown>) => tasks.push(task), id: 'instance', container: container.api, storage, exports: { EngineOutbound: () => ({}) } };
    const env = {
      CHICKPEA_ENGINE_INSTANCE: shape, CHICKPEA_TENANCY: 'standalone',
      CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId, engine: 'claude-code' }]),
      ENGINE_OWNER: { getByName: () => availableOwner }, ENGINE: { idFromName: () => ctx.id },
    };
    const create = () => new NativeEngine(ctx as never, env as never);
    if (shape !== undefined && ['', 'lite', 'constructor'].includes(shape)) {
      assert.throws(create, /Invalid engine instance/);
      assert.equal(container.calls.started.length, 0);
      continue;
    }
    const engine = create();
    assert.ok((await engine.engineLink({ op: 'prepare', turn, readyBy: Date.now() + 15_000, engine: 'claude-code' })).ok);
    assert.deepEqual(container.calls.started[0]?.instance,
      shape === 'custom-4-2' ? { vcpu: 4, memoryMib: 2048, diskMb: 4000 } : shape ?? 'standard-1');
    const first = jobFor();
    assert.ok((await engine.engineLink({ op: 'release', turn, first, opened: [first.submissionId] })).ok);
    await Promise.all(tasks);
    const trace = logs.mock.calls.at(-1)!.arguments[0];
    assert.equal(trace.process, 'companion');
    assert.equal(trace.spans.find((span: { phase: string }) => span.phase === 'container_start').instance, shape ?? 'standard-1');
  }
});

test('the companion requires a known matching route and Codex binding before boot, without loading its value', async t => {
  const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
  const owner = 'c'.repeat(64);
  let reads = 0;
  for (const [engine, supplied] of [['unknown', true], ['claude-code', true], ['codex', false], ['codex', true]] as const) {
    const f = setup(t);
    const env = {
      ...codexOperatorMode, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: ref.agentId, ownerMembershipId: ref.ownerMembershipId, engine }]),
      ENGINE_OWNER: { getByName: () => availableOwner },
      ENGINE: { idFromName: () => owner, idFromString: (id: string) => id, get: () => rpc },
    };
    if (supplied) Object.defineProperty(env, 'NATIVE_ENGINE_CODEX_AUTH', { get() { reads++; throw new Error(); } });
    const ctx = { id: owner, container: f.container.api, storage: f.storage,
      exports: { EngineOutbound({ props }: { props: unknown }) {
        assert.deepEqual(props, { engine: 'codex', containerId: owner });
        return Reflect.construct(EngineOutbound, [{ props }, env]);
      } } };
    const rpc: EngineRpc = new NativeEngine(ctx as never, env as never);
    const prepare = await rpc.engineLink({ op: 'prepare', engine: 'codex', turn: ref, readyBy: Date.now() + 15_000 });
    const job = { ...jobFor(), harness: 'codex', model: 'openai/gpt-5.5' };
    const claim = await connectEngine(env, engineSandboxId(ref.turnJobId)).engineLink({ op: 'claim', turn: ref, request: { job, command: startCommand } });
    if (engine !== 'codex' || !supplied) {
      assert.deepEqual(prepare, { ok: false, reason: 'no_grant' });
      assert.deepEqual(claim, { ok: false, reason: 'no_grant' });
      assert.equal(f.container.calls.started.length, 0);
      assert.equal(f.storage.writes, 0);
      continue;
    }
    assert.ok(prepare.ok && claim.ok);
    const handler = f.container.calls.https[0] as unknown as InstanceType<typeof EngineOutbound>;
    const headers = { authorization: 'Bearer ' + f.grant()!.placeholder, 'chatgpt-account-id': 'synthetic-account' };
    assert.equal((await handler.fetch(new Request('https://chatgpt.com/backend-api/wham/accounts/check', { headers }))).status, 404);
    assert.equal((await handler.fetch(new Request('https://api.anthropic.com/api/settings', { headers }))).status, 520);
    assert.equal(f.grant()?.spent, 0);
  }
  assert.equal(reads, 0);
});

test('a Codex refusal before lookup can be joined to the launch without trusting the request', async t => {
  const { container, storage } = setup(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});
  const owner = 'a'.repeat(64);
  const env = {
    ...codexOperatorMode, CHICKPEA_TENANCY: 'standalone',
    CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId, engine: 'codex' }]),
    NATIVE_ENGINE_CODEX_AUTH: 'unused',
    ENGINE_OWNER: { getByName: () => availableOwner },
    ENGINE: { idFromName: () => owner, get: () => rpc },
  };
  const ctx = {
    id: owner, container: container.api, storage,
    exports: { EngineOutbound: ({ props }: { props: unknown }) => Reflect.construct(EngineOutbound, [{ props }, env]) },
  };
  const rpc = new NativeEngine(ctx as never, env as never);
  const job = { ...jobFor(), harness: 'codex', model: 'openai/gpt-5.5' };
  const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
  assert.ok((await connectEngine(env, engineSandboxId(ref.turnJobId)).engineLink({ op: 'claim', turn: ref, request: { job, command: startCommand } })).ok);
  const https = container.calls.https[0]! as unknown as InstanceType<typeof EngineOutbound>;
  assert.equal((await https.fetch(new Request('https://private.invalid/secret'))).status, 520);
  const launch = info.mock.calls.map(c => c.arguments[0]).find(e => e.event === 'chickpea.codex.launch');
  assert.equal(launch?.launchRef, job.submissionId);
  assert.match(launch.turnRef, /^turn_[a-f0-9]{24}$/);
  assert.match(launch.containerRef, /^container_[a-f0-9]{24}$/);
  assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [{
    event: 'chickpea.codex.failure', containerRef: launch.containerRef, errorCode: 'codex_egress', reason: 'denied_request', path: 'other',
  }]);
});

test('standalone Codex cannot grant an old main a claim or a permit, or accept an old companion reply', async t => {
  const f = setup(t);
  const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + ref.apiModel };
  const claim = { op: 'claim' as const, turn: ref, request: { job, command: startCommand } };
  const permit = { op: 'exchange' as const, request: { job, command: { kind: 'permit' as const, seq: 1 } } };
  const id = 'a'.repeat(64);
  let peer: Pick<EngineRpc, 'engineLink'>;
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    ...codexOperatorMode,
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: ref.agentId, ownerMembershipId: ref.ownerMembershipId, engine: ref.engine }]),
    ENGINE: { idFromName: () => id, get: () => peer }, ENGINE_OWNER: { getByName: () => availableOwner },
    get NATIVE_ENGINE_CODEX_AUTH() { return assert.fail('read before spend'); },
  };
  const current = new NativeEngine({ id, container: f.container.api, storage: f.storage,
    exports: { EngineOutbound: () => ({}) } } as never, env as never);
  peer = current;
  const link = connectEngine(env, engineSandboxId(ref.turnJobId));
  const disabled = Object.create(env);
  disabled.CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED = undefined;
  const unconsented = connectEngine(disabled, engineSandboxId(ref.turnJobId));
  assert.equal((await unconsented.engineLink(claim)).ok, false);
  const log = t.mock.method(console, 'info', () => {});
  assert.equal((await current.engineLink(claim)).ok, false);
  assert.deepEqual(log.mock.calls.map(({ arguments: [line] }) => line), [
    { event: 'chickpea.native_engine.page_offer', process: 'companion', outcome: 'withheld', reason: 'relay' },
  ]);
  assert.equal(f.container.calls.started.length, 0);
  assert.ok((await link.engineLink(claim)).ok);
  assert.equal((await current.engineLink(permit)).ok, false);
  assert.equal(f.grant()?.permittedSeq, 0);
  assert.ok((await link.engineLink(permit)).ok);
  let accepted = 0;
  peer = { async engineLink(call) {
    if (Object.keys(call).every(key => ['op', 'turn', 'request'].includes(key))) accepted++;
    return { ok: true };
  } };
  const legacy = connectEngine(env, engineSandboxId(ref.turnJobId));
  for (const call of [claim, permit]) assert.equal((await legacy.engineLink(call)).ok, false);
  assert.equal(accepted, 0);
});

test('the companion refuses a Codex boot with a stale secret or a dedicated member ring', async t => {
  for (const mode of [{}, { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: 'fixture' }]) {
    const f = setup(t);
    const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
    const env = { ...mode, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: ref.agentId, ownerMembershipId: ref.ownerMembershipId, engine: ref.engine }]),
      ENGINE_OWNER: { getByName: () => availableOwner }, ENGINE: { idFromName: () => 'test' },
      get NATIVE_ENGINE_CODEX_AUTH() { return assert.fail('read before spend'); } };
    const rpc = new NativeEngine({ id: 'test', container: f.container.api, storage: f.storage,
      exports: { EngineOutbound: () => ({}) } } as never, env as never);
    assert.equal((await rpc.engineLink({ op: 'prepare', engine: 'codex', turn: ref, readyBy: Date.now() + 15_000 })).ok, false);
    assert.equal(f.container.calls.started.length, 0);
  }
});

test('a pre-switch outbound peer cannot check or spend an active standalone Codex grant', async t => {
  const f = setup(t);
  const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + ref.apiModel };
  const id = 'a'.repeat(64);
  const env = { CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    ...codexOperatorMode,
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: ref.agentId, ownerMembershipId: ref.ownerMembershipId, engine: ref.engine }]),
    ENGINE: { idFromName: () => id, get: () => rpc }, ENGINE_OWNER: { getByName: () => availableOwner },
    get NATIVE_ENGINE_CODEX_AUTH() { return assert.fail('read before spend'); } };
  const rpc: EngineRpc = new NativeEngine({ id, container: f.container.api, storage: f.storage,
    exports: { EngineOutbound: () => ({}) } } as never, env as never);
  const link = connectEngine(env, engineSandboxId(ref.turnJobId));
  assert.ok((await link.engineLink({ op: 'claim', turn: ref, request: { job, command: startCommand } })).ok);
  assert.ok((await link.engineLink({ op: 'exchange', request: { job, command: { kind: 'permit', seq: 1 } } })).ok);
  const { placeholder } = f.grant()!;
  assert.equal((await rpc.engineEgress({ op: 'check', placeholder })).allow, false);
  assert.equal((await rpc.engineEgress({ op: 'spend', placeholder, model: ref.apiModel, seq: 1 })).allow, false);
  assert.equal(f.grant()?.spent, 0);
});

test('standalone member readiness and boot require the ring, live route, owner and mutually exclusive arrangement', async t => {
  const { companion, memberMode, pair } = await import('./fixtures/codex/member.ts');
  const f = setup(t);
  const { member } = await pair(turn.ownerMembershipId);
  const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + ref.apiModel };
  const id = 'a'.repeat(64);
  const env = { ...companion, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: ref.agentId, ownerMembershipId: ref.ownerMembershipId, engine: ref.engine }]),
    ENGINE: { idFromName: () => id, get: () => rpc }, ENGINE_OWNER: { getByName: () => availableOwner } };
  const rpc = new NativeEngine({ id, container: f.container.api, storage: f.storage,
    exports: { EngineOutbound: () => ({}) } } as never, env as never);
  const check = () => rpc.codexMemberReady(ref.ownerMembershipId, member.envelope.keyId);
  assert.equal(await rpc.codexMemberReady(ref.ownerMembershipId, 'engine_other'), false);
  assert.equal(await check(), true);
  assert.equal(await rpc.codexMemberReady('other', member.envelope.keyId), false);
  // Readiness loads a well-formed key but has only the key ID to compare with main.
  const { generateCredentialKeyring } = await import('../src/slack/credential-keyring.ts');
  const alternate = generateCredentialKeyring(member.envelope.keyId);
  const load = t.mock.fn(() => alternate.keys[member.envelope.keyId]!);
  const slot = 'CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE';
  const original = Object.getOwnPropertyDescriptor(env, slot)!;
  Object.defineProperty(env, slot, { get: load });
  assert.equal(await check(), true);
  assert.equal(load.mock.callCount(), 1);
  Object.defineProperty(env, slot, original);
  for (const [key, value] of Object.entries({ CHICKPEA_TENANCY: 'installation', CHICKPEA_ENGINE_UNTIL: '0',
    NATIVE_ENGINE_CODEX_AUTH: 'disabled', CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: 'bad',
    CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED: 'on',
    CHICKPEA_NATIVE_ENGINES: '[]' })) {
    const saved = Object.getOwnPropertyDescriptor(env, key);
    Object.assign(env, { [key]: value });
    assert.equal(await check(), false, key);
    if (saved) Object.defineProperty(env, key, saved);
    else Reflect.deleteProperty(env, key);
  }
  const claim = { op: 'claim' as const, turn: ref, request: { job, command: startCommand } };
  assert.equal((await rpc.engineLink(claim)).ok, false);
  assert.equal((await connectEngine({ ...env, ...codexOperatorMode }, engineSandboxId(ref.turnJobId)).engineLink(claim)).ok, false);
  assert.equal(f.container.calls.started.length, 0);
  const link = connectEngine({ ...memberMode, CHICKPEA_NATIVE_ENGINES: env.CHICKPEA_NATIVE_ENGINES, ENGINE: env.ENGINE }, engineSandboxId(ref.turnJobId));
  assert.ok((await link.engineLink({ ...claim, member, deploymentId: member.scope.installationId })).ok);
  assert.ok((await link.engineLink({ op: 'exchange', member: { ...member, expectedRevision: member.revision },
    deploymentId: member.scope.installationId, request: { job, command: { kind: 'permit', seq: 1 } } })).ok);
  const placeholder = f.grant()!.placeholder;
  for (const extra of [{}, { acceptsCodexOperator: true as const }]) {
    assert.equal((await rpc.engineEgress({ op: 'check', placeholder, ...extra })).allow, false);
  }
});
