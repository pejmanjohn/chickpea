import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { JpegEncoder } from 'image-in-browser/lib/src/formats/jpeg-encoder.js';
import { MemoryImage } from 'image-in-browser/lib/src/image/image.js';
import * as enrollment from '../src/config/installation-admission.ts';
import { runningEngine } from '../src/routines/engine-execution.ts';
import { drainEngineStops } from '../src/routines/engine-stop.ts';
import { authorizeEngineSource } from '../src/config/engine-source.ts';
import { START } from './helpers/agent-recipe-setup.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { installationObjectName, scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { engineOwnerId, engineSandboxId, occurrenceId, type NativeEngineId } from '../src/sandbox/native/engine-config.ts';
import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineHost, occurrenceHost } from '../src/sandbox/native/engine-host.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { FULL, slotName } from '../src/sandbox/native/engine-pool.ts';
import { installedEngines } from '../src/config/model-routing.ts';
import { transportRing, verifySource } from '../src/config/engine-transport-keys.ts';
import { hostedClaude, hostedSource, transportEnv } from './fixtures/hosted-claude.ts';
import { workspaceSource, transport, scopeOf } from './fixtures/workspace-source.ts';
import { sourceGeneration } from '../src/sandbox/native/engine-source-contract.ts';
import { binding, defaultBody, endpoint, headers } from './fixtures/codex/request.ts';
import { authorizeEgress, launchGrant, matchesSource } from '../src/sandbox/native/engine-grant.ts';
import { within } from '../src/sandbox/native/engine-container.ts';
import { EngineStore } from '../src/sandbox/native/engine-store.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';
import { frozenSubscription } from './fixtures/engine-binding.ts';
import { availableOwner, EngineMemory } from './fixtures/engine-storage.ts';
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
const many = { CHICKPEA_TENANCY: 'installation' };
const jpeg = new JpegEncoder(80).encode({ image: new MemoryImage({ width: 8, height: 8, numChannels: 3 }) });
const id = (name: string) => ({ name, toString: () => createHash('sha256').update(name).digest('hex') });
const route = (engine: NativeEngineId) => ({ engine });
function hosted(t: TestContext, engine: NativeEngineId) {
  const codex = engine === 'codex';
  const tasks: Promise<unknown>[] = [];
  const waitUntil = (work: Promise<unknown>) => tasks.push(work);
  const settle = async () => { while (tasks.length) await Promise.all(tasks.splice(0)); };
  const owners = new Map<string, InstanceType<typeof EngineOwner>>();
  const seats = new Map<string, EngineMemory>();
  const engines = new Map<string, InstanceType<typeof NativeEngine>>();
  const fixtures = new Map<string, ReturnType<typeof setup>>();
  const sends: boolean[] = [];
  const names = new Map<string, string>();
  const renders: string[] = [];
  const ready = Promise.withResolvers<void>();
  t.after(() => ready.resolve());
  const outbound = engineOutbound({ now: Date.now, async fetch(input, init) {
    const auth = new Headers(input instanceof Request ? input.headers : init?.headers);
    sends.push(auth.get('authorization') === 'Bearer fixture');
    const events = codex ? [{ type: 'response.completed', response: { id: 'resp_1', status: 'completed',
      usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, total_tokens: 3 } } }] : [
      { type: 'message_start', message: { id: 'msg', usage: { input_tokens: 1 } } },
      { type: 'message_delta', usage: { output_tokens: 2 } },
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  } });
  const env = {
    ...many, CHICKPEA_NATIVE_ENGINES: JSON.stringify([route(engine)]), CHICKPEA_ENGINE_OWNER_CAP: '3', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 20_000_000),
    ...transport,
    get NATIVE_ENGINE_CLAUDE_TOKEN(): never { throw new Error('operator'); },
    get NATIVE_ENGINE_CODEX_AUTH(): never { throw new Error('operator'); },
    ENGINE_OWNER: { idFromName: id, getByName: owner },
    ENGINE: { idFromName: id, idFromString: String, getByName: object,
      get: (key: unknown) => object(names.get(String(key))!) },
  };
  function owner(name: string, wake = false): InstanceType<typeof EngineOwner> {
    if (!seats.has(name)) seats.set(name, new EngineMemory());
    if (!owners.has(name)) owners.set(name, new EngineOwner({
      id: wake ? { toString: id(name).toString } : id(name), storage: seats.get(name), waitUntil, blockConcurrencyWhile: (work: () => unknown) => work(),
    } as never, env));
    return owners.get(name)!;
  }
  function object(name: string, wake = false): InstanceType<typeof NativeEngine> {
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
      id: wake ? { toString: id(name).toString } : id(name), storage: f.storage, container: f.container.api, waitUntil, blockConcurrencyWhile: (work: () => Promise<void>) => waitUntil(work()),
      exports: { EngineOutbound: ({ props }: { props: unknown }) => ({ props, fetch: (r: Request) => outbound(r, env, props) }) },
    } as never, env as never));
    return engines.get(name)!;
  }
  const scoped = (installationId: string) => scopeInstallationEnv({ ...many, ENGINE: {
    ...env.ENGINE, get: (key: ReturnType<typeof id>) => object(key.name),
  } }, { installationId });
  const ref = (installation: string, job = turn.turnJobId) => engineSandboxId(job, installation);
  const payer = (installation: string) => engineOwnerId(installation, installation);
  const subject = { ...turn, engine, apiModel: codex ? binding.model : turn.apiModel };
  const command = { ...startCommand, turn: { ...startCommand.turn, reads: [
    { ...(codex ? binding.tools : startCommand.turn.reads)[0]!, name: 'read_slack_file' },
  ] } };
  const post = (placeholder: string) => new Request(codex ? endpoint : 'https://api.anthropic.com' + messages.url, {
    method: 'POST', headers: { ...codex ? headers : messages.headers, authorization: 'Bearer ' + placeholder },
    body: JSON.stringify(codex ? { ...defaultBody,
      tools: defaultBody.tools.map(tool => ({ ...tool, name: 'read_slack_file' })),
      input: defaultBody.input.map(entry => entry.type === 'function_call' ? { ...entry, name: 'read_slack_file' } : entry),
    } : messages.body),
  });
  const wake = (name: string) => { engines.delete(name); return object(name, true); };
  const wakeOwner = (name: string) => { owners.delete(name); return owner(name, true); };
  return { scoped, subject, command, payer, ref, object, fixtures, seats, owner, settle, wake, wakeOwner,
    post, sends, renders, env, outbound };
}

test('no hosted scope inherits the deployment list', async t => {
  const l = hosted(t, 'claude-code');
  const a = l.scoped('a');
  const b = l.scoped('b');
  const poison = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([route('claude-code')]) };
  for (const env of [b, many, { ...b, ...poison }]) {
    assert.equal(installedEngines(env)[0], undefined);
    if (env === many) assert.throws(() => connectEngine(env, l.ref('b')));
    else assert.equal((await engineHost(env, turn.turnJobId).prepare(turn)).ok, false);
  }
  assert.throws(() => connectEngine({ ...many, ENGINE: a.ENGINE }, l.ref('a')));
  assert.throws(() => connectEngine(a, l.ref('b')));
  assert.equal(installedEngines(a)[0], undefined);
  assert.equal((await engineHost(a, turn.turnJobId).prepare(turn)).ok, false);
});

test('enrollment requires an environment even when tenancy is undeclared', () => {
  assert.equal(enrollment.engineEnrolled(undefined), false);
  assert.equal(enrollment.engineEnrolled({}), true);
  assert.equal(enrollment.engineEnrolled({ CHICKPEA_TENANCY: 'standalone' }), true);
  assert.equal(enrollment.engineEnrolled(many), false);
});

for (const engine of ['codex', 'claude-code'] as const) {
for (const enrolled of [false, true]) test(engine + ' refuses a standalone seal and spares on hosted with enrollment ' + enrolled, async t => {
  const l = hosted(t, engine);
  const env = l.scoped('a');
  const provider = engine === 'codex' ? 'openai' : 'anthropic';
  enrollment.configureWorkspaceSubscriptionEnrollment(async id => id === (enrolled ? 'a' : 'b'));
  t.after(() => enrollment.configureWorkspaceSubscriptionEnrollment(undefined));
  assert.equal(await enrollment.workspaceSubscriptionEnabled(l.scoped('b'), provider), !enrolled);
  assert.equal(await enrollment.workspaceSubscriptionEnabled(env, provider), enrolled);
  const selected = enrolled && provider === 'anthropic' ? (await hostedClaude(t, env, 'synthetic_workspace')).current : undefined;
  const owner = l.payer('a');
  const target = l.object(l.ref('a'));
  const { launchGrant, placeholder } = await import('../src/sandbox/native/engine-grant.ts');
  const { createModelAccessInterceptor, engineCatalogAttempt, modelAccessRequest } = await import('../src/config/model-access.ts');
  assert.equal(enrollment.engineEnrolled(env, route(engine)), enrolled);
  assert.equal(enrollment.enginesConfigured(env), enrolled);
  assert.deepEqual(enrollment.engineEnrollment(env)?.routes, enrolled ? [route(engine)] : []);
  await assert.rejects(async () => l.owner(owner).pop(owner, l.ref('a'), engine, Date.now() + 5000));
  await assert.rejects(async () => l.owner(owner).claim(l.ref('a'), Date.now() + 5000, 3, randomUUID(),
    slotName({ owner, engine, id: randomUUID() })));
  const host = engineHost(env, turn.turnJobId);
  assert.equal((await host.prepare(l.subject)).ok, false);
  const session = host.open(l.subject);
  const request = { job: session.job, command: l.command };
  const claim = { op: 'claim' as const, turn: l.subject, installationId: 'a', request };
  assert.equal(launchGrant(claim, 'key', session.job.expiresAt), 'no_grant');
  assert.equal((await target.engineLink({ op: 'prepare', turn: l.subject, engine, readyBy: Date.now() + 5000, installationId: 'a' })).ok, false);
  assert.equal((await target.engineLink(claim)).ok, false);
  await assert.rejects(session.exchange(request));
  assert.equal(l.fixtures.get(l.ref('a'))!.container.calls.started.length, 0);
  const get = t.mock.method(l.env.ENGINE, 'get');
  const response = await l.outbound(l.post(placeholder(l.subject)), l.env, {
    containerId: String(id(l.ref('a'))), engine, installationId: 'a',
  });
  assert.equal(response.status, 520);
  assert.equal(get.mock.callCount(), 1);
  assert.deepEqual(l.sends, []);
  const source = await workspaceSource(provider, 'a', 'fixture', selected && {
    workspaceId: selected.workspaceId, generation: selected.generation!, revision: selected.accessRevision!,
    selectionRevision: selected.revision!,
  });
  const injected = { ...claim, deploymentId: 'a', source,
    turn: { ...l.subject, installation: 'a', connection: sourceGeneration(source) } };
  assert.equal(host.authorizeSource!(source), false);
  assert.equal((await target.engineLink(injected)).ok, false);
  assert.equal(typeof launchGrant(injected, 'key', session.job.expiresAt) === 'string', false);
  const permit = { op: 'exchange', installationId: 'a', deploymentId: 'a', expectedRevision: source.revision,
    source, request: { job: session.job, command: { kind: 'permit', seq: 1 } } } as const;
  assert.equal((await target.engineLink(permit)).ok, false);
  const address = { installationId: 'a', placeholder: placeholder(l.subject), ...scopeOf(source) };
  assert.deepEqual(await target.engineEgress({ ...address, op: 'spend', model: l.subject.apiModel, seq: 1 }), { allow: false });
  assert.deepEqual(await target.engineEgress({ ...address, op: 'report', report: {
    seq: 1, state: 'final', responseId: 'fixture', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  } }), { allow: false });
  assert.equal(l.fixtures.get(l.ref('a'))!.storage.rows, 0);
  assert.equal(l.seats.get(owner)!.rows, 0);
  assert.equal((await target.engineEgress({ op: 'check', installationId: 'a', placeholder: placeholder(l.subject) })).allow, false);
  assert.equal((await target.spare({ op: 'vacant', installationId: 'b' })).ok, false);
  assert.equal((await target.spare({ op: 'vacant', installationId: 'a' })).ok, false);
  assert.equal(l.fixtures.get(l.ref('a'))!.container.calls.started.length, 0);
  const intercept = createModelAccessInterceptor({
    lookup: async () => ({ env, engineModel: engine + '/' + l.subject.apiModel, agentId: turn.agentId, ownerMembershipId: 'member_owner' }),
    installationGrants: async () => assert.fail('workspace model'),
  });
  enrollment.configureInstallationAdmission(async () => 'admitted');
  t.after(() => enrollment.configureInstallationAdmission(undefined));
  const next = t.mock.fn(async () => {});
  const context = { instanceId: 'i', submissionId: 's', agentName: 'chickpea-slack-v2' };
  const operation = { type: 'agent', operationId: 'op', operationKind: 'prompt' } as const;
  await intercept(operation, context, async () => {
    assert.deepEqual(engineCatalogAttempt(), { env, model: undefined });
    assert.throws(() => modelAccessRequest(engine, { provider: engine, id: l.subject.apiModel } as never, undefined));
    await assert.rejects(intercept({ type: 'model', turnId: 't' }, context, next));
  });
  assert.equal(next.mock.callCount(), 0);
});

test(engine + ' hosted occurrence reaches the scoped companion and redrives a lost Stop', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
  const l = hosted(t, engine);
  const f = await fixture(t, true, engine, 'a');
  const env = { ...f.env, ...l.scoped('a') };
  const { target } = runningEngine(f.stores.routines, f.subject.occurrenceId)!;
  const host = occurrenceHost(env, target, { route: f.plan.modelRoute });
  const permit = () => host.authorizePermit((_, nonce) => withCloudflareUserAgent(() =>
    authorizeEngineSource(f.stores, env, { ...f.subject, nonce }, true)));
  const session = host.open();
  assert.equal(await permit(), true);
  await session.exchange({ job: session.job, command: l.command });
  const owner = l.object(session.job.hostId);
  const container = l.fixtures.get(session.job.hostId)!;
  assert.equal(container.container.calls.started.length, 1);
  assert.equal(await permit(), true);
  await session.exchange({ job: session.job, command: { kind: 'permit', seq: 1 } });
  f.control('pause');
  const abort = t.mock.fn(async () => {});
  const lost = t.mock.method(owner, 'engineLink', async () => ({ ok: false, reason: 'unavailable' } as const));
  const drain = () => drainEngineStops(f.stores.routines, env, abort);
  await drain();
  assert.equal(f.stores.routines.getRun(f.subject.occurrenceId)?.status, 'running');
  lost.mock.restore();
  await drain();
  assert.equal(f.stores.routines.getRun(f.subject.occurrenceId)?.status, 'skipped');
  await drain();
  assert.equal(abort.mock.callCount(), 2);
  await l.settle();
});

test(engine + ' refuses hosted summaries, early probes, unbound scheduled claims and replacements', async t => {
  const l = hosted(t, engine);
  const env = l.scoped('a');
  assert.equal(enrollment.engineEnrolled(env, { engine }), false);
  assert.equal(installedEngines(env)[0], undefined);
  const host = engineHost(env, turn.turnJobId);
  const target = { occurrenceId: occurrenceId('same'), instanceId: turn.instanceId, submissionId: turn.flueSubmissionId,
    agentId: turn.agentId, engine, model: engine === 'codex' ? 'openai/' + binding.model : 'anthropic/' + turn.apiModel, firstJobId: randomUUID(),
    expiresAt: Date.now() + 60_000, runsAsMembershipId: 'member_owner' };
  assert.throws(() => occurrenceHost(env, target));
  const occurrence = occurrenceHost(env, { ...target, instanceId: installationObjectName(env, turn.instanceId) });
  const link = t.mock.method(NativeEngine.prototype, 'engineLink');
  const rpc = connectEngine(env, l.ref('a'));
  assert.equal((await rpc.engineLink({ op: 'prepare', turn: l.subject, engine, probe: true, readyBy: Date.now() + 5000 })).ok, false);
  for (const session of [host.open(l.subject), host.open(l.subject), occurrence.open(), occurrence.open()]) {
    await assert.rejects(session.exchange({ job: session.job, command: l.command }));
  }
  assert.equal(l.seats.size, 0);
  assert.equal(link.mock.callCount(), 0);
});

}

test('hosted Slack markers without a dispatched turn never send cleanup', async t => {
  const l = hosted(t, 'claude-code');
  const { releaseAdmission, discardFolded } = await import('../src/slack/engine-admission.ts');
  const { turnJob } = await import('./fixtures/state-db/maintenance.ts');
  const job = turnJob('cleanup');
  Object.assign(job.turn, { actorMembershipId: 'member_owner' });
  Object.assign(job.assignment, { agentId: turn.agentId, model: 'anthropic/' + turn.apiModel });
  Object.assign(job.assignment.agent, { id: turn.agentId, creatorMembershipId: 'member_owner' });
  const target = l.object(l.ref('a', job.id));
  const link = t.mock.method(target, 'engineLink');
  job.assignment.modelRoute = frozenSubscription(job.turn.workspaceId, 'claude-code');
  await releaseAdmission(l.scoped('a'), job, true);
  delete job.assignment.modelRoute;
  job.assignment.modelUnavailable = true;
  await releaseAdmission(l.scoped('a'), { ...job, earlyEngine: true }, true);
  job.assignment.modelRoute = frozenSubscription(job.turn.workspaceId, 'claude-code');
  const tasks: Promise<void>[] = [];
  discardFolded(l.scoped('a'), { runnerView: () => ({ job }) } as never, 'head',
    { messages: [{ turnJobId: job.id }] } as never, task => tasks.push(task));
  await Promise.all(tasks);
  assert.equal(link.mock.callCount(), 0);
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

for (const layer of ['connection', 'host']) test(layer + ' independently requires the exact installation acknowledgement', async t => {
  const l = hosted(t, 'claude-code');
  for (const installationId of [undefined, 'b', 'a']) {
    const sandbox = { async engineLink() { return { ok: true as const, ...(installationId ? { installationId } : {}) }; } };
    const env = { ...l.scoped('a'), ENGINE: { idFromName: String, get: () => sandbox } };
    const host = engineHost(env, turn.turnJobId, { sandbox });
    const { job: first } = host.open(turn);
    const result = layer === 'host' ? { ok: await host.release() } :
      await connectEngine(env, l.ref('a')).engineLink({ op: 'release', turn, first, opened: [first.submissionId] });
    if (installationId === 'a') assert.ok(result.ok);
    else assert.equal(result.ok, false);
  }
});

test('a crossed persisted Slack plan is refused before the state owner reads funding', async t => {
  const { checkEngineAuthority } = await import('../src/config/engine-authority.ts');
  const f = await fixture(t);
  const view = f.stores.turnJobs.runnerView(f.slack.turnJobId);
  assert.ok(view.job?.runtimePlan);
  view.job.runtimePlan = { ...view.job.runtimePlan, installation: { version: 1, installationId: 'b' } };
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  const funding = t.mock.method(f.stores.config, 'getModelConnection');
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
  await refused('invalid', () => Reflect.apply(relay.engineLink, relay, [call, undefined, {}]));
  await refused('route', () => relay.engineLink(crossed));
  await refused('route', () => relay.engineLink({ ...call, job: { ...job, hostId: l.ref('b') } }));
  await refused('relay', () => spare.spare({ ...forward, call: crossed }));
  await refused('relay', () => spare.spare({ ...forward, prepare: { ...prepare, installationId: 'b' } }));
  await refused('relay', () => spare.spare({ ...forward, binding: { ...binding, ref: l.ref('b') } }));
  await refused('relay', () => spare.spare({ ...forward, binding: { ...binding, ticket: { ...ticket, owner: l.payer('b') } } }));
  assert.deepEqual(l.renders, []);
  assert.equal(l.seats.size, 0);
});

test('a crossed record is fenced even when the claim, grant and job are local', async t => {
  const { EngineStore } = await import('../src/sandbox/native/engine-store.ts');
  const f = setup(t);
  f.container.state.holdTools = true;
  await f.started();
  const store = new EngineStore(f.storage);
  const local = await store.read();
  assert.ok('claim' in local && 'grant' in local && local.grant.source);
  const original = f.storage.value;
  f.storage.value = { ...structuredClone(original as object), installationId: 'other' };
  await assert.rejects(store.read(), /Wrong engine installation/);
  f.storage.value = original;
  assert.deepEqual(await store.read(), local);
});

test('early dispatch, independent release and later consumption use one installation address', async t => {
  const { stageAndStart, releaseEarly } = await import('../src/slack/early-engine.ts');
  const { submissionDigests } = await import('../src/agents/submission-digest.ts');
  const { plan } = await fixture(t);
  const source = await workspaceSource();
  const body = { instructions: 'Reply.', user: 'Order?', tools: [], signals: { harness: 'claude-code', model: plan.model, effort: null } };
  const calls: [string, string][] = [];
  const env = { CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: JSON.stringify([route('claude-code')]),
    CF_VERSION_METADATA: { id: 'build' },
    ENGINE: { idFromName: String, get: (name: string) => ({ async engineLink(call: { op: string }) {
      calls.push([name, call.op]);
      return { ok: true, found: 'parked', sourceVersion: 1, bindingDigest: source.bindingDigest };
    } }) },
    TAG_STATE: { getByName: () => ({
      engineScope: async () => ({ ok: true, value: { installation: source.installationId, connection: sourceGeneration(source) } }),
      engineStart: async ({ early }: { early: unknown }) => ({ ok: true, value: { early, source } }),
    }) },
  };
  const runtimePlan = { ...plan, agentId: turn.agentId, actorMembershipId: 'member_owner' };
  const input = { env, state: {}, firstStart: { runner: true, creator: true, person: true, attempt: 1, stopped: () => false } } as unknown as Parameters<typeof stageAndStart>[0];
  const ids = { turnJobId: turn.turnJobId, instanceId: turn.instanceId, submissionId: turn.flueSubmissionId };
  const staged = { ...ids, runtimePlan, shadow: { reason: 'static_if_same_build', lastInputAt: Date.now(),
    renderMs: 1, digests: submissionDigests(body) } } as Parameters<typeof stageAndStart>[1];
  try {
    await stageAndStart(input, staged, runtimePlan, body, true, async build => build, { attachBy: Date.now() + 10000, expiresAt: Date.now() + 60000 });
    assert.ok(staged.early);
    await assert.rejects(releaseEarly(hosted(t, 'claude-code').scoped('other'), runtimePlan, { ...ids, early: staged.early }, 'stop'));
    await releaseEarly(env, runtimePlan, { ...ids, early: staged.early }, 'stop');
    const consumer = engineHost(env, turn.turnJobId).open(turn);
    assert.equal(consumer.job.hostId, engineSandboxId(turn.turnJobId));
    assert.deepEqual(calls, ['prepare', 'claim', 'release'].map(op => [consumer.job.hostId, op]));
  } finally { input.pendingStart?.finish(); }
});

test('transport seal and proof match fixed standalone and hosted HKDF vectors', () => {
  // SHA-256 fingerprints of independently derived bytes, in seal, proof order.
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const vector = (env: unknown) => {
    const ring = transportRing(env);
    assert.equal(ring.currentKeyId, 'transport_v1');
    return [digest(Buffer.from(ring.keys.transport_v1, 'base64url')), digest(ring.proof)];
  };
  assert.deepEqual(vector(transport), [
    'cabbebd7f3096171fab79a4875e7dacb9c1007ec4141ce65e4602e00e02cf5f3',
    'b0ab1540e2745e2d12468e23b4a22b9986cbb0909cbe698f492c880048682aaf',
  ]);
  assert.deepEqual(vector(transportEnv('a')), [
    '004738ad889daf8f10a0508ebbb68aa84e51f89a8b3fb861c46ecdfa0a962002',
    'efe6e640a857aa142b0a04e48ad5bb38cc973d65e2a79fca6a35288b3ce079c6',
  ]);
  assert.deepEqual(vector(transportEnv('b')), [
    '07decded98fabb757bddaaad8f5c17cda27d4ef243499e0f98de136b6aa675f2',
    'f6fee1288665b99d204acb7c97aa16c6526a54ab5db1c2680d710cdd878ad70b',
  ]);
  assert.throws(() => transportRing({ ...transport, ...many }));
});

test('transport derives from the object scope even when the message names another key owner', async () => {
  const source = await hostedSource('b');
  assert.ok(verifySource(transportEnv('b'), source));
  assert.equal(verifySource(transportEnv('a'), source), false);
  assert.equal(verifySource(transport, source), false);
  assert.equal(verifySource(transportEnv('b'), await workspaceSource('anthropic', 'b')), false);
});

test('unnamed engine and owner without stored scope refuse construction and write nothing', t => {
  const l = hosted(t, 'claude-code');
  assert.throws(() => l.wake(l.ref('a')), /Wrong engine address/);
  assert.throws(() => l.wakeOwner(l.payer('a')), /Wrong owner/);
  for (const storage of [l.fixtures.get(l.ref('a'))!.storage, l.seats.get(l.payer('a'))!]) {
    assert.equal(storage.rows + storage.writes, 0);
    assert.equal(storage.alarm, null);
  }
});

test('named engines and owners persist scope only with work and refuse another name or damaged marker', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  l.owner(l.payer('a'));
  const seat = l.seats.get(l.payer('a'))!;
  assert.equal(a.f.storage.rows + seat.rows, 0);
  const engineMarker = t.mock.method(a.f.storage.kv, 'set');
  const ownerMarker = t.mock.method(seat.kv, 'set');
  await a.start();
  assert.equal(engineMarker.mock.callCount(), 1);
  assert.equal(ownerMarker.mock.calls.filter(c => c.arguments[0] === 'chickpea.engine.installation.v1').length, 1);
  for (const [storage, create, name, foreign] of [
    [l.fixtures.get(l.ref('a'))!.storage, NativeEngine, l.ref('a'), l.ref('b')],
    [l.seats.get(l.payer('a'))!, EngineOwner, l.payer('a'), l.payer('b')],
  ] as const) {
    const construct = (name: string) => new create({ id: id(name), storage } as never, l.env as never);
    assert.equal(storage.rows, storage === seat ? 3 : 2);
    assert.equal(storage.kv.get('chickpea.engine.installation.v1'), 'a');
    construct(name);
    assert.throws(() => construct(foreign));
    storage.kv.set('chickpea.engine.installation.v1', 'invalid~scope');
    assert.throws(() => construct(name));
    assert.equal(storage.kv.get('chickpea.engine.installation.v1'), 'invalid~scope');
  }
});

test('a failed first transaction leaves neither work nor scope on either object', async t => {
  for (const failOwner of [true, false]) {
    const l = hosted(t, 'claude-code');
    const a = demand(l, 'a', await hostedSource('a'));
    l.owner(l.payer('a'));
    const seat = l.seats.get(l.payer('a'))!;
    const storage = failOwner ? seat : a.f.storage;
    const transact = storage.transaction.bind(storage);
    let aborted = false;
    t.mock.method(storage, 'transaction', (callback: Parameters<typeof transact>[0]) =>
      transact(async tx => {
        await callback(tx);
        aborted = true;
        throw new Error('Commit failed.');
      }));
    assert.equal((await a.target.engineLink(a.claim)).ok, false);
    assert.ok(aborted);
    for (const object of [seat, a.f.storage]) {
      assert.equal(object.rows, !failOwner && object === seat ? 1 : 0);
      assert.equal(object.alarm, null);
    }
  }
});

test('canonical owners enforce each installation cap across eviction and clear scope when empty', async t => {
  const l = hosted(t, 'claude-code');
  l.env.CHICKPEA_ENGINE_OWNER_CAP = '1';
  assert.throws(() => l.owner(engineOwnerId('other', 'a')));
  const a = l.owner(l.payer('a'));
  const b = l.owner(l.payer('b'));
  const epoch = randomUUID();
  const until = Date.now() + 30000;
  await assert.rejects(a.claim(l.ref('b'), until, 32, epoch));
  assert.equal(l.seats.get(l.payer('a'))!.rows, 0);
  assert.ok((await a.claim(l.ref('a'), until, 32, epoch)).ok);
  assert.ok((await b.claim(l.ref('b'), until, 32, epoch)).ok);
  const restored = l.wakeOwner(l.payer('a'));
  await assert.rejects(async () => restored.release(l.ref('b'), epoch));
  assert.deepEqual(await restored.claim(l.ref('a', 'other'), until, 32, randomUUID()), { ok: false, reason: 'capacity' });
  const storage = l.seats.get(l.payer('a'))!;
  await restored.release(l.ref('a'), epoch);
  assert.equal(storage.alarm, null);
  assert.equal(storage.value, undefined);
  assert.equal(storage.rows, 1);
  assert.ok(storage.monthly);
  assert.throws(() => l.wakeOwner(l.payer('a')), /Wrong owner/);
  assert.ok((await l.owner(l.payer('a')).claim(l.ref('a'), until, 32, epoch)).ok);
  assert.equal(storage.rows, 3);
  storage.value = structuredClone(l.seats.get(l.payer('b'))!.value);
  await assert.rejects(restored.alarm(), /Wrong owner/);
});

test('hosted refuses spare admission, slot operations, relays and vacancy even within scope', async t => {
  const l = hosted(t, 'claude-code');
  const owner = l.payer('a');
  const payer = l.owner(owner);
  const ref = l.ref('a');
  const ticket = { owner, id: randomUUID(), engine: 'claude-code' as const, provider: 'anthropic/' };
  const name = slotName(ticket);
  const spare = l.object(name);
  const readyBy = Date.now() + 5000;
  await assert.rejects(async () => payer.pop(owner, ref, ticket.engine, readyBy));
  await assert.rejects(payer.claim(ref, readyBy, 1, ticket.id, name));
  await assert.rejects(async () => payer.inspectSlot(ticket));
  const prepare = { op: 'prepare' as const, turn: l.subject, installationId: 'a', engine: ticket.engine, readyBy };
  const binding = { ref, ticket, readyBy, expiresAt: readyBy + 20000 };
  for (const op of ['fill', 'probe', 'drop'] as const) assert.equal((await spare.spare({ op, ticket })).ok, false);
  assert.equal((await spare.spare({ op: 'forward', binding, prepare, call: prepare })).ok, false);
  assert.equal((await spare.spare({ op: 'vacant', installationId: 'a' })).ok, false);
  assert.equal(l.seats.get(owner)!.rows, 0);
  assert.equal(l.fixtures.get(name)!.storage.rows, 0);
  const picture = 'i1~a~picture/v1/' + 'f'.repeat(8);
  assert.equal((await l.object(picture).picture({} as never)).ok, false);
  assert.equal(l.fixtures.get(picture)!.storage.rows, 0);
});

function demand(l: ReturnType<typeof hosted>, installationId: string, source: Awaited<ReturnType<typeof hostedSource>>) {
  const { job } = engineHost(l.scoped(installationId), turn.turnJobId).open(l.subject);
  const scope = { installationId, deploymentId: installationId, source };
  const claim = { op: 'claim' as const, ...scope, request: { job, command: l.command },
    turn: { ...l.subject, installation: installationId, connection: sourceGeneration(source) } };
  const permit = { op: 'exchange' as const, ...scope, expectedRevision: source.revision,
    request: { job, command: { kind: 'permit' as const, seq: 1 } } };
  const ref = l.ref(installationId);
  const target = l.object(ref);
  const f = l.fixtures.get(ref)!;
  const props = { containerId: String(id(ref)), engine: l.subject.engine, installationId };
  const spend = () => ({ op: 'spend' as const, installationId, ...scopeOf(source), seq: 1,
    model: l.subject.apiModel, placeholder: f.grant()!.placeholder });
  async function start() {
    for (const call of [claim, permit]) {
      const result = await target.engineLink(call);
      assert.ok(result.ok, call.op);
      assert.equal(result.installationId, installationId);
      assert.equal(result.sourceVersion, 1);
      assert.equal(result.bindingDigest, source.bindingDigest);
    }
  }
  return { claim, permit, target, ref, f, props, spend, start };
}

test('link compares source installation to object before cryptography or work storage', async t => {
  const l = hosted(t, 'claude-code');
  const source = await hostedSource('a');
  const b = demand(l, 'b', source);
  const read = t.mock.method(b.f.storage, 'get');
  let touched = 0;
  Object.defineProperty(source, 'proof', { get() { touched++; return '0'.repeat(64); } });
  for (const call of [b.claim, b.permit]) assert.equal((await b.target.engineLink(call)).ok, false);
  assert.equal(touched, 0);
  assert.equal(read.mock.callCount() + b.f.storage.rows + b.f.storage.writes + l.seats.size, 0);
});

test('grant independently binds a source and stored grant to one installation', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  const expires = a.claim.request.job.expiresAt;
  const grant = launchGrant(a.claim, 'fixture', expires);
  assert.ok(typeof grant !== 'string');
  assert.equal(grant.installationId, 'a');
  const foreign = demand(l, 'b', await hostedSource('b')).claim;
  const crossed = { ...foreign, installationId: 'a', request: a.claim.request };
  assert.ok(launchGrant(crossed, 'fixture', expires) === 'no_grant');
  assert.equal(matchesSource({ ...grant, installationId: 'b' }, grant.source), false);
  const check = { op: 'check' as const, installationId: 'b', placeholder: grant.placeholder };
  assert.equal(authorizeEgress(grant, check).allow, false);
  assert.equal(authorizeEgress({ ...grant, installationId: 'b' }, check).allow, false);
});

test('hosted link refuses crossed installations, seal domains, turns, providers and unconfigured engines', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  const b = demand(l, 'b', await hostedSource('b'));
  for (const [local, other] of [[a, b], [b, a]] as const) {
    const { installationId } = local.claim;
    for (const call of [other.claim, other.permit,
      { ...local.claim, turn: { ...local.claim.turn, installation: other.claim.installationId } },
      { ...local.claim, deploymentId: other.claim.installationId },
      { ...local.claim, attachBy: Date.now() + 5000 },
      demand(l, installationId, await hostedSource(installationId, other.claim.installationId)).claim,
      demand(l, installationId, await workspaceSource('anthropic', installationId)).claim,
      demand(l, installationId, await hostedSource(installationId, installationId, 'openai')).claim,
    ]) assert.equal((await local.target.engineLink(call)).ok, false);
    assert.equal(local.f.storage.rows + local.f.storage.writes + local.f.container.calls.started.length, 0);
  }
  for (const list of ['[]', 'invalid', JSON.stringify([route('codex')])]) {
    const other = hosted(t, 'claude-code');
    other.env.CHICKPEA_NATIVE_ENGINES = list;
    assert.equal((await other.object(a.ref).engineLink(a.claim)).ok, false);
    assert.equal(other.seats.size, 0);
    assert.equal(other.fixtures.get(a.ref)!.storage.rows, 0);
  }
  const codex = hosted(t, 'codex');
  const expiring = demand(codex, 'a', await hostedSource('a', 'a', 'openai'));
  assert.ok(verifySource(transportEnv('a'), expiring.claim.source));
  const foreign = demand(codex, 'b', expiring.claim.source);
  assert.equal((await foreign.target.engineLink(foreign.claim)).ok, false);
  assert.equal(foreign.f.storage.rows, 0);
  await expiring.start();
  assert.equal((await foreign.target.engineLink(expiring.permit)).ok, false);
  assert.ok((await codex.wake(expiring.ref).engineEgress(expiring.spend())).allow);
  const mismatch = demand(codex, 'a', a.claim.source);
  assert.equal((await mismatch.target.engineLink(mismatch.claim)).ok, false);
  const standalone = hosted(t, 'claude-code');
  standalone.env.CHICKPEA_TENANCY = 'standalone';
  const job = jobFor();
  const { installationId: _, ...claim } = a.claim;
  const target = standalone.object(job.hostId);
  assert.equal((await target.engineLink({ ...claim, request: { job, command: l.command } })).ok, false);
  assert.equal(standalone.seats.size, 0);
});

test('store rejects foreign ownership, source, turn, grant and owner on read and change', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const store = new EngineStore(a.f.storage, 'a');
  const b = await hostedSource('b');
  for (const mutate of [
    (slot: Active) => { slot.grant.installationId = 'b'; },
    (slot: Active) => { slot.grant.source = b; },
    (slot: Active) => { slot.grant.turn.installation = 'b'; },
    (slot: Active) => { slot.grant.deploymentId = 'b'; },
    (slot: Active) => { slot.claim.owner = l.payer('b'); },
    (slot: Active) => { slot.grant.first.hostId = l.ref('b'); },
  ]) {
    const slot = await store.read();
    assert.ok(slot.phase === 'active');
    await assert.rejects(store.change(record => {
      assert.ok(record.slot.phase === 'active');
      mutate(record.slot);
    }), /Wrong engine installation/);
    const saved = a.f.storage.value;
    mutate(slot);
    a.f.storage.value = { version: 2, installationId: 'a', slot };
    await assert.rejects(store.read(), /Wrong engine installation/);
    a.f.storage.value = saved;
  }
  await store.clear();
  assert.equal(a.f.storage.alarm, null);
  assert.equal(a.f.storage.rows, 0);
  assert.throws(() => l.wake(a.ref), /Wrong engine address/);
});
type Active = Extract<Awaited<ReturnType<EngineStore['read']>>, { phase: 'active' }>;

test('hosted permit and spend cannot cross active objects in either direction', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  const b = demand(l, 'b', await hostedSource('b'));
  await a.start();
  await b.start();
  for (const [local, other] of [[a, b], [b, a]] as const) {
    assert.equal((await local.target.engineLink(other.permit)).ok, false);
    assert.equal((await local.target.engineLink({ ...local.permit, source: other.permit.source })).ok, false);
    assert.equal((await local.target.engineEgress(other.spend())).allow, false);
    assert.equal((await local.target.engineEgress({ ...local.spend(), installationId: other.claim.installationId })).allow, false);
    assert.equal(local.f.grant()?.spent, 0);
    assert.ok((await local.target.engineEgress(local.spend())).allow);
    assert.equal((await local.target.engineEgress(local.spend())).allow, false);
  }
});

test('hosted Claude intercept checks, spends once and returns the durable report on link after an ID wake', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const handler = a.f.container.calls.https[0] as unknown as { fetch(request: Request): Promise<Response> };
  const restored = l.wake(a.ref);
  await l.settle();
  const calls = t.mock.method(restored, 'engineEgress');
  const response = await handler.fetch(l.post(a.spend().placeholder));
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(calls.mock.calls.map(({ arguments: [call] }) => [call.op, call.installationId]),
    ['check', 'spend', 'report', 'report'].map(op => [op, 'a']));
  assert.deepEqual(l.sends, [true]);
  assert.equal(a.f.container.calls.started.length, 1);
  const replay = await restored.engineLink(a.permit);
  assert.ok(replay.ok);
  assert.equal(replay.spent, 1);
  assert.deepEqual(replay.report, { state: 'final', seq: 1, responseId: 'msg', ending: { stop: 'none', blocks: [] },
    usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } });
  assert.equal((await handler.fetch(l.post(a.spend().placeholder))).status, 520);
  assert.equal(l.sends.length, 1);
});

test('an ID wake between check and spend proves the same daemon boot and session', async t => {
  for (const reboot of [false, true]) {
    const l = hosted(t, 'claude-code');
    const a = demand(l, 'a', await hostedSource('a'));
    await a.start();
    const spend = a.spend();
    const check = { op: 'check' as const, installationId: 'a', placeholder: spend.placeholder };
    assert.ok((await a.target.engineEgress(check)).allow);
    if (reboot) a.f.container.rebootWithSameKey();
    const restored = l.wake(a.ref);
    await l.settle();
    assert.equal((await restored.engineEgress(spend)).allow, !reboot);
    if (reboot) {
      assert.equal((await new EngineStore(a.f.storage, 'a').read()).phase, 'retired');
      assert.equal(a.f.container.calls.killed, 1);
      assert.equal(l.sends.length, 0);
    } else assert.equal(a.f.grant()?.spent, 1);
    assert.equal(a.f.container.calls.started.length, 1);
  }
});

test('outbound rejects foreign props at the object and independently requires an exact check acknowledgement', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const request = () => l.post(a.spend().placeholder);
  const read = t.mock.method(a.f.storage, 'get');
  assert.equal((await l.outbound(request(), l.env, { ...a.props, installationId: 'b' })).status, 520);
  assert.equal(read.mock.callCount(), 0);
  const denied = t.mock.method(a.target, 'recordDenied');
  const grants = t.mock.method(a.target, 'engineEgress');
  const { installationId: _, ...unscoped } = a.props;
  assert.equal((await l.outbound(request(), l.env, unscoped)).status, 520);
  const until = l.env.CHICKPEA_ENGINE_UNTIL;
  l.env.CHICKPEA_ENGINE_UNTIL = String(Date.now());
  assert.equal((await l.outbound(request(), l.env, a.props)).status, 520);
  l.env.CHICKPEA_ENGINE_UNTIL = until;
  assert.deepEqual(denied.mock.calls.map(call => call.arguments[2]), [undefined, 'a']);
  assert.equal(grants.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
  grants.mock.restore();
  const egress = a.target.engineEgress.bind(a.target);
  for (const patch of [{ installationId: 'b' }, { deploymentId: 'b' }]) {
    const calls = t.mock.method(a.target, 'engineEgress', async (call: Parameters<typeof egress>[0]) => {
      const answer = await egress(call);
      return call.op === 'check' ? { ...answer, ...patch } : answer;
    });
    assert.equal((await l.outbound(request(), l.env, a.props)).status, 520);
    assert.equal(calls.mock.callCount(), 1);
    calls.mock.restore();
  }
  assert.equal(a.f.grant()?.spent, 0);
  assert.equal(l.sends.length, 0);
});

test('outbound refuses a crossed spend acknowledgement before sending', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const egress = a.target.engineEgress.bind(a.target);
  t.mock.method(a.target, 'engineEgress', async (call: Parameters<typeof egress>[0]) => {
    const answer = await egress(call);
    return call.op === 'spend' ? { ...answer, installationId: 'b' } : answer;
  });
  assert.equal((await l.outbound(l.post(a.spend().placeholder), l.env, a.props)).status, 520);
  assert.equal(a.f.grant()?.spent, 1);
  assert.equal(l.sends.length, 0);
});

test('hosted teardown keeps the alarm through a lost owner release without any vacancy RPC', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const owner = l.owner(l.payer('a'));
  const storage = l.seats.get(l.payer('a'))!;
  const get = t.mock.method(l.env.ENGINE, 'getByName');
  const release = t.mock.method(owner, 'release', async () => { throw new Error('lost'); });
  const job = a.claim.request.job;
  const result = await a.target.engineLink({ op: 'release', installationId: 'a', turn: a.claim.turn,
    first: job, opened: [job.submissionId] });
  assert.ok(result.ok);
  await l.settle();
  assert.ok(release.mock.callCount());
  release.mock.restore();
  assert.equal((await new EngineStore(a.f.storage, 'a').read()).phase, 'closing');
  let now = Math.max(storage.alarm!, a.f.storage.alarm!) + 1;
  t.mock.method(Date, 'now', () => now);
  await storage.fire(() => l.wakeOwner(l.payer('a')).alarm());
  assert.equal(get.mock.callCount(), 0);
  assert.equal((storage.value as Map<string, unknown>).size, 1);
  await a.f.storage.fire(() => l.wake(a.ref).alarm());
  await l.settle();
  assert.equal(storage.value, undefined);
  assert.equal(storage.rows, 1);
  assert.ok(storage.monthly);
  const retired = await new EngineStore(a.f.storage, 'a').read();
  assert.ok(retired.phase === 'retired');
  assert.equal(a.f.storage.rows, 2);
  now = retired.collectAt + 1;
  await a.f.storage.fire(() => l.wake(a.ref).alarm());
  await l.settle();
  assert.equal(a.f.storage.rows, 0);
  assert.equal(a.f.storage.alarm, null);
  assert.throws(() => l.wake(a.ref), /Wrong engine address/);
});

test('hosted owner drops two orphaned seats at the fixed bound and late releases cannot free new epochs', async t => {
  const l = hosted(t, 'claude-code');
  l.env.CHICKPEA_ENGINE_OWNER_CAP = '2';
  const name = l.payer('a');
  const owner = l.owner(name);
  const storage = l.seats.get(name)!;
  const vacancy = t.mock.method(l.env.ENGINE, 'getByName');
  const ref = l.ref('a', 'first');
  const epoch = randomUUID();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const expires = now + 120_000;
  assert.ok((await owner.claim(ref, expires, 32, epoch)).ok);
  assert.ok((await owner.claim(l.ref('a', 'second'), expires, 32, randomUUID())).ok);
  const third = l.ref('a', 'third');
  const attempt = () => l.owner(name).claim(third, now + 120_000, 32, randomUUID());
  assert.equal(storage.alarm, expires);
  now = expires;
  await storage.fire(() => l.wakeOwner(name).alarm());
  assert.equal(storage.alarm, expires + FULL);
  now = expires + FULL - 1;
  assert.deepEqual(await attempt(), { ok: false, reason: 'capacity' });
  now++;
  await storage.fire(() => l.wakeOwner(name).alarm());
  assert.equal(storage.rows, 1);
  assert.ok(storage.monthly);
  assert.equal(storage.alarm, null);
  assert.equal(vacancy.mock.callCount(), 0);
  assert.ok((await attempt()).ok);
  const replacement = randomUUID();
  assert.ok((await l.owner(name).claim(ref, now + 120_000, 32, replacement)).ok);
  const writes = storage.writes;
  await l.wakeOwner(name).release(ref, epoch);
  await l.owner(name).release(third, epoch);
  assert.equal(storage.writes, writes);
  assert.equal((storage.value as Map<string, unknown>).size, 2);
  await l.owner(name).release(ref, replacement);
  assert.equal((storage.value as Map<string, unknown>).size, 1);
});

test('an owner recovers when the engine disappears after taking its seat but before committing work', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  const name = l.payer('a');
  l.owner(name);
  const seat = l.seats.get(name)!;
  const interrupted = Promise.withResolvers<void>();
  const transaction = a.f.storage.transaction.bind(a.f.storage);
  t.mock.method(a.f.storage, 'transaction', (callback: Parameters<typeof transaction>[0]) => {
    if (!seat.value) return transaction(callback);
    interrupted.resolve();
    return new Promise(() => {});
  });
  await Promise.race([interrupted.promise, a.target.engineLink(a.claim).then(() => assert.fail('binding completed'))]);
  assert.equal(a.f.storage.rows, 0);
  assert.equal(a.f.storage.alarm, null);
  assert.equal(a.f.container.calls.started.length, 0);
  assert.equal((seat.value as Map<string, unknown>).size, 1);
  const late = seat.alarm! + FULL + 1;
  t.mock.method(Date, 'now', () => late);
  await seat.fire(() => l.wakeOwner(name).alarm());
  assert.equal(seat.rows, 1);
  assert.ok(seat.monthly);
  assert.equal(seat.alarm, null);
});

test('a hosted engine releases its attempted epoch when both owner acknowledgements time out', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  const owner = l.owner(l.payer('a'));
  const seat = l.seats.get(l.payer('a'))!;
  const claim = owner.claim.bind(owner);
  const calls = t.mock.method(owner, 'claim', async (...args: Parameters<typeof claim>) => {
    assert.ok((await claim(...args)).ok);
    return new Promise(() => {});
  });
  const release = t.mock.method(owner, 'release');
  assert.deepEqual(await a.target.engineLink(a.claim), { ok: false, reason: 'unavailable' });
  await l.settle();
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(release.mock.callCount(), 1);
  const epoch = calls.mock.calls[0]!.arguments[3];
  assert.equal(calls.mock.calls[1]!.arguments[3], epoch);
  assert.deepEqual(release.mock.calls[0]!.arguments, [a.ref, epoch]);
  assert.equal(seat.rows, 1);
  assert.ok(seat.monthly);
  assert.equal(seat.alarm, null);
  assert.equal(a.f.storage.rows, 0);
  assert.equal(a.f.storage.alarm, null);
  assert.equal(a.f.container.calls.started.length, 0);
});

test('a running hosted turn keeps its seat until its own lease ends', async t => {
  const l = hosted(t, 'claude-code');
  l.env.CHICKPEA_ENGINE_OWNER_CAP = '1';
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const name = l.payer('a');
  const seat = l.seats.get(name)!;
  const now = a.f.grant()!.expiresAt - 1;
  t.mock.method(Date, 'now', () => now);
  await seat.fire(() => l.wakeOwner(name).alarm());
  assert.ok(a.f.container.api.running);
  assert.deepEqual(await l.owner(name).claim(l.ref('a', 'other'), now + 5000, 32, randomUUID()),
    { ok: false, reason: 'capacity' });
  assert.equal((seat.value as Map<string, unknown>).size, 1);
});

test('a dead daemon on hosted outbound wake closes promptly and confirms a racing Stop', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const handler = a.f.container.calls.https[0] as unknown as { fetch(request: Request): Promise<Response> };
  const placeholder = a.spend().placeholder;
  a.f.container.state.reachable = false;
  const restored = l.wake(a.ref);
  await l.settle();
  const request = async () => {
    const start = Date.now();
    const reply = await handler.fetch(l.post(placeholder));
    return { status: reply.status, ms: Date.now() - start };
  };
  const guest = request();
  await new Promise(resolve => setTimeout(resolve, 500));
  const start = Date.now();
  const stopping = restored.engineLink({ op: 'exchange', installationId: 'a',
    request: { job: a.claim.request.job, command: { kind: 'stop' } } })
    .then(reply => ({ ok: reply.ok, ms: Date.now() - start }));
  while (a.f.grant()?.session === 'open' && Date.now() - start < 3000) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const fence = Date.now() - start;
  const [first, stop, second] = await Promise.all([guest, stopping, request()]);
  t.diagnostic(`Guest ${first.ms} ms, Stop fence ${fence} ms, Stop reply ${stop.ms} ms, second guest ${second.ms} ms`);
  assert.equal(first.status, 520);
  assert.equal(second.status, 520);
  assert.ok(stop.ok);
  assert.ok(fence < 1500);
  assert.ok(first.ms >= 7500 && first.ms < 10000);
  assert.ok(stop.ms < 9500 && second.ms < 9500);
  assert.equal((await new EngineStore(a.f.storage, 'a').read()).phase, 'retired');
  assert.equal(a.f.container.calls.killed, 1);
  const probes = a.f.container.calls.fetched;
  const later = await request();
  assert.equal(later.status, 520);
  assert.equal(a.f.container.calls.fetched, probes);
  assert.equal(l.sends.length, 0);
});

test('guest-first recovery survives a daemon stall of 2.5 seconds', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const restored = l.wake(a.ref);
  await l.settle();
  const { state, calls } = a.f.container;
  state.reachable = false;
  const start = Date.now();
  const timer = setTimeout(() => { state.reachable = true; }, 2500);
  t.after(() => clearTimeout(timer));
  const check = await restored.engineEgress({ op: 'check', installationId: 'a', placeholder: a.spend().placeholder });
  t.diagnostic(`Guest after a 2500 ms daemon stall answered in ${Date.now() - start} ms`);
  assert.ok(check.allow);
  assert.equal((await new EngineStore(a.f.storage, 'a').read()).phase, 'active');
  assert.equal(calls.killed, 0);
  assert.equal(calls.started.length, 1);
  assert.ok((await restored.engineEgress(a.spend())).allow);
});

test('failed hosted reattachment cannot confirm Stop until destruction succeeds', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const spend = a.spend();
  a.f.container.rebootWithSameKey();
  const restored = l.wake(a.ref);
  await l.settle();
  const blocked = t.mock.method(a.f.container.api, 'destroy', async () => { throw new Error('Unavailable'); });
  assert.equal((await restored.engineEgress(spend)).allow, false);
  const stop = { op: 'exchange', installationId: 'a',
    request: { job: a.claim.request.job, command: { kind: 'stop' } } } as const;
  assert.equal((await restored.engineLink(stop)).ok, false);
  assert.equal((await new EngineStore(a.f.storage, 'a').read()).phase, 'closing');
  assert.ok(a.f.container.api.running);
  blocked.mock.restore();
  assert.ok((await restored.engineLink(stop)).ok);
  assert.equal(a.f.container.api.running, false);
  assert.equal((await new EngineStore(a.f.storage, 'a').read()).phase, 'retired');
});

test('process-wide hosted tenancy refuses unscoped transport keys', () => {
  const previous = process.env.CHICKPEA_TENANCY;
  process.env.CHICKPEA_TENANCY = 'installation';
  try {
    assert.throws(() => transportRing(transport));
    assert.throws(() => transportRing({ ...transport, CHICKPEA_TENANCY: 'standalone' }));
  } finally {
    if (previous === undefined) delete process.env.CHICKPEA_TENANCY;
    else process.env.CHICKPEA_TENANCY = previous;
  }
});

test('a wrong placeholder on an ID wake makes no daemon probe or attach post', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const { placeholder } = a.spend();
  const wrong = placeholder.slice(0, -1) + (placeholder.endsWith('0') ? '1' : '0');
  const restored = l.wake(a.ref);
  await l.settle();
  const { calls } = a.f.container;
  const posts = calls.posted.length;
  const probes = calls.fetched;
  const check = { op: 'check' as const, installationId: 'a', placeholder };
  assert.equal((await restored.engineEgress({ ...check, placeholder: wrong })).allow, false);
  assert.equal(calls.posted.length, posts);
  assert.equal(calls.fetched, probes);
  assert.ok((await restored.engineEgress(check)).allow);
  assert.ok(calls.posted.length > posts);
});

// Simulate time already used by registration so even a shorter per-call
// timeout (5 s for intercepts) would exceed the shared recovery deadline.
async function delayedRecovery(t: TestContext) {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const real = Date.now;
  let elapsed = 0;
  t.mock.method(Date, 'now', () => real() + elapsed);
  const restored = l.wake(a.ref);
  await l.settle();
  const api = a.f.container.api;
  const intercept = api.interceptAllOutboundHttp.bind(api);
  t.mock.method(api, 'interceptAllOutboundHttp', (handler: Parameters<typeof intercept>[0]) => {
    elapsed = 6500;
    return intercept(handler);
  });
  const spend = a.spend();
  const check = () => restored.engineEgress({ op: 'check', installationId: 'a', placeholder: spend.placeholder });
  const stop = () => restored.engineLink({ op: 'exchange', installationId: 'a',
    request: { job: a.claim.request.job, command: { kind: 'stop' } } });
  return { l, a, api, restored, check, stop, spend, real };
}

for (const hang of ['inspect', 'setInactivityTimeout'] as const) {
  test('hosted recovery bounds a stalled ' + hang + ' while Stop fences the turn', async t => {
    const { l, a, api, restored, check, stop, spend, real } = await delayedRecovery(t);
    const blocked = t.mock.method(api, hang, () => new Promise<never>(() => {}));
    const began = real();
    const guest = check();
    await new Promise(resolve => setTimeout(resolve, 500));
    const sent = real();
    const stopping = stop();
    while (a.f.grant()?.session === 'open' && real() - sent < 800) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const fence = real() - sent;
    assert.ok(fence < 800);
    const [reply, result] = await within(Promise.all([guest, stopping]), 3500);
    t.diagnostic(`${hang} after 6500 ms simulated, guest and Stop settled in ${real() - began} ms, fence ${fence} ms`);
    assert.equal(reply.allow, false);
    assert.equal((await restored.engineEgress(spend)).allow, false);
    assert.equal(l.sends.length, 0);
    const store = new EngineStore(a.f.storage, 'a');
    if (hang === 'inspect') {
      // Inspection is still unavailable after destroy. No absence proof yet.
      assert.equal(result.ok, false);
      assert.equal((await store.read()).phase, 'closing');
      assert.ok(l.seats.get(l.payer('a'))!.value);
      blocked.mock.restore();
      assert.ok((await stop()).ok);
    } else assert.ok(result.ok);
    assert.equal((await store.read()).phase, 'retired');
    assert.equal(l.seats.get(l.payer('a'))!.rows, 1);
  });
}

test('standalone failed acquisition sends no release after two failed owner calls', async t => {
  const f = setup(t);
  const claims = t.mock.method(availableOwner, 'claim', async () => { throw new Error('Unavailable'); });
  const releases = t.mock.method(availableOwner, 'release');
  const result = await f.link({ op: 'claim', turn, request: { job: jobFor(), command: startCommand } });
  assert.deepEqual(result, { ok: false, reason: 'unavailable' });
  assert.equal(claims.mock.callCount(), 2);
  assert.equal(releases.mock.callCount(), 0);
  assert.equal(f.storage.rows, 0);
});

for (const hang of ['attach post', 'intercept registration'] as const) {
  test('a hung ' + hang + ' gets only the remaining hosted recovery time', async t => {
    const { l, a, api, check, stop, real } = await delayedRecovery(t);
    let attempted = false;
    const stall = () => {
      attempted = true;
      return new Promise<never>(() => {});
    };
    if (hang === 'attach post') {
      a.f.container.state.beforeFetch = async body => { if (body.includes('"attach"')) await stall(); };
    } else t.mock.method(api, 'interceptOutboundHttps', stall);
    const began = real();
    const reply = await within(check(), 3500);
    const ms = real() - began;
    t.diagnostic(`Hung ${hang} after 6500 ms simulated, refusal in ${ms} ms`);
    assert.ok(attempted);
    assert.ok(ms >= 1200 && ms < 3500);
    assert.equal(reply.allow, false);
    assert.equal((await new EngineStore(a.f.storage, 'a').read()).phase, 'retired');
    assert.equal(a.f.container.calls.killed, 1);
    assert.ok((await stop()).ok);
    assert.equal(l.sends.length, 0);
  });
}

test('a stopped container at an ID wake is retired and returns its seat on the first check', async t => {
  const l = hosted(t, 'claude-code');
  const a = demand(l, 'a', await hostedSource('a'));
  await a.start();
  const seat = l.seats.get(l.payer('a'))!;
  assert.ok(seat.rows);
  a.f.container.state.running = false;
  const restored = l.wake(a.ref);
  await l.settle();
  const probes = a.f.container.calls.fetched;
  const reply = await restored.engineEgress({ op: 'check', installationId: 'a', placeholder: a.spend().placeholder });
  assert.equal(reply.allow, false);
  assert.equal(a.f.container.calls.fetched, probes);
  assert.equal(a.f.container.calls.started.length, 1);
  assert.equal((await new EngineStore(a.f.storage, 'a').read()).phase, 'retired');
  assert.equal(seat.rows, 1);
  assert.ok(seat.monthly);
  assert.equal(seat.alarm, null);
});

const HOUR = 3_600_000;
function monthly(t: TestContext, hours?: string) {
  const l = hosted(t, 'claude-code');
  if (hours !== undefined) Object.assign(l.env, { CHICKPEA_ENGINE_MONTHLY_HOURS: hours });
  const name = l.payer('a');
  const owner = l.owner(name);
  const storage = l.seats.get(name)!;
  const ref = l.ref('a');
  const epoch = randomUUID();
  let now = Date.UTC(2026, 11, 31, 22);
  t.mock.method(Date, 'now', () => now);
  return { ...l, name, owner, ownerForOther: l.owner(l.payer('b')), storage, ref, epoch,
    now: () => now, advance: (ms: number) => { now += ms; },
    usage: () => storage.monthly as { at: number; usedMs: number },
    claim: (ms: number, key = ref, token = epoch) => l.owner(name).claim(key, now + ms, 2, token),
  };
}

test('monthly hours survive release, renewal and eviction with the original claims format', async t => {
  const m = monthly(t);
  assert.ok((await m.claim(20_000)).ok);
  assert.deepEqual(m.storage.value, new Map([[m.ref, { epoch: m.epoch, expiresAt: m.now() + 20_000 }]]));
  m.advance(5000);
  m.wakeOwner(m.name);
  assert.ok((await m.claim(HOUR)).ok);
  m.advance(2000);
  await m.owner.release(m.ref, m.epoch);
  assert.deepEqual(m.usage(), { at: m.now(), usedMs: 7000 });
  assert.equal(m.storage.transactions, 3);
  assert.equal(m.storage.alarm, null);
  m.advance(5000);
  await m.owner.release(m.ref, m.epoch);
  assert.equal(m.usage().usedMs, 7000);
});

test('monthly hours end at the original expiry, including a late alarm and release', async t => {
  const m = monthly(t);
  m.advance(2 * HOUR);
  assert.ok((await m.claim(12_000)).ok);
  m.advance(20_000);
  await m.storage.fire(() => m.wakeOwner(m.name).alarm());
  assert.equal(m.usage().usedMs, 12_000);
  m.advance(10_000);
  await m.owner.release(m.ref, m.epoch);
  assert.equal(m.usage().usedMs, 12_000);
  assert.ok((await m.claim(5000)).ok);
  m.advance(FULL + 6000);
  await m.storage.fire(() => m.wakeOwner(m.name).alarm());
  assert.equal(m.usage().usedMs, 17_000);
  assert.equal(m.storage.alarm, null);
});

test('monthly hours sum both seats before admission and keep only live renewals at the limit', async t => {
  const m = monthly(t, '1');
  const second = engineSandboxId('second', 'a');
  const token = randomUUID();
  assert.ok((await m.claim(HOUR)).ok);
  assert.ok((await m.claim(HOUR, second, token)).ok);
  m.advance(HOUR / 2);
  const full = { ok: false, reason: 'capacity', monthlyHours: 1 };
  assert.deepEqual(await m.claim(HOUR, m.ref, randomUUID()), full);
  await m.owner.release(second, token);
  const refused = await m.claim(HOUR, second, randomUUID());
  assert.deepEqual(refused, full);
  // The previous peer reads only ok and reason, and never launches.
  const legacy = ({ ok, reason }: { ok: false; reason: 'capacity' }) => ({ ok, reason });
  assert.ok(!refused.ok);
  assert.deepEqual(legacy(refused), { ok: false, reason: 'capacity' });
  assert.ok((await m.claim(HOUR)).ok);
  m.advance(1000);
  await m.owner.release(m.ref, m.epoch);
  assert.equal(m.usage().usedMs, HOUR + 1000);
  assert.deepEqual(await m.claim(HOUR), full);
  assert.ok((await m.ownerForOther.claim(engineSandboxId('other', 'b'), m.now() + HOUR, 2, token)).ok);
});

test('monthly hours start at zero in the new UTC month and split a held seat at midnight', async t => {
  const m = monthly(t, '1');
  assert.ok((await m.claim(FULL)).ok);
  m.advance(HOUR);
  const other = engineSandboxId('other', 'a');
  assert.equal((await m.claim(HOUR, other)).ok, false);
  m.advance(HOUR);
  assert.ok((await m.claim(5000, other)).ok);
  assert.equal(m.usage().usedMs, 0);
  m.advance(3000);
  await m.owner.release(m.ref, m.epoch);
  assert.equal(m.usage().usedMs, 6000);
});

test('monthly hours accept pre-counter leases without charging invented history', async t => {
  const m = monthly(t);
  m.storage.value = new Map([[m.ref, { epoch: m.epoch, expiresAt: m.now() + 5000 }]]);
  m.storage.kv.set('chickpea.engine.installation.v1', 'a');
  assert.ok((await m.wakeOwner(m.name).claim(m.ref, m.now() + 5000, 2, m.epoch)).ok);
  m.advance(2000);
  await m.owner.release(m.ref, m.epoch);
  assert.equal(m.usage().usedMs, 2000);
});

test('a backwards clock during renewal cannot charge the same interval twice', async t => {
  const m = monthly(t);
  assert.ok((await m.claim(5000)).ok);
  m.advance(1000);
  assert.ok((await m.claim(10_000)).ok);
  m.advance(-500);
  assert.ok((await m.claim(20_000)).ok);
  m.advance(1500);
  await m.owner.release(m.ref, m.epoch);
  assert.equal(m.usage().usedMs, 2000);
});

test('an expired epoch still fenced for cleanup cannot renew at the monthly limit', async t => {
  const m = monthly(t, '1');
  assert.ok((await m.claim(HOUR)).ok);
  m.advance(HOUR);
  await m.storage.fire(() => m.owner.alarm());
  assert.equal(m.storage.alarm, m.now() + FULL);
  assert.deepEqual(await m.claim(HOUR), { ok: false, reason: 'capacity', monthlyHours: 1 });
  await m.owner.release(m.ref, m.epoch);
  assert.equal(m.storage.alarm, null);
});

test('monthly hours fail closed on invalid configuration', async t => {
  const m = monthly(t, '0');
  await assert.rejects(m.claim(HOUR), /Invalid engine monthly hours/);
  assert.equal(m.storage.rows, 0);
});

for (const first of ['claim', 'renew', 'release', 'alarm']) {
  test('a damaged monthly checkpoint blocks only new work until UTC rollover after ' + first, async t => {
    const m = monthly(t, '12');
    const other = engineSandboxId('other', 'a');
    const token = randomUUID();
    assert.ok((await m.claim(5000)).ok);
    assert.ok((await m.claim(10_000, other, token)).ok);
    m.storage.kv.set('chickpea.engine.monthly-hours.v1', { at: m.now(), usedMs: -1, private: 'never log' });
    const warnings = t.mock.method(console, 'warn', () => {});
    const refuse = async () => assert.deepEqual(await m.claim(HOUR, engineSandboxId('new', 'a'), randomUUID()),
      { ok: false, reason: 'capacity', monthlyHours: 12 });
    if (first === 'claim') await refuse();
    if (first === 'renew') assert.ok((await m.claim(6000)).ok);
    if (first === 'release') await m.owner.release(m.ref, m.epoch);
    if (first === 'alarm') {
      m.advance(5000);
      await m.storage.fire(() => m.owner.alarm());
    }
    await refuse();
    assert.ok((await m.claim(HOUR, other, token)).ok);
    await m.owner.release(other, token);
    m.advance(7000);
    await m.owner.release(m.ref, m.epoch);
    assert.equal(m.storage.alarm, null);
    assert.equal(m.storage.value, undefined);
    await refuse();
    assert.deepEqual(warnings.mock.calls.map(c => c.arguments),
      [[{ event: 'chickpea.native_engine.invalid_monthly_usage' }]]);
    m.advance(2 * HOUR);
    assert.ok((await m.claim(HOUR)).ok);
    assert.equal(m.usage().usedMs, 0);
  });
}

for (const [name, damage] of [
  ['unreadable', () => ({ at: 0, usedMs: -1 })],
  ['dated ahead', (now: number) => ({ at: now + 40 * 24 * HOUR, usedMs: 0 })],
  ['dated beyond any clock', () => ({ at: Number.MAX_SAFE_INTEGER, usedMs: 0 })],
] as const) {
  test('a damaged monthly checkpoint clears on the 1st for a workspace that is only ever refused: ' + name, async t => {
    const m = monthly(t);
    t.mock.method(console, 'warn', () => {});
    m.storage.kv.set('chickpea.engine.monthly-hours.v1', damage(m.now()));
    for (let i = 0; i < 2; i++) assert.equal((await m.claim(HOUR)).ok, false);
    m.advance(3 * HOUR);
    assert.ok((await m.claim(HOUR)).ok);
    assert.equal(m.usage().usedMs, 0);
  });
}

test('monthly hours require a positive whole number only for installation owners', async t => {
  const { engineMonthlyHours } = await import('../src/sandbox/native/engine-config.ts');
  assert.equal(engineMonthlyHours(undefined), 150);
  assert.equal(engineMonthlyHours('503'), 503);
  for (const bad of [0, '', '01', '0', '1.2', '1e2', '-1', '999999999999999999']) assert.throws(() => engineMonthlyHours(bad));
  const storage = new EngineMemory();
  const owner = new EngineOwner({ storage, blockConcurrencyWhile: (work: () => unknown) => work() } as never,
    { CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_MONTHLY_HOURS: '1' });
  const ref = engineSandboxId('local');
  const epoch = randomUUID();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.ok((await owner.claim(ref, now + FULL, 2, epoch)).ok);
  now += HOUR;
  assert.ok((await owner.claim(engineSandboxId('second'), now + FULL, 2, randomUUID())).ok);
  assert.equal(storage.kv.size, 0);
  assert.equal(storage.writes, 4);
});
