import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { JpegEncoder } from 'image-in-browser/lib/src/formats/jpeg-encoder.js';
import { MemoryImage } from 'image-in-browser/lib/src/image/image.js';
import * as enrollment from '../src/config/installation-admission.ts';
import { CLAUDE_CREDENTIAL_PREFIX, engineConnection, sealEngineCredential } from '../src/config/engine-credential.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { engineOwnerId, engineSandboxId, occurrenceId, type NativeEngineId } from '../src/sandbox/native/engine-config.ts';
import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import type { EngineLinkCall, EngineMember, EngineRecord } from '../src/sandbox/native/engine-contract.ts';
import { engineHost, occurrenceHost } from '../src/sandbox/native/engine-host.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { slotName, type Pool } from '../src/sandbox/native/engine-pool.ts';
import { readProgress } from '../src/sandbox/native/practice-worker.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { deploymentRoute, loadEngineCatalog, turnPayer } from '../src/slack/turn-payer.ts';
import { binding, defaultBody, endpoint, headers } from './fixtures/codex/request.ts';
import { setup, startCommand, turn } from './fixtures/engine-container.ts';
import { EngineMemory } from './fixtures/engine-storage.ts';
import { operatorMode, hostedPin, installHostedPin } from './fixtures/engine-binding.ts';
import { fixture } from './helpers/engine-occurrence.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' +
      'export class WorkerEntrypoint extends DurableObject {}';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { NativeEngine, EngineOwner } = await import('../src/sandbox/native/engine-worker.ts').finally(() => hooks.deregister());
const messages = JSON.parse(readFileSync(new URL('./fixtures/claude-code/h0-messages-request.json', import.meta.url), 'utf8'));
const ring = generateCredentialKeyring('fixture');
const many = { CHICKPEA_TENANCY: 'installation' };
const jpeg = new JpegEncoder(80).encode({ image: new MemoryImage({ width: 8, height: 8, numChannels: 3 }) });
const id = (name: string) => ({ name, toString: () => createHash('sha256').update(name).digest('hex') });
const route = (engine: NativeEngineId) => ({ agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId, engine });
function hosted(t: TestContext, engine: NativeEngineId) {
  const codex = engine === 'codex';
  const enrolled = new Set(['a', 'b']);
  const tasks: Promise<unknown>[] = [];
  const waitUntil = (work: Promise<unknown>) => tasks.push(work);
  const settle = async () => { while (tasks.length) await Promise.all(tasks.splice(0)); };
  const owners = new Map<string, InstanceType<typeof EngineOwner>>();
  const seats = new Map<string, EngineMemory>();
  const engines = new Map<string, InstanceType<typeof NativeEngine>>();
  const fixtures = new Map<string, ReturnType<typeof setup>>();
  const sends: string[] = [];
  const names = new Map<string, string>();
  const renders: string[] = [];
  const ready = Promise.withResolvers<void>();
  t.after(() => ready.resolve());
  const outbound = engineOutbound({ now: Date.now, async fetch(input, init) {
    const auth = new Headers(input instanceof Request ? input.headers : init?.headers);
    sends.push(auth.get('authorization')!);
    const events = codex ? [{ type: 'response.completed', response: { id: 'resp_1', status: 'completed',
      usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, total_tokens: 3 } } }] : [
      { type: 'message_start', message: { id: 'msg', usage: { input_tokens: 1 } } },
      { type: 'message_delta', usage: { output_tokens: 2 } },
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  } });
  const env = {
    ...many, CHICKPEA_ENGINE_OWNER_CAP: '3', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 20_000_000),
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: 'fixture', CHICKPEA_CREDENTIAL_KEY_FIXTURE: ring.keys.fixture,
    get NATIVE_ENGINE_CLAUDE_TOKEN(): never { throw new Error('operator'); },
    get NATIVE_ENGINE_CODEX_AUTH(): never { throw new Error('operator'); },
    ENGINE_OWNER: { idFromName: id, getByName: owner },
    ENGINE: { idFromName: id, idFromString: String, getByName: object,
      get: (key: unknown) => object(names.get(String(key))!) },
  };
  function owner(name: string): InstanceType<typeof EngineOwner> {
    if (!seats.has(name)) seats.set(name, new EngineMemory());
    if (!owners.has(name)) owners.set(name, new EngineOwner({
      id: id(name), storage: seats.get(name), waitUntil, blockConcurrencyWhile: (work: () => unknown) => work(),
    } as never, env));
    return owners.get(name)!;
  }
  function object(name: string): InstanceType<typeof NativeEngine> {
    names.set(String(id(name)), name);
    if (!fixtures.has(name)) {
      const f = setup(t, async () => ({
        async execute(input, permit) {
          await permit();
          if (!input.reads.length) return 'Summary.';
          await ready.promise;
          return input.reads[0]!.call({ file: 'file:1', page: 2 });
        },
        async stop() { return true; }, async erase() {},
      }));
      f.container.state.render = async () => { renders.push(name); return jpeg.slice(); };
      fixtures.set(name, f);
    }
    const f = fixtures.get(name)!;
    if (!engines.has(name)) engines.set(name, new NativeEngine({
      id: id(name), storage: f.storage, container: f.container.api, waitUntil, blockConcurrencyWhile: (work: () => Promise<void>) => waitUntil(work()),
      exports: { EngineOutbound: ({ props }: { props: unknown }) => ({ props, fetch: (r: Request) => outbound(r, env, props) }) },
    } as never, env as never));
    return engines.get(name)!;
  }
  const scoped = (installationId: string) => scopeInstallationEnv({ ...many, ENGINE: {
    ...env.ENGINE, get: (key: ReturnType<typeof id>) => object(key.name),
  } }, { installationId });
  const ref = (installation: string, job = turn.turnJobId) => engineSandboxId(job, installation);
  const payer = (installation: string) => engineOwnerId(turn.ownerMembershipId, installation);
  const pool = (installation: string) => (seats.get(payer(installation))!.value as { pool: Pool }).pool;
  const subject = { ...turn, engine, apiModel: codex ? binding.model : turn.apiModel };
  const command = { ...startCommand, turn: { ...startCommand.turn, reads: [
    { ...(codex ? binding.tools : startCommand.turn.reads)[0]!, name: 'read_slack_file' },
  ] } };
  async function member(installationId: string): Promise<EngineMember | undefined> {
    if (codex) return;
    const scope = { installationId, membershipId: turn.ownerMembershipId, engine: 'claude-code' as const };
    return { ...await sealEngineCredential(ring, scope, 'fabricated-' + installationId), scope, authorizedAt: Date.now() };
  }
  const post = (placeholder: string) => new Request(codex ? endpoint : 'https://api.anthropic.com' + messages.url, {
    method: 'POST', headers: { ...codex ? headers : messages.headers, authorization: 'Bearer ' + placeholder },
    body: JSON.stringify(codex ? { ...defaultBody,
      tools: defaultBody.tools.map(tool => ({ ...tool, name: 'read_slack_file' })),
      input: defaultBody.input.map(entry => entry.type === 'function_call' ? { ...entry, name: 'read_slack_file' } : entry),
    } : messages.body),
  });
  enrollment.configureEngineEnrollment(installation => enrolled.has(installation) ? {
    routes: [route(engine)],
  } : undefined);
  t.after(() => enrollment.configureEngineEnrollment(undefined));
  return { scoped, subject, member, command, payer, ref, object, fixtures, engines, seats, owner, pool, settle,
    post, sends, renders, enrolled, env, outbound, ready };
}

{
  const engine = 'claude-code' as const;
  test(engine + ' isolates identical jobs, owner pools, attached spares, renders, restores, spends and cleanup', async t => {
    const l = hosted(t, engine);
    for (const installation of ['a', 'b']) {
      const owner = l.payer(installation);
      await l.owner(owner).pop(owner, l.ref(installation, 'seed'), engine, Date.now() + 12_000);
    }
    await l.settle();
    const start = async (installation: string) => {
      const host = engineHost(l.scoped(installation), turn.turnJobId);
      const member = await l.member(installation);
      assert.ok(host.authorizeSource!(member, installation));
      const owner = l.payer(installation);
      assert.ok(l.pool(installation).slots.length, 'scoped spare');
      const spare = slotName(l.pool(installation).slots[0]!.ticket);
      assert.ok((await host.prepare(l.subject)).ok, 'scoped prepare');
      const { commandDigests } = await import('../src/agents/submission-digest.ts');
      const expiresAt = Date.now() + 60_000;
      const seed = engineHost(l.scoped(installation), turn.turnJobId).open(l.subject, expiresAt).job;
      const early = { executionId: seed.submissionId, permit: 1 as const, expiresAt, lastInputAt: Date.now(),
        attachBy: Date.now() + 10_000, digests: commandDigests(seed, l.command) };
      const claim = { op: 'claim' as const, turn: l.subject, request: { job: seed, command: l.command }, attachBy: early.attachBy };
      const rpc = connectEngine(l.scoped(installation), l.ref(installation));
      assert.ok((await rpc.engineLink(member ? { ...claim, member } : claim)).ok);
      const session = host.open(l.subject, undefined, undefined, early);
      assert.equal(session.job.hostId, l.ref(installation));
      await session.exchange({ job: session.job, command: l.command });
      const f = l.fixtures.get(spare)!;
      const grant = f.grant()!;
      assert.equal(grant.installationId, installation);
      assert.ok(grant.consumer);
      const handler = f.container.calls.https[0] as unknown as { props: object; fetch(r: Request): Promise<Response> };
      return { host, owner, spare, f, session, handler, grant, member };
    };
    const [a, b] = await Promise.all([start('a'), start('b')]);
    assert.notEqual(a.spare, b.spare);
    assert.notEqual(a.owner, b.owner);
    assert.equal(l.seats.size, 2);
    for (const { owner, grant } of [a, b]) {
      const ledger = l.seats.get(owner)!.value as { held: Map<string, unknown> };
      assert.deepEqual([...ledger.held.keys()], [grant.job.hostId]);
    }
    const target = l.object(b.spare);
    const placeholder = b.grant.placeholder;
    l.enrolled.delete('b');
    assert.equal((await b.handler.fetch(l.post(placeholder))).status, 520);
    assert.equal((await target.engineEgress({ op: 'check', placeholder, installationId: 'b' })).allow, false);
    l.enrolled.add('b');
    assert.equal((await b.handler.fetch(l.post(a.grant.placeholder))).status, 520);
    assert.equal((await l.outbound(l.post(placeholder), l.env, { ...b.handler.props, installationId: 'a' })).status, 520);
    for (const call of [{ op: 'check' }, { op: 'spend', model: l.subject.apiModel, ...(b.member ? { acceptsMember: true as const } : {}) }, { op: 'report',
      report: { seq: 1, responseId: '', state: 'unknown', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }] as const) {
      assert.equal((await target.engineEgress({ ...call, placeholder, installationId: 'a' })).allow, false);
    }
    assert.equal(b.f.grant()!.spent, 0);
    assert.deepEqual(l.sends, []);
    await Promise.all([a, b].map(async ({ handler, grant }) => {
      const response = await handler.fetch(l.post(grant.placeholder));
      assert.equal(response.status, 200);
      await response.text();
      assert.equal((await handler.fetch(l.post(grant.placeholder))).status, 520);
    }));
    assert.deepEqual(l.sends.sort(), ['Bearer fabricated-a', 'Bearer fabricated-b']);
    const report = b.f.grant()!.report!;
    assert.equal(report.state, 'final');
    assert.equal((await target.engineEgress({ op: 'report', placeholder, report, installationId: 'a' })).allow, false);
    assert.ok((await target.engineEgress({ op: 'report', placeholder, report, installationId: 'b' })).allow);
    l.ready.resolve();
    const { job } = b.session;
    const wrong = { installationId: 'a' };
    const release = { op: 'release' as const, first: job, opened: [job.submissionId], turn: l.subject };
    const claim = { op: 'claim' as const, turn: l.subject, request: { job, command: l.command } };
    const relay = l.object(l.ref('b'));
    const before = structuredClone(b.f.storage.value);
    assert.equal((await target.spare({ op: 'vacant', ...wrong })).ok, false);
    const bound = l.pool('b').bindings.get(l.ref('b'))!;
    const crossed = { ...bound.ticket, owner: a.owner };
    for (const op of ['drop', 'fill', 'probe'] as const) assert.equal((await target.spare({ op, ticket: crossed })).ok, false);
    await assert.rejects(async () => l.owner(b.owner).inspectSlot(crossed));
    await assert.rejects(async () => l.owner(b.owner).pop(b.owner, l.ref('a'), engine, Date.now() + 1000));
    for (const call of [release, claim, { ...claim, consumer: randomUUID(), attachBy: Date.now() + 5000 },
      { ...claim, replaces: job.submissionId }, ...['poll', 'permit', 'stop', 'erase'].map(kind =>
        ({ op: 'exchange', request: { job, command: kind === 'permit' ? { kind, seq: 1 } : { kind } } }))]) {
      assert.equal((await relay.engineLink({ ...call, ...wrong } as EngineLinkCall)).ok, false);
    }
    assert.deepEqual(b.f.storage.value, before);
    const foreign = structuredClone(b.f.storage.value);
    b.f.storage.value = structuredClone(a.f.storage.value);
    await assert.rejects(target.alarm());
    b.f.storage.value = foreign;
    assert.equal(b.f.container.calls.killed, 0);
    await assert.rejects(async () => l.owner(b.owner).release(l.ref('a'), a.grant.job.submissionId));
    await assert.rejects(async () => l.owner(b.owner).claim(l.ref('a'), Date.now() + 1000, 3, randomUUID()));
    if (a.member) assert.equal((await relay.engineLink({ ...claim, installationId: 'b', member: a.member })).ok, false);
    l.engines.delete(b.spare);
    l.engines.delete(l.ref('b'));
    await l.settle();
    const poll = () => b.session.exchange({ job, command: { kind: 'poll' } });
    let progress = readProgress(job, await poll());
    for (let i = 0; i < 3 && progress.kind === 'running'; i++) progress = readProgress(job, await poll());
    assert.ok(progress.kind === 'read');
    const pdf = new TextEncoder().encode('%PDF-1.7 synthetic');
    const slot = (b.f.storage.value as EngineRecord).slot;
    assert.ok(slot.phase === 'active');
    const render = { op: 'render' as const, ...wrong, consumer: b.grant.consumer!, job,
      boot: slot.boot, seq: progress.seq, pdf, page: 2, pages: 2 };
    assert.equal((await l.object(l.ref('b')).engineLink(render)).ok, false);
    assert.deepEqual(await b.session.renderPage!(progress.seq, pdf, 2, 2), jpeg);
    assert.deepEqual(l.renders, [b.spare]);
    assert.ok(await b.host.release());
    await l.settle();
    assert.equal(b.f.container.calls.killed, 1);
    assert.equal(a.f.container.calls.killed, 0);
    l.enrolled.delete('a');
    await l.object(a.spare).alarm();
    await l.settle();
    assert.equal(a.f.container.calls.killed, 1);
    const ledger = l.seats.get(a.owner)!;
    const prior = structuredClone(l.seats.get(b.owner)!.value);
    await l.owner(a.owner).alarm();
    await l.settle();
    assert.deepEqual(l.seats.get(b.owner)!.value, prior);
    assert.equal((ledger.value as { held?: Map<string, unknown> } | undefined)?.held?.size ?? 0, 0);
    assert.equal(b.f.container.calls.killed, 1);
  });

  test(engine + ' keeps both summary launches on the authorized Slack installation', async t => {
    const l = hosted(t, engine);
    const { openEngineTurn } = await import('../src/agents/engine-turn.ts');
    const { plan } = await fixture(t, true, engine);
    const runtimePlan = { ...plan, agentId: turn.agentId, actorMembershipId: turn.ownerMembershipId,
      installation: { version: 1 as const, installationId: 'a' } };
    const member = await l.member('a');
    const { instanceId, turnJobId, flueSubmissionId: submissionId } = turn;
    enrollment.configureInstallationAdmission(async () => 'admitted');
    t.after(() => enrollment.configureInstallationAdmission(undefined));
    const slack = openEngineTurn({ env: l.scoped('a'), instanceId, submissionId, turnJobId, plan: runtimePlan, authority: {
      route: () => route(engine),
      staged: () => ({ instanceId, submissionId, turnJobId, runtimePlan }) as never,
      check: async () => member ? { kind: 'member', member } : { kind: 'installation', installationId: 'a' },
    } });
    try {
      for (const launches of [1, 2]) {
        const step = await slack.harness.step([], new AbortController().signal, undefined,
          { instructions: 'Summarize.', message: 'Order?', reads: [] });
        assert.equal(step.kind, 'answer');
        const grant = l.fixtures.get(l.ref('a'))!.grant()!;
        assert.equal(grant.installationId, 'a');
        assert.equal(grant.launches, launches);
        assert.equal(grant.session, 'erased');
      }
    } finally { await slack.close(); }
    assert.equal(l.seats.has(l.payer('b')), false);
  });

  test(engine + ' scopes scheduled launch, replacement, Stop and receipt recovery', async t => {
    const l = hosted(t, engine);
    const target = { occurrenceId: occurrenceId('same'), instanceId: turn.instanceId, submissionId: turn.flueSubmissionId,
      agentId: turn.agentId, engine, model: 'anthropic/' + l.subject.apiModel,
      firstJobId: randomUUID(), expiresAt: Date.now() + 60_000, runsAsMembershipId: turn.ownerMembershipId };
    const a = occurrenceHost(l.scoped('a'), target);
    const b = occurrenceHost(l.scoped('b'), target);
    const first = a.open();
    assert.notEqual(first.job.hostId, b.open().job.hostId);
    l.ready.resolve();
    assert.ok(a.authorizeSource(await l.member('a'), 'a'));
    for (const link of [first, undefined]) {
      const session = link ?? a.open();
      const { job } = session;
      await session.exchange({ job, command: l.command });
      await session.exchange({ job, command: { kind: 'permit', seq: 1 } });
      const grant = l.fixtures.get(job.hostId)!.grant()!;
      assert.equal(grant.installationId, 'a');
      assert.equal(grant.launches, link ? 1 : 2);
      if (!link) break;
      await session.exchange({ job, command: { kind: 'stop' } });
      await session.exchange({ job, command: { kind: 'erase' } });
    }
    assert.ok(await occurrenceHost(l.scoped('a'), target).stop());
    await l.settle();
    assert.ok(await a.stop());
  });
}

test('only scoped enrollment enables a route and a missing scope never inherits the deployment list', async t => {
  const l = hosted(t, 'claude-code');
  const a = l.scoped('a');
  const b = l.scoped('b');
  l.enrolled.delete('b');
  assert.deepEqual(deploymentRoute(a, turn.agentId), route('claude-code'));
  const poison = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([route('claude-code')]) };
  for (const env of [b, many, { ...b, ...poison }]) {
    assert.equal(deploymentRoute(env, turn.agentId), undefined);
    if (env === many) assert.throws(() => connectEngine(env, l.ref('b')));
    else assert.equal((await engineHost(env, turn.turnJobId).prepare(turn)).ok, false);
  }
  assert.throws(() => connectEngine({ ...many, ENGINE: a.ENGINE }, l.ref('a')));
  assert.throws(() => connectEngine(a, l.ref('b')));
  enrollment.configureEngineEnrollment(undefined);
  assert.equal(deploymentRoute(a, turn.agentId), undefined);
  assert.equal((await engineHost(a, turn.turnJobId).prepare(turn)).ok, false);
});

test('older companion cannot acknowledge a hosted claim but standalone keeps its old wire and address', async t => {
  const l = hosted(t, 'claude-code');
  const calls: EngineLinkCall[] = [];
  const ENGINE = { idFromName: String, get: () => ({ async engineLink(call: EngineLinkCall) {
    calls.push(call);
    return { ok: true, spent: 0 };
  } }) };
  const legacy = engineHost({ ENGINE, CHICKPEA_NATIVE_ENGINES: '[]' }, turn.turnJobId);
  const first = legacy.open(l.subject);
  await first.exchange({ job: first.job, command: l.command });
  assert.equal(first.job.hostId, engineSandboxId(turn.turnJobId));
  const scoped = engineHost({ ...l.scoped('a'), ENGINE }, turn.turnJobId).open(l.subject);
  await assert.rejects(scoped.exchange({ job: scoped.job, command: l.command }));
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.installationId, 'a');
});

test('an older companion cannot acknowledge a standalone Codex claim at its legacy address', async t => {
  const l = hosted(t, 'codex');
  const ENGINE = { idFromName: String, get: () => ({ async engineLink() { return { ok: true, spent: 0 }; } }) };
  const legacy = engineHost({ ...operatorMode, ENGINE, CHICKPEA_NATIVE_ENGINES: '[]' }, turn.turnJobId);
  const first = legacy.open(l.subject);
  await assert.rejects(first.exchange({ job: first.job, command: l.command }));
  assert.equal(first.job.hostId, engineSandboxId(turn.turnJobId));
});

test('only the enrolled installation can connect its member and load its own catalog', async t => {
  const f = await fixture(t);
  const env = (installationId: string) => scopeInstallationEnv({ ...f.env, ...many }, { installationId });
  const a = env('a'), b = env('b');
  enrollment.configureEngineEnrollment(id => id === 'a' ? { routes: [
    { agentId: f.agent.id, ownerMembershipId: f.payer, engine: 'claude-code' },
  ] } : undefined);
  t.after(() => enrollment.configureEngineEnrollment(undefined));
  const actor = { ...f.stores.identity.getMembership(f.payer)!, membershipId: f.payer };
  const status = (scope: typeof a) => engineConnection(f.db, f.stores, scope, { actor, kind: 'status' });
  assert.deepEqual(status(b), { error: 'forbidden' });
  assert.deepEqual(status(a), { status: { state: 'disconnected', version: null } });
  const { rejectEngineCredential } = await import('../src/config/engine-source.ts');
  const { rejectionId } = await import('../src/sandbox/native/engine-rejection.ts');
  const scope = { installationId: 'a', engine: 'claude-code' as const, membershipId: f.payer };
  const sealed = await sealEngineCredential(ring, scope, 'fabricated');
  const save = (installationId: string) => engineConnection(f.db, f.stores, a, { actor, kind: 'save',
    expectedVersion: null, prepared: { installationId, expectedRevision: null }, sealed });
  assert.deepEqual(save('b'), { error: 'conflict' });
  assert.ok('status' in save('a'));
  const rejected = rejectionId({ scope, ...sealed });
  assert.throws(() => rejectEngineCredential(f.stores, b, f.payer, rejected));
  const settings = (await import('../src/state/tag-state-stores.ts')).localGatewayAppStores(f.stores).settings;
  await installHostedPin(settings);
  await loadEngineCatalog(f.agent.id, settings, a);
  const funding = f.stores.config.turnFunding(f.agent.id);
  assert.ok(funding.kind === 'engine');
  assert.ok(turnPayer(a, f.agent.id, { ...funding, modelPin: hostedPin })?.route);
  assert.equal(turnPayer(b, f.agent.id, funding)?.route, undefined);
  enrollment.configureEngineEnrollment(() => ({ routes: [
    { agentId: f.agent.id, ownerMembershipId: f.payer, engine: 'claude-code' },
  ] }));
  assert.equal(turnPayer(b, f.agent.id, { ...funding, modelPin: hostedPin })?.reason, 'model');
  assert.equal(rejectEngineCredential(f.stores, b, f.payer, rejected), false);
  assert.equal(rejectEngineCredential(f.stores, a, f.payer, rejected), true);
  enrollment.configureEngineEnrollment(undefined);
  assert.deepEqual(status(a), { error: 'forbidden' });
});

test('Admin, sign-in reader and provider policy require enrollment for this installation and creator', async t => {
  const l = hosted(t, 'claude-code');
  const { Hono } = await import('hono');
  const { claudeConnection } = await import('../src/admin/engine-connection.ts');
  const { agentFunding } = await import('../src/admin/agent-funding.ts');
  const { createModelAccessInterceptor, modelAccessRequest } = await import('../src/config/model-access.ts');
  const actor = { membershipId: turn.ownerMembershipId, userId: 'u', organizationId: 'o', credentialId: 'session',
    machine: false, role: 'owner', correlationId: 'request', authenticatorKind: 'better_auth' } as const;
  const app = new Hono();
  app.get('/connection', c => claudeConnection(c, actor));
  app.put('/funding/:id', c => agentFunding(c, actor, {} as never));
  enrollment.configureInstallationAdmission(async () => 'admitted');
  t.after(() => enrollment.configureInstallationAdmission(undefined));
  const probe = async (installation: string, allowed: boolean) => {
    const env = l.scoped(installation);
    assert.equal((await app.request('/connection?probe', {}, env)).status, allowed ? 400 : 403);
    assert.equal((await app.request('/funding/' + turn.agentId, { method: 'PUT' }, env)).status, allowed ? 400 : 403);
    const owner = l.payer(installation);
    if (!allowed) {
      await assert.rejects(async () => l.owner(owner).claim(l.ref(installation), Date.now() + 1000, 3, randomUUID()));
      const object = l.object(l.ref(installation));
      const result = await object.engineLink({ op: 'prepare', engine: 'claude-code', turn, readyBy: Date.now() + 5000, installationId: installation });
      assert.equal(result.ok, false);
      assert.equal((await l.outbound(l.post('fabricated'), l.env, { containerId: String(id(l.ref(installation))),
        engine: 'claude-code', installationId: installation })).status, 520);
      assert.equal(l.fixtures.get(l.ref(installation))!.container.calls.started.length, 0);
    }
    const intercept = createModelAccessInterceptor({
      lookup: async () => ({ env, engineModel: 'claude-code/' + turn.apiModel, agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId }),
      installationGrants: async () => assert.fail('workspace model'),
    });
    const context = { instanceId: 'i', submissionId: 's', agentName: 'chickpea-slack-v2' };
    const attempt = () => intercept({ type: 'agent', operationId: 'op', operationKind: 'prompt' }, context, () =>
      intercept({ type: 'model', turnId: 't' }, context, async () => {
        const model = { provider: 'claude-code', id: turn.apiModel } as import('@earendil-works/pi-ai').Model<'anthropic-messages'>;
        assert.throws(() => modelAccessRequest('anthropic', model, undefined));
        modelAccessRequest('claude-code', model, undefined);
      }));
    if (allowed) await attempt();
    else await assert.rejects(attempt());
  };
  l.enrolled.delete('b');
  await probe('b', false);
  await probe('a', true);
  enrollment.configureEngineEnrollment(undefined);
  await probe('a', false);
});

test('early dispatch and independent release use the same scoped address as the later consumer', async t => {
  const l = hosted(t, 'claude-code');
  const { stageAndStart, releaseEarly } = await import('../src/slack/early-engine.ts');
  const { submissionDigests } = await import('../src/agents/submission-digest.ts');
  const { plan } = await fixture(t);
  const member = await l.member('a');
  const body = { instructions: 'Reply.', user: 'Order?', tools: [], signals: { harness: 'claude-code', model: plan.model, effort: null } };
  const calls: EngineLinkCall[] = [];
  const env = { ...l.scoped('a'), CF_VERSION_METADATA: { id: 'build' },
    ENGINE: { idFromName: String, get: (name: string) => ({ async engineLink(call: EngineLinkCall) {
      assert.equal(name, l.ref('a'));
      calls.push(call);
      return { ok: true, found: 'parked', installationId: 'a', member: true };
    } }) },
    TAG_STATE: { getByName: () => ({ engineStart: async ({ early }: { early: unknown }) => ({ ok: true, value: { early, member } }) }) },
  };
  enrollment.configureInstallationAdmission(async () => 'admitted');
  t.after(() => enrollment.configureInstallationAdmission(undefined));
  const runtimePlan = { ...plan, agentId: turn.agentId, actorMembershipId: turn.ownerMembershipId, installation: { version: 1 as const, installationId: 'a' } };
  const input = { env, state: {}, firstStart: { runner: true, creator: true, person: true, attempt: 1, stopped: () => false } } as unknown as Parameters<typeof stageAndStart>[0];
  const staged = { turnJobId: turn.turnJobId, instanceId: turn.instanceId, submissionId: turn.flueSubmissionId, runtimePlan,
    shadow: { reason: 'static_if_same_build', lastInputAt: Date.now(), renderMs: 1, digests: submissionDigests(body) },
  } as Parameters<typeof stageAndStart>[1];
  try {
    await stageAndStart(input, staged, runtimePlan, body, true, async build => build, { attachBy: Date.now() + 10_000, expiresAt: Date.now() + 60_000 });
    assert.ok(staged.early);
    await assert.rejects(releaseEarly(l.scoped('b'), runtimePlan, { turnJobId: turn.turnJobId, instanceId: turn.instanceId,
      submissionId: turn.flueSubmissionId, early: staged.early }, 'stop'));
    await releaseEarly(env, runtimePlan, { turnJobId: turn.turnJobId, instanceId: turn.instanceId,
      submissionId: turn.flueSubmissionId, early: staged.early }, 'stop');
    assert.deepEqual(calls.map(c => [c.op, c.installationId]), [['prepare', 'a'], ['claim', 'a'], ['release', 'a']]);
  } finally { input.pendingStart?.finish(); }
});

test('standalone authority carries the stored installation without changing the job address', async t => {
  const f = await fixture(t, true, 'codex');
  const { authorizeEngineSource } = await import('../src/config/engine-source.ts');
  const installationId = 'deployment_' + 'q'.repeat(32);
  f.stores.settings.setSetting('slack.gateway.deploymentIdentity.v1', JSON.stringify({ version: 1, deploymentId: installationId }));
  const result = authorizeEngineSource(f.stores, { ...f.env, ...operatorMode }, f.slack, true);
  assert.deepEqual(result, { kind: 'installation', installationId });
  const r = setup(t);
  const host = engineHost(undefined, turn.turnJobId, { sandbox: { engineLink: r.link } });
  assert.ok(host.authorizeSource!(undefined, installationId));
  const session = host.open(turn);
  assert.equal(session.job.hostId, engineSandboxId(turn.turnJobId));
  await session.exchange({ job: session.job, command: startCommand });
  assert.equal(r.grant()?.deploymentId, installationId);
  const wrong = { deploymentId: 'other' };
  const { job } = session;
  assert.equal((await r.link({ ...wrong, op: 'exchange', request: { job, command: { kind: 'stop' } } })).ok, false);
  assert.equal((await r.link({ ...wrong, op: 'release', first: job, turn, opened: [job.submissionId] })).ok, false);
  assert.ok(!host.authorizeSource!(undefined, 'other'));
  assert.ok(await host.release());

  const legacy = setup(t);
  const opened = await legacy.started();
  assert.equal(legacy.grant()?.deploymentId, undefined);
  legacy.restart();
  const cleanup: Promise<void>[] = [];
  Object.assign(legacy.deps, { defer: (task: () => Promise<void>) => cleanup.push(task()) });
  assert.ok((await legacy.link({ op: 'release', first: opened.job, opened: [opened.job.submissionId], turn, deploymentId: installationId })).ok);
  await Promise.all(cleanup);
  assert.equal(legacy.container.calls.killed, 1);
});

test('the state owner uses its installation for synchronous funding, catalog and schedule decisions', async t => {
  const f = await fixture(t);
  const { buildTagStateStores } = await import('../src/state/tag-state-stores.ts');
  const { scheduleRoute } = await import('../src/slack/turn-payer.ts');
  const { CfConfigStore } = await import('../src/config/cf-state-proxies.ts');
  const env = (installationId: string) => scopeInstallationEnv({ ...many, ENGINE: f.env.ENGINE }, { installationId });
  const stores = buildTagStateStores(f.db, env('b'), { gatewayLeaseOwner: 'test' });
  const route = { agentId: f.agent.id, engine: 'claude-code' as const, ownerMembershipId: f.payer };
  const allowed = new Set(['a']);
  enrollment.configureEngineEnrollment(id => allowed.has(id) ? { routes: [route] } : undefined);
  t.after(() => enrollment.configureEngineEnrollment(undefined));
  const scope = { installationId: 'b', membershipId: f.payer, engine: route.engine };
  const sealed = await sealEngineCredential(ring, scope, 'fabricated');
  stores.settings.replaceEncryptedCredentialRevision({ ...sealed, key: CLAUDE_CREDENTIAL_PREFIX + f.payer, expectedRevision: null });
  const funding = await stores.config.getAgentFunding(f.agent.id, f.payer);
  const change = { agentId: f.agent.id, actorMembershipId: f.payer, expectedRevision: (await stores.config.getAgent(f.agent.id)).revision,
    expectedComparison: funding.comparison, choice: { kind: 'ordinary' as const } };
  assert.deepEqual(await stores.config.changeAgentFunding(change), { outcome: 'refused', reason: 'forbidden' });
  assert.equal(stores.config.scheduleRoute(f.agent.id, f.payer), 'unavailable');
  allowed.add('b');
  assert.equal(stores.config.scheduleRoute(f.agent.id, f.payer), 'engine');
  const proxy = new CfConfigStore({
    configGetAgentFunding: async () => ({ ok: true, value: structuredClone(funding) }),
  } as never, env('b'));
  const scoped = await proxy.getAgentFunding(f.agent.id, f.payer);
  assert.equal(scheduleRoute(f.agent.id, f.payer, scoped), 'engine');
  allowed.delete('b');
  assert.equal(scheduleRoute(f.agent.id, f.payer, scoped), 'unavailable');
  assert.throws(() => buildTagStateStores(f.db, env('a'), { gatewayLeaseOwner: 'test' }));
});

for (const stored of [false, true]) test('standalone Slack and occurrence authority with stored identity = ' + stored, async t => {
  const f = await fixture(t, true, 'codex');
  const { authorizeEngineSource } = await import('../src/config/engine-source.ts');
  const { engineAuthorityVia } = await import('../src/config/cf-state-proxies.ts');
  const { executionReply, lookupOccurrenceExecution } = await import('../src/routines/engine-execution.ts');
  const installationId = 'deployment_' + 'q'.repeat(32);
  if (stored) f.stores.settings.setSetting('slack.gateway.deploymentIdentity.v1', JSON.stringify({ version: 1, deploymentId: installationId }));
  const stub = {
    async engineAuthority(subject: typeof f.slack | typeof f.subject, scoped: boolean) {
      const decision = authorizeEngineSource(f.stores, f.env, subject, scoped);
      return { ok: true, value: subject.kind === 'occurrence' ? { kind: 'occurrence', v: 1, decision } : decision };
    },
    async routinesExecute(request: Parameters<typeof executionReply>[1]) {
      return { ok: true, value: executionReply(f.stores.routines, request) };
    },
  } as never;
  const occurrence = await lookupOccurrenceExecution(stub, f.subject.instanceId, f.subject.submissionId);
  assert.ok(occurrence);
  const expected = stored ? { kind: 'installation', installationId } : 'allowed';
  assert.deepEqual([await engineAuthorityVia(stub, f.slack), await occurrence.check()], [expected, expected]);
});

test('enrollment requires an environment even when tenancy is undeclared', () => {
  assert.equal(enrollment.engineEnrolled(undefined), false);
  assert.equal(enrollment.engineEnrolled({}), true);
  assert.equal(enrollment.engineEnrolled({ CHICKPEA_TENANCY: 'standalone' }), true);
  assert.equal(enrollment.engineEnrolled(many), false);
});

test('an offered hosted Codex route cannot enroll, start, spend or select a seat', async t => {
  const l = hosted(t, 'codex');
  Object.assign(l.env, { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on' });
  const env = l.scoped('a');
  const owner = l.payer('a');
  const target = l.object(l.ref('a'));
  const { launchGrant, placeholder } = await import('../src/sandbox/native/engine-grant.ts');
  const { createModelAccessInterceptor, modelAccessRequest } = await import('../src/config/model-access.ts');
  assert.equal(enrollment.engineEnrolled(env, route('codex')), false);
  assert.equal(enrollment.enginesConfigured(env), false);
  assert.equal(deploymentRoute(env, turn.agentId), undefined);
  assert.deepEqual(enrollment.companionEnrollment('installation', 'a')?.routes, []);
  await assert.rejects(async () => l.owner(owner).pop(owner, l.ref('a'), 'codex', Date.now() + 5000));
  await assert.rejects(async () => l.owner(owner).claim(l.ref('a'), Date.now() + 5000, 3, randomUUID()));
  const host = engineHost(env, turn.turnJobId);
  assert.equal((await host.prepare(l.subject)).ok, false);
  const session = host.open(l.subject);
  const request = { job: session.job, command: l.command };
  const claim = { op: 'claim' as const, turn: l.subject, installationId: 'a', request };
  assert.equal(launchGrant(claim, 'key', session.job.expiresAt), 'no_grant');
  assert.equal((await target.engineLink({ op: 'prepare', turn: l.subject, engine: 'codex', readyBy: Date.now() + 5000, installationId: 'a' })).ok, false);
  assert.equal((await target.engineLink(claim)).ok, false);
  await assert.rejects(session.exchange(request));
  assert.equal(l.fixtures.get(l.ref('a'))!.container.calls.started.length, 0);
  const get = t.mock.method(l.env.ENGINE, 'get');
  const response = await l.outbound(l.post(placeholder(l.subject)), l.env, {
    containerId: String(id(l.ref('a'))), engine: 'codex', installationId: 'a',
  });
  assert.equal(response.status, 520);
  assert.equal(get.mock.callCount(), 0);
  assert.deepEqual(l.sends, []);
  const intercept = createModelAccessInterceptor({
    lookup: async () => ({ env, engineModel: 'codex/' + binding.model, agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId }),
    installationGrants: async () => assert.fail('workspace model'),
  });
  enrollment.configureInstallationAdmission(async () => 'admitted');
  t.after(() => enrollment.configureInstallationAdmission(undefined));
  const next = t.mock.fn(async () => {});
  const context = { instanceId: 'i', submissionId: 's', agentName: 'chickpea-slack-v2' };
  const operation = { type: 'agent', operationId: 'op', operationKind: 'prompt' } as const;
  await intercept(operation, context, async () => {
    assert.throws(() => modelAccessRequest('codex', { provider: 'codex', id: binding.model } as never, undefined));
    await assert.rejects(intercept({ type: 'model', turnId: 't' }, context, next));
  });
  assert.equal(next.mock.callCount(), 0);
});

test('hosted Codex summaries, early probes, scheduled claims and replacements refuse even alongside Claude', async t => {
  const l = hosted(t, 'codex');
  const env = l.scoped('a');
  enrollment.configureEngineEnrollment(() => ({ routes: [route('codex'), { ...route('claude-code'), agentId: 'other' }] }));
  assert.equal(enrollment.engineEnrolled(env, { engine: 'claude-code' }), true);
  assert.equal(deploymentRoute(env, turn.agentId), undefined);
  const host = engineHost(env, turn.turnJobId);
  const occurrence = occurrenceHost(env, { occurrenceId: occurrenceId('same'), instanceId: turn.instanceId, submissionId: turn.flueSubmissionId,
    agentId: turn.agentId, engine: 'codex', model: 'openai/' + binding.model, firstJobId: randomUUID(),
    expiresAt: Date.now() + 60_000, runsAsMembershipId: turn.ownerMembershipId });
  const link = t.mock.method(NativeEngine.prototype, 'engineLink');
  const rpc = connectEngine(env, l.ref('a'));
  assert.equal((await rpc.engineLink({ op: 'prepare', turn: l.subject, engine: 'codex', probe: true, readyBy: Date.now() + 5000 })).ok, false);
  for (const session of [host.open(l.subject), host.open(l.subject), occurrence.open(), occurrence.open()]) {
    await assert.rejects(session.exchange({ job: session.job, command: l.command }));
  }
  assert.equal(l.seats.size, 0);
  assert.equal(link.mock.callCount(), 0);
});

for (const removed of ['agent', 'installation', 'reader']) {
  for (const kind of ['Slack', 'early', 'scheduled']) test(kind + ' cleanup survives removal of the ' + removed, async t => {
    const l = hosted(t, 'claude-code');
    const env = l.scoped('a');
    const member = (await l.member('a'))!;
    const host = engineHost(env, turn.turnJobId);
    const scheduled = occurrenceHost(env, { occurrenceId: occurrenceId('same'), instanceId: turn.instanceId,
      submissionId: turn.flueSubmissionId, agentId: turn.agentId, engine: 'claude-code', model: 'anthropic/' + turn.apiModel,
      firstJobId: randomUUID(), expiresAt: Date.now() + 60_000, runsAsMembershipId: turn.ownerMembershipId });
    const active = kind === 'scheduled' ? scheduled : host;
    assert.ok(active.authorizeSource!(member, 'a'));
    const subject = kind === 'scheduled' ? scheduled.turn : l.subject;
    const session = kind === 'scheduled' ? scheduled.open() : host.open(subject);
    const { job } = session;
    const target = l.object(job.hostId);
    const request = { job, command: l.command };
    const prepare = { op: 'prepare' as const, engine: 'claude-code' as const, turn: subject, readyBy: Date.now() + 10_000 };
    const claim = { op: 'claim' as const, turn: subject, member, request };
    let engine = l.fixtures.get(job.hostId)!;
    if (kind === 'early') {
      const owner = l.payer('a');
      await l.owner(owner).pop(owner, l.ref('a', 'seed'), 'claude-code', Date.now() + 12_000);
      await l.settle();
      const spare = slotName(l.pool('a').slots[0]!.ticket);
      const rpc = connectEngine(env, l.ref('a'));
      assert.ok((await rpc.engineLink(prepare)).ok);
      assert.ok((await rpc.engineLink({ ...claim, attachBy: prepare.readyBy })).ok);
      engine = l.fixtures.get(spare)!;
    } else {
      await session.exchange(request);
      await session.exchange({ job, command: { kind: 'permit', seq: 1 } });
    }
    const grant = engine.grant()!;
    assert.equal(grant.permittedSeq, 1);
    const held = () => {
      const value = l.seats.get(l.payer('a'))!.value as Map<string, unknown> | { held: Map<string, unknown> } | undefined;
      return (value instanceof Map ? value : value?.held)?.has(job.hostId) ?? false;
    };
    assert.ok(held());
    if (removed === 'reader') enrollment.configureEngineEnrollment(undefined);
    else enrollment.configureEngineEnrollment(() => ({ routes: removed === 'agent' ? [{ ...route('claude-code'), agentId: 'other' }] : [] }));
    const link = t.mock.method(target, 'engineLink');
    const rpc = connectEngine(env, engineSandboxId(subject.turnJobId, 'a'), subject);
    assert.equal((await rpc.engineLink(prepare)).ok, false);
    assert.equal((await rpc.engineLink(claim)).ok, false);
    assert.equal((await rpc.engineLink({ op: 'exchange', request: { job, command: { kind: 'permit', seq: 1 } } })).ok, false);
    await assert.rejects(session.exchange({ job, command: { kind: 'permit', seq: 1 } }));
    await assert.rejects(session.exchange({ job, command: { kind: 'result', seq: 2, output: 'ok' } }));
    assert.equal(link.mock.callCount(), 0, 'main refused new work before RPC');
    assert.equal((await target.engineLink({ ...claim, installationId: 'a' })).ok, false);
    assert.equal((await target.engineLink({ ...prepare, installationId: 'a' })).ok, false);
    assert.ok(engine.grant());
    link.mock.resetCalls();
    if (kind === 'early') {
      const { releaseEarly } = await import('../src/slack/early-engine.ts');
      const { commandDigests } = await import('../src/agents/submission-digest.ts');
      const { plan } = await fixture(t);
      await releaseEarly(env, { ...plan, installation: { version: 1, installationId: 'a' },
        agentId: turn.agentId, actorMembershipId: turn.ownerMembershipId }, {
        turnJobId: turn.turnJobId, instanceId: turn.instanceId, submissionId: turn.flueSubmissionId,
        early: { executionId: job.submissionId, permit: 1, expiresAt: job.expiresAt, lastInputAt: Date.now(),
          attachBy: prepare.readyBy, digests: commandDigests(job, l.command) },
      }, 'stop');
    } else if (kind === 'scheduled') assert.ok(await scheduled.stop());
    else {
      for (const kind of ['stop', 'erase'] as const) {
        const progress = readProgress(job, await session.exchange({ job, command: { kind } }));
        assert.equal(progress.kind, kind === 'stop' ? 'stopped' : 'erased');
      }
    }
    assert.ok(await active.release());
    const calls = link.mock.calls.map(({ arguments: [call] }) =>
      call.op === 'exchange' ? call.request.command.kind : call.op === 'release' && call.stop ? 'stop' : call.op);
    assert.deepEqual(calls, kind === 'Slack' ? ['stop', 'erase', 'release'] : ['stop', 'release']);
    await l.settle();
    assert.equal(engine.grant(), undefined);
    assert.equal(held(), false);
    assert.equal(engine.container.calls.killed, 1);
  });
}

test('folded and stored Slack admissions release with only the binding and scope', async t => {
  const l = hosted(t, 'claude-code');
  const { releaseAdmission, discardFolded } = await import('../src/slack/engine-admission.ts');
  const { turnJob } = await import('./fixtures/state-db/maintenance.ts');
  const job = turnJob('cleanup');
  Object.assign(job.turn, { actorMembershipId: turn.ownerMembershipId });
  Object.assign(job.assignment, { agentId: turn.agentId, model: 'anthropic/' + turn.apiModel });
  Object.assign(job.assignment.agent, { id: turn.agentId, creatorMembershipId: turn.ownerMembershipId });
  const target = l.object(l.ref('a', job.id));
  const link = t.mock.method(target, 'engineLink');
  enrollment.configureEngineEnrollment(undefined);
  await releaseAdmission(l.scoped('a'), job, true);
  const tasks: Promise<void>[] = [];
  discardFolded(l.scoped('a'), { runnerView: () => ({ job }) } as never, 'head',
    { messages: [{ turnJobId: job.id }] } as never, task => tasks.push(task));
  await Promise.all(tasks);
  assert.deepEqual(link.mock.calls.map(({ arguments: [call] }) => [call.op, call.installationId,
    call.op === 'release' && !!call.unclaimedOnly]), [['release', 'a', false], ['release', 'a', true]]);
});

test('state and relay independently reject crossed calls before storage or spare selection', async t => {
  const { EngineState } = await import('../src/sandbox/native/engine-container.ts');
  const { EngineStore } = await import('../src/sandbox/native/engine-store.ts');
  const { placeholder } = await import('../src/sandbox/native/engine-grant.ts');
  const l = hosted(t, 'claude-code');
  const f = setup(t);
  const state = new EngineState({ ...f.deps, store: new EngineStore(f.storage, 'a') });
  const { job } = engineHost(l.scoped('a'), turn.turnJobId).open(turn);
  const release = { op: 'release' as const, first: job, opened: [job.submissionId], turn };
  assert.deepEqual(await state.link({ ...release, installationId: 'b' }), { ok: false, reason: 'no_grant' });
  const read = t.mock.method(f.storage, 'get');
  assert.equal((await state.egress({ op: 'check', installationId: 'b', placeholder: placeholder(l.subject) })).allow, false);
  assert.equal(read.mock.callCount(), 0);
  assert.ok((await state.link({ ...release, installationId: 'a' })).ok);
  const relay = l.object(l.ref('a'));
  const prepare = { op: 'prepare' as const, turn, engine: 'claude-code' as const, readyBy: Date.now() + 10_000 };
  assert.equal((await relay.engineLink({ ...prepare, installationId: 'b' })).ok, false);
  assert.equal(l.fixtures.get(l.ref('a'))!.storage.route, undefined);
  assert.equal(l.seats.size, 0);
});

test('a blank spare checks startup scope before local egress and a stopped object checks vacancy scope', async t => {
  const l = hosted(t, 'claude-code');
  const owner = l.payer('a');
  await l.owner(owner).pop(owner, l.ref('a'), 'claude-code', Date.now() + 12_000);
  await l.settle();
  const name = slotName(l.pool('a').slots[0]!.ticket);
  const spare = l.object(name);
  const { boot } = l.fixtures.get(name)!.storage.route as { boot: { placeholder: string } };
  const check = { op: 'check' as const, placeholder: boot.placeholder };
  assert.deepEqual(await spare.engineEgress({ ...check, installationId: 'a' }, true), { allow: true, seq: 0, installationId: 'a' });
  assert.equal((await spare.engineEgress({ ...check, installationId: 'b' }, true)).allow, false);
  const stopped = l.object(l.ref('a', 'stopped'));
  assert.equal((await stopped.spare({ op: 'vacant', installationId: 'a' })).ok, true);
  assert.equal((await stopped.spare({ op: 'vacant', installationId: 'b' })).ok, false);
});

test('a hosted Claude grant requires a member and checks scope even with the correct placeholder', async t => {
  const { launchGrant, authorizeEgress } = await import('../src/sandbox/native/engine-grant.ts');
  const l = hosted(t, 'claude-code');
  const { job } = engineHost(l.scoped('a'), turn.turnJobId).open(turn);
  const claim = { installationId: 'a', op: 'claim' as const, turn, request: { job, command: startCommand } };
  assert.equal(launchGrant(claim, 'key', job.expiresAt), 'no_grant');
  const grant = launchGrant({ ...claim, member: (await l.member('a'))! }, 'key', job.expiresAt);
  assert.ok(typeof grant === 'object');
  const check = { op: 'check' as const, placeholder: grant.placeholder };
  assert.ok(authorizeEgress(grant, { ...check, installationId: 'a' }).allow);
  assert.equal(authorizeEgress(grant, { ...check, installationId: 'b' }).allow, false);
});

test('a crossed record is fenced even when the claim, grant, job and member are local', async t => {
  const { EngineStore } = await import('../src/sandbox/native/engine-store.ts');
  const l = hosted(t, 'claude-code');
  const host = engineHost(l.scoped('a'), turn.turnJobId);
  assert.ok(host.authorizeSource!(await l.member('a')));
  const session = host.open(turn);
  await session.exchange({ job: session.job, command: l.command });
  const { storage } = l.fixtures.get(l.ref('a'))!;
  const store = new EngineStore(storage, 'a');
  const slot = await store.read();
  assert.ok('claim' in slot && 'grant' in slot);
  const original = storage.value as EngineRecord;
  storage.value = { ...original, installationId: 'b' };
  await assert.rejects(store.read(), /Wrong engine installation/);
  storage.value = original;
  assert.ok(await host.release());
  await l.settle();
});

test('outbound checks the enrolled owner before spend and checks the seal before forwarding', async t => {
  const { placeholder } = await import('../src/sandbox/native/engine-grant.ts');
  const l = hosted(t, 'claude-code');
  const props = { installationId: 'a', engine: 'claude-code', containerId: String(id(l.ref('a'))) };
  for (const fault of ['owner', 'seal', 'none']) {
    const operations: string[] = [];
    const ownerMembershipId = fault === 'owner' ? 'other' : turn.ownerMembershipId;
    const member = await l.member(fault === 'seal' ? 'b' : 'a');
    Object.assign(l.env.ENGINE, { get: () => ({
      async engineEgress({ op }: { op: string }) {
        operations.push(op);
        return { allow: true, installationId: 'a', ownerMembershipId, seq: 1,
          ...(op === 'check' ? { requiresMember: true } : { member }) };
      },
    }) });
    const result = await l.outbound(l.post(placeholder(l.subject)), l.env, props);
    await result.text();
    assert.equal(result.status, fault === 'none' ? 200 : 520);
    assert.deepEqual(operations.slice(0, 2), fault === 'owner' ? ['check'] : ['check', 'spend']);
    assert.equal(l.sends.length, fault === 'none' ? 1 : 0);
  }
});

for (const layer of ['connection', 'host']) test(layer + ' independently requires the exact installation acknowledgement', async t => {
  const l = hosted(t, 'claude-code');
  for (const installationId of [undefined, 'b', 'a']) {
    const sandbox = { async engineLink() { return { ok: true as const, ...(installationId ? { installationId } : {}) }; } };
    const env = { ...l.scoped('a'), ENGINE: { idFromName: String, get: () => sandbox } };
    const result = layer === 'host' ? await engineHost(env, turn.turnJobId, { sandbox }).prepare(turn) :
      await connectEngine(env, l.ref('a')).engineLink({ op: 'prepare', engine: 'claude-code', turn, readyBy: Date.now() + 5000 });
    if (installationId === 'a') assert.ok(result.ok);
    else assert.deepEqual(result, { ok: false, reason: 'unavailable' });
  }
});

test('a crossed persisted Slack plan is refused before the state owner reads funding', async t => {
  const { checkEngineAuthority } = await import('../src/config/engine-authority.ts');
  const f = await fixture(t);
  const view = f.stores.turnJobs.runnerView(f.slack.turnJobId);
  assert.ok(view.job?.runtimePlan);
  view.job.runtimePlan = { ...view.job.runtimePlan, installation: { version: 1, installationId: 'b' } };
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  const funding = t.mock.method(f.stores.config, 'turnFunding');
  const env = scopeInstallationEnv(many, { installationId: 'a' });
  assert.equal(checkEngineAuthority(f.stores, f.slack, env), 'route_changed');
  assert.equal(funding.mock.callCount(), 0);
});

test('an installation engine requires a scoped name that resolves to its own object id', t => {
  const l = hosted(t, 'claude-code');
  const actual = id(l.ref('a'));
  for (const name of [undefined, engineSandboxId(turn.turnJobId), l.ref('b')]) {
    assert.throws(() => new NativeEngine({ id: { ...actual, name } } as never, l.env as never), /Wrong engine address/);
  }
  assert.ok(l.object(l.ref('a')));
});

test('each crossed render leaves one companion refusal before the page handler', async t => {
  const { EngineState } = await import('../src/sandbox/native/engine-container.ts');
  const { EngineStore } = await import('../src/sandbox/native/engine-store.ts');
  const l = hosted(t, 'claude-code');
  const f = setup(t);
  const state = new EngineState({ ...f.deps, store: new EngineStore(f.storage, 'a') });
  const { job } = engineHost(l.scoped('a'), turn.turnJobId).open(turn);
  const relay = l.object(job.hostId);
  const call = { op: 'render' as const, installationId: 'a', job, boot: randomUUID(), seq: 2, page: 1, pages: 1,
    pdf: new TextEncoder().encode('%PDF-1.7') };
  const crossed = { ...call, installationId: 'b' };
  const ticket = { owner: l.payer('a'), id: randomUUID(), engine: 'claude-code' as const };
  const spare = l.object(slotName(ticket));
  const prepare = { op: 'prepare' as const, installationId: 'a', turn, engine: ticket.engine, readyBy: Date.now() + 5000 };
  const binding = { ref: job.hostId, ticket, readyBy: prepare.readyBy, expiresAt: prepare.readyBy + 60_000 };
  const forward = { op: 'forward' as const, pdfPage: true as const, prepare, binding, call };
  const log = t.mock.method(console, 'info', () => {});
  async function refused(reason: string, send: () => Promise<{ ok: boolean }>) {
    log.mock.resetCalls();
    assert.equal((await send()).ok, false);
    const events = log.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
      .filter(line => line?.event === 'chickpea.native_engine.page_render');
    assert.deepEqual(events, [{ event: 'chickpea.native_engine.page_render', process: 'companion', outcome: 'refused', reason }]);
  }
  await refused('invalid', () => state.link(crossed));
  await refused('invalid', () => relay.engineLink(call, undefined, {} as never));
  await refused('route', () => relay.engineLink(crossed));
  await refused('route', () => relay.engineLink({ ...call, job: { ...job, hostId: l.ref('b') } }));
  await refused('relay', () => spare.spare({ ...forward, call: crossed }));
  await refused('relay', () => spare.spare({ ...forward, prepare: { ...prepare, installationId: 'b' } }));
  await refused('relay', () => spare.spare({ ...forward, binding: { ...binding, ref: l.ref('b') } }));
  await refused('relay', () => spare.spare({ ...forward, binding: { ...binding, ticket: { ...ticket, owner: l.payer('b') } } }));
  assert.deepEqual(l.renders, []);
  assert.equal(l.seats.size, 0);
});
