import { claudeSource, codexSource, scopeOf, transport } from './workspace-source.ts';
import { transportProof, transportRing } from '../../src/config/engine-transport-keys.ts';
import { sourceGeneration, type ClaimSource } from '../../src/sandbox/native/engine-source-contract.ts';
import { decodeEngine } from '../../src/sandbox/native/engine-spec.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { Fetcher } from '@cloudflare/workers-types';
import { engineSandboxId } from '../../src/sandbox/native/engine-config.ts';
import { EngineState, type EngineContainer } from '../../src/sandbox/native/engine-container.ts';
import { EngineStore } from '../../src/sandbox/native/engine-store.ts';
import type { EngineEgressCall, EngineLinkCall, EngineLinkResult, EngineRecord, OwnerRpc } from '../../src/sandbox/native/engine-contract.ts';
import { EngineMemory, availableOwner } from './engine-storage.ts';
import { engineDaemon, type DaemonOptions, type DaemonInput, type DaemonOutput } from '../../src/sandbox/native/daemon.ts';
import { ENGINE_DAEMON_PORT, ENGINE_DAEMON_PROTOCOL, ENGINE_KEY_HEADER, type EngineLaunch } from '../../src/sandbox/native/daemon-protocol.ts';
import { readProgress } from '../../src/sandbox/native/practice-worker.ts';

export const creator = 'member_owner';
export function scopedCall(call: EngineLinkCall, now = Date.now(), selected?: ClaimSource): EngineLinkCall {
  const engine = 'turn' in call ? decodeEngine(call.turn) : call.op === 'exchange' ? call.request.job.harness : call.job.harness;
  const base = selected ?? (engine === 'codex' ? codexSource : claudeSource);
  const updated = { ...base, authorizedAt: now };
  const source = { ...updated, proof: transportProof(transportRing(transport), updated) };
  const fence = { installation: source.installationId, connection: sourceGeneration(source) };
  const scoped = { deploymentId: source.installationId, ...call };
  if ('turn' in scoped) scoped.turn = { ...fence, ...scoped.turn };
  if (scoped.op === 'claim') scoped.source ??= source;
  if (scoped.op === 'exchange') {
    if (scoped.request.command.kind === 'permit') {
      scoped.source ??= source;
      scoped.expectedRevision ??= base.revision;
    }
    if (scoped.release) scoped.release = { ...scoped.release, turn: { ...fence, ...scoped.release.turn } };
  }
  return scoped;
}
type TestEgress<T = EngineEgressCall> = T extends EngineEgressCall
  ? Omit<T, 'deploymentId' | 'bindingDigest' | 'seal' | 'seq'> & { seq?: number; deploymentId?: string; bindingDigest?: string; seal?: string }
  : never;

export function jobFor(expiresAt = Date.now() + 300_000) {
  return {
    hostId: String(engineSandboxId(turn.turnJobId)), harness: 'claude-code', model: 'anthropic/claude-sonnet-4-6', fundingId: 'anthropic/',
    instanceId: 'instance', submissionId: String(randomUUID()), generation: 1, expiresAt,
  };
}
export type Job = ReturnType<typeof jobFor>;

export const turn = {
  turnJobId: 'turnjob_1', instanceId: 'instance', flueSubmissionId: 'flue_1', agentId: 'agent_a',
  apiModel: 'claude-sonnet-4-6',
};
export const startCommand = {
  kind: 'start' as const,
  turn: { instructions: 'Read only.', message: 'Order?', reads: [{ name: 'lookup', description: 'Lookup', inputSchema: {} }] },
};

export function setup(t: TestContext, execution?: DaemonOptions['execution'], timing?: DaemonOptions['timing']) {
  const storage = new EngineMemory();
  const clock = { now: Date.now() };
  const calls = {
    started: [] as Parameters<EngineContainer['start']>[0][], killed: 0, fetched: 0, posted: [] as Array<Record<string, unknown>>,
    http: [] as Fetcher[], https: [] as Fetcher[], timeout: 0,
  };
  const launches: EngineLaunch[] = [];
  const daemons: Array<{ key: string; handle(input: DaemonInput): Promise<DaemonOutput> }> = [];
  const jobs = new Map<string, Job>();
  const inputs: string[] = [];
  const state = { render: undefined as DaemonOptions['render'], pageResult: undefined as string | undefined, history: false, codexImages: true, holdTools: false, initialize: async () => {}, verify: async () => {}, running: false, reachable: true, beforeFetch: undefined as ((body: string) => Promise<void>) | undefined };

  function boot(key: string, preparation?: string) {
    const name = randomUUID();
    daemons.push({ key, handle: engineDaemon({
      boot: name, key, ...(state.render ? { render: state.render } : {}), ...(timing ? { timing } : {}), ...(preparation ? { preparation } : {}),
      async execution(launch, entry) {
        launches.push(launch);
        await state.verify();
        const started = Date.now();
        const verifyParked = async () => Date.now() - started;
        if (execution) return { verifyParked, ...await execution(launch, entry) };
        return {
          verifyParked,
          async execute(running, permit) {
            await state.initialize();
            await permit();
            inputs.push(running.message);
            if (state.holdTools) await new Promise<void>(resolve => running.signal.addEventListener('abort', () => resolve(), { once: true }));
            const output = await running.reads[0]!.call({ order: '43' }, 'toolu_1');
            await permit();
            return 'Order 43: ' + output;
          },
          async stop() { return true; },
          async erase() {},
        };
      },
    }) });
    state.running = true;
    state.reachable = true;
  }

  const api: EngineContainer = {
    get running() { return state.running; },
    images: { engine: 'test@sha256:' + 'a'.repeat(64) },
    start(options) {
      assert.ok(storage.synced && storage.alarm);
      calls.started.push(options);
      boot(options.env.CHICKPEA_ENGINE_KEY, options.env.CHICKPEA_ENGINE_PREPARE);
    },
    async inspect() {
      const last = calls.started.at(-1);
      return state.running && last ? { image: last.image, labels: last.labels } : null;
    },
    async setInactivityTimeout(ms) { calls.timeout = ms; },
    async interceptAllOutboundHttp(handler) { calls.http.push(handler); },
    async interceptOutboundHttps(host, handler) { assert.equal(host, '*'); calls.https.push(handler); },
    async destroy() { calls.killed++; state.running = false; },
    getTcpPort(port) {
      return { async fetch(request) {
        request.signal.throwIfAborted();
        const cancelled = Promise.withResolvers<never>();
        const abort = () => cancelled.reject(request.signal.reason);
        request.signal.addEventListener('abort', abort, { once: true });
        try { return await Promise.race([deliver(request), cancelled.promise]); }
        finally { request.signal.removeEventListener('abort', abort); }
      } };
      async function deliver(request: Request) {
        calls.fetched += 1;
        assert.equal(port, ENGINE_DAEMON_PORT);
        const daemon = daemons.at(-1);
        if (!state.running || !state.reachable || !daemon) throw new TypeError('connection refused');
        if (request.url.endsWith('/page')) {
          const binding = request.headers.get('x-chickpea-pdf-page')!;
          const output = await daemon.handle({ method: 'POST', path: '/page', key: request.headers.get(ENGINE_KEY_HEADER)!,
            body: binding, pdf: new Uint8Array(await request.arrayBuffer()), signal: request.signal });
          return new Response(output.jpeg ? Uint8Array.from(output.jpeg) : null, { status: output.status,
            headers: { 'content-type': 'image/jpeg', 'x-chickpea-pdf-page': binding,
              ...(state.pageResult ?? output.pageResult ? { 'x-chickpea-page-result': state.pageResult ?? output.pageResult! } : {}) } });
        }
        const body = await request.text();
        await state.beforeFetch?.(body);
        const message = JSON.parse(body) as { request?: { job: Job } };
        calls.posted.push(message as Record<string, unknown>);
        if (message.request) jobs.set(message.request.job.submissionId, message.request.job);
        const output = await daemon.handle({
          method: request.method, path: new URL(request.url).pathname,
          key: request.headers.get(ENGINE_KEY_HEADER) ?? undefined, body,
        });
        return output.body === undefined ? new Response(null, { status: output.status }) : Response.json(output.body, {
          status: output.status, headers: { 'x-chickpea-image-bytes': '8388608',
            ...(output.rejectedTool !== undefined && { 'x-chickpea-rejected-tool': String(output.rejectedTool) }),
            ...(state.codexImages ? { 'x-chickpea-codex-image-bytes': '8388608' } : {}),
            ...(state.render ? { 'x-chickpea-pdf-page': '1' } : {}),
            ...(state.history ? { 'x-chickpea-thread-history': '1' } : {}) },
        });
      }
    },
  };
  /** Ends every session directly, as the worker's own deadline would, so no worker timer outlives the test. */
  async function stopSessions() {
    for (const daemon of daemons) {
      for (const job of jobs.values()) {
        const body = JSON.stringify({ v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: 0, request: { job, command: { kind: 'stop' } } });
        await daemon.handle({ method: 'POST', path: '/link', key: daemon.key, body });
      }
    }
  }


  const container = { api, calls, launches, inputs, state, stopSessions, rebootWithSameKey: () => boot(daemons.at(-1)!.key) };
  const deps = {
    owner: (_id: string): OwnerRpc => availableOwner, cap: () => 4,
    store: new EngineStore(storage), container: api, outbound: () => ({} as Fetcher),
    allowed: () => true, until: clock.now + 3_600_000, now: () => clock.now, wait: async (ms: number) => { clock.now += ms; },
  };
  let engine = new EngineState(deps);
  const restart = () => { engine = new EngineState(deps); };
  t.after(() => container.stopSessions());

  const sources = new Map<string, ClaimSource>();
  const rawEgress = (call: EngineEgressCall, local?: boolean) => engine.egress(call, local);
  function link(call: EngineLinkCall) {
    const ref = 'turn' in call ? call.turn.installation : call.deploymentId ??
      (storage.value && (storage.value as EngineRecord).slot ? grant()?.deploymentId : undefined);
    const source = ref && sources.get(ref);
    return engine.link(scopedCall(call, clock.now, source || undefined));
  }
  async function egress(call: TestEgress) {
    const current = storage.value ? grant() : undefined;
    const source = current?.source ?? (current?.catalog ? codexSource : claudeSource);
    const request = call.op === 'check' ? call : { ...scopeOf(source),
      ...(call.op === 'report' ? {} : { seq: current?.permittedSeq ?? 1 }), ...call };
    const result = await engine.egress(request as EngineEgressCall);
    if (!result.allow || !result.seq) return result;
    const { deploymentId, bindingDigest, seal, source: returned, ...rest } = result;
    assert.deepEqual({ deploymentId, bindingDigest, seal }, scopeOf(source));
    if (call.op === 'spend' || call.op === 'models') assert.deepEqual(returned, source);
    else assert.equal(returned, undefined);
    return rest;
  }
  async function progress(job: Job, command: Extract<EngineLinkCall, { op: 'exchange' }>['request']['command']) {
    const result = await link({ op: 'exchange', request: { job, command } });
    assert.equal(result.ok, true, JSON.stringify(result));
    return readProgress(job, (result as Extract<EngineLinkResult, { ok: true }>).reply);
  }
  async function claimAndPermit(call: Extract<EngineLinkCall, { op: 'claim' }>) {
    const result = await link(call);
    if (!result.ok || readProgress(call.request.job, result.reply).kind !== 'model') return result;
    return link({ op: 'exchange', request: { job: call.request.job, command: { kind: 'permit', seq: 1 } } });
  }
  async function started(job = jobFor()) {
    const result = await claimAndPermit({ op: 'claim', turn, request: { job, command: startCommand } });
    assert.equal(result.ok, true, JSON.stringify(result));
    return { job, placeholder: container.launches.at(-1)!.placeholder };
  }
  /** The turn's next launch in place of `previous`, whose session ends first, as the harness ends it. */
  async function replaced(previous: Job, job = jobFor(previous.expiresAt)) {
    await progress(previous, { kind: 'stop' });
    await progress(previous, { kind: 'erase' });
    const result = await claimAndPermit({ op: 'claim', turn, request: { job, command: startCommand }, replaces: previous.submissionId });
    assert.equal(result.ok, true, JSON.stringify(result));
    return { job, placeholder: container.launches.at(-1)!.placeholder, result };
  }

  const grant = () => {
    const slot = (storage.value as EngineRecord).slot;
    return 'grant' in slot ? slot.grant : undefined;
  };
  return { storage, sources, rawEgress, deps, restart, container, clock, alarm: () => storage.fire(() => engine.alarm()), link, claimAndPermit, egress, progress, started, replaced, grant };
}
