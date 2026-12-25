import { companionFailure } from './engine-link-log.ts';
import { envelopeDigest, validSource } from './engine-source-contract.ts';
import { EngineTiming, type TimingRefs } from './engine-timing.ts';
import { scopeInstallationEnv } from '../../config/installation-scope.ts';
import { companionRoutes, decodeEngine } from './engine-spec.ts';
import { companion } from './engine-policies.ts';
import {
  denied, localReply, loggedMethods, isRecord, json, UPSTREAM_ERROR_BODY, type EngineOutboundDeps, type OutboundEnv,
  type Arrival, type OutboundPolicy, type Outcome, type UsageReport,
} from './engine-policy.ts';
import { engineUntil } from './engine-config.ts';

export { decideEngineEgress, usageScanner, type EngineEgressDecision } from './engine-policies.ts';
export { ENGINE_MAX_OUTPUT_TOKENS } from './practice-worker.ts';
export type { EngineOutboundDeps } from './engine-policy.ts';

type Policies = Readonly<Record<string, { policy: OutboundPolicy; provider: string }>>;

function owner(props: unknown, registry: Policies) {
  if (!isRecord(props) || Object.getPrototypeOf(props) !== Object.prototype) return;
  const id: unknown = Object.getOwnPropertyDescriptor(props, 'containerId')?.value;
  const explicit = Object.hasOwn(props, 'engine');
  const scoped = Object.hasOwn(props, 'installationId');
  const installationId: unknown = scoped ? Object.getOwnPropertyDescriptor(props, 'installationId')?.value : undefined;
  if (scoped && (!explicit || typeof installationId !== 'string' || !installationId)) return;
  if (Reflect.ownKeys(props).length !== (scoped ? 3 : explicit ? 2 : 1)) return;
  const engine: unknown = explicit ? Object.getOwnPropertyDescriptor(props, 'engine')?.value : decodeEngine();
  if (typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && typeof engine === 'string' && Object.hasOwn(registry, engine)) return {
    containerId: id, engine, ...(typeof installationId === 'string' ? { installationId } : {}),
  };
}

class OutboundTiming extends EngineTiming {
  refs: TimingRefs | undefined;

  rejected = false;
  denied?: (line: unknown) => Promise<void>;
  writer?: WritableStreamDefaultWriter<Uint8Array>;

  private readonly defer: (task: Promise<unknown>) => void;
  constructor(defer: (task: Promise<unknown>) => void) { super(); this.defer = defer; }

  // A platform waitUntil timeout warning could retain the intercepted URL.
  // Give each write, close or fallback RPC its own shorter, quiet deadline.
  private deliver(task: Promise<void>) {
    this.defer(new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 10_000);
      const done = () => { clearTimeout(timer); resolve(); };
      void task.then(done, done);
    }));
  }

  send(line: unknown) {
    try {
      const task = this.writer ? this.writer.write(new TextEncoder().encode(JSON.stringify(line) + '\n')) : this.denied?.(line);
      if (task) this.deliver(task);
    } catch { /* Never await delivery or propagate a broken stream. */ }
  }

  end() {
    if (this.refs && this.writer) this.send(this.finishTrace());
    try { if (this.writer) this.deliver(this.writer.close()); }
    catch { /* Already closed. */ }
  }
}

// A fetch handler can resolve before the upstream or usage scanner fails.
// Keep a single reader, propagate cancellation and never read ahead.
function responseStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) { controller.error(companionFailure(error)); }
    },
    async cancel() {
      try { await reader.cancel(); }
      catch (error) { throw companionFailure(error); }
    },
  }, { highWaterMark: 0 });
}

async function answer(
  request: Request, rawEnv: unknown, target: ReturnType<typeof owner>, deps: EngineOutboundDeps, timing: OutboundTiming, registry: Policies,
): Promise<Outcome> {
  const env = rawEnv as OutboundEnv;
  if (!target) return denied('denied_request');
  const { engine, containerId, installationId } = target;
  const { policy, provider } = registry[engine]!;
  const address = () => {
    const id = env.ENGINE.idFromString(containerId);
    return id.toString() === containerId ? id : undefined;
  };
  // Resolve a fresh stub only when no writer is available, including after
  // a failed check. This RPC never touches the grant.
  timing.denied = line => {
    const id = address();
    return id ? env.ENGINE.get(id).recordDenied(engine, line, installationId) : Promise.resolve();
  };
  const until = engineUntil(env.CHICKPEA_ENGINE_UNTIL);
  if (Date.now() >= until) return denied('denied_request');
  if (env.CHICKPEA_TENANCY === 'installation') {
    if (!installationId ||
        !companionRoutes(env.CHICKPEA_NATIVE_ENGINES).some(route => route.engine === engine)) return denied('denied_request');
  } else if (env.CHICKPEA_TENANCY !== 'standalone' || installationId !== undefined) return denied('denied_request');
  const installation = installationId ? { installationId } : {};
  const decision = policy.identify(request);
  if (!decision || 'response' in decision) return decision ?? denied('denied_request');
  const { placeholder } = decision;
  const id = address();
  if (!id) return denied('denied_request');
  const stub = env.ENGINE.get(id);
  // Engine-specific placeholder prefixes also bind every RPC to the recorded engine.
  const arrival = await timing.measure('provider', 'grant_check',
    () => stub.engineEgress({ op: 'check', placeholder, ...installation }, decision.local, engine), result => !result.allow);
  try { if (arrival.sink) timing.writer = arrival.sink.getWriter(); }
  catch { /* A missing or broken sink is independent of the grant. */ }
  if (arrival.allow && (decision.local || policy.traceCheck)) timing.refs = arrival.timing;
  if (!arrival.allow || arrival.installationId !== installationId || (!arrival.seq && !decision.local)) return denied('denied_grant', 'grant_check');
  const { deploymentId, bindingDigest, seal } = arrival;
  const checked = await decision.validate(arrival, timing);
  if ('response' in checked) return checked;
  if (!deploymentId || installationId && deploymentId !== installationId || !bindingDigest || !seal || arrival.source || !arrival.seq) return denied('denied_grant', 'grant_authority');
  const authority = { deploymentId, bindingDigest, seal, ...installation };
  const scoped = (answer: Arrival) => answer.installationId === installationId && answer.deploymentId === deploymentId &&
    answer.bindingDigest === bindingDigest && answer.seal === authority.seal && answer.seq === arrival.seq;
  const matches = (answer: Arrival) => answer.source?.installationId === deploymentId &&
    validSource(answer.source) &&
    answer.source.provider + '/' === provider && answer.source.bindingDigest === bindingDigest &&
    envelopeDigest(answer.source) === authority.seal;
  // Only a pre-consumption refusal for this exact binding can replace the
  // seal. Never replay a lost RPC, change credit, or repeat a vendor request.
  const reserve = async (operation: { op: 'models' } | { op: 'spend'; model: string }) => {
    const attempt = () => stub.engineEgress({ ...operation, placeholder, seq: arrival.seq, ...authority });
    const result = await attempt();
    if (result.allow || result.resealed?.v !== 1 || arrival.seq !== 1 || result.resealed.seal === seal ||
        request.signal.aborted || Date.now() >= until) return result;
    authority.seal = result.resealed.seal;
    return attempt();
  };
  // Select the key from the verified object scope only after reservation.
  const transportEnv = () => installationId ? scopeInstallationEnv({
    ENGINE: env.ENGINE, CHICKPEA_TENANCY: env.CHICKPEA_TENANCY, CHICKPEA_ENGINE_UNTIL: env.CHICKPEA_ENGINE_UNTIL,
    ...(env.CHICKPEA_ENGINE_TRANSPORT_KEY ? { CHICKPEA_ENGINE_TRANSPORT_KEY: env.CHICKPEA_ENGINE_TRANSPORT_KEY } : {}),
  }, { installationId }) : env;
  if ('read' in checked) {
    if (!arrival.binding) return denied('denied_grant', 'models_binding');
    const reserved = await reserve({ op: 'models' });
    if (!reserved.allow) return localReply(arrival.seq);
    const { source, listEpoch: epoch } = reserved;
    if (!scoped(reserved) || !source || !epoch || !matches(reserved) || request.signal.aborted ||
        Date.now() >= until) return denied('denied_grant', 'models_reservation');
    const renew = async () => {
      const call = { op: 'listRenewal' as const, placeholder, ...authority, seq: reserved.seq, epoch };
      try { await stub.engineEgress(call); }
      catch { await env.ENGINE.get(id).engineEgress(call).catch(() => {}); }
    };
    return checked.read({ env: transportEnv(), deps, reserved: { ...reserved, source }, renew });
  }
  const spend = await timing.measure('provider', 'grant_spend',
    () => reserve({ op: 'spend', model: checked.model }), result => !result.allow);
  if (!spend.allow || !scoped(spend)) return denied('denied_grant', 'grant_spend');
  timing.refs = spend.timing ?? timing.refs;
  let latest: UsageReport | undefined;
  const storeReport = async (report: UsageReport) => {
    const call = { op: 'report' as const, placeholder, ...authority, report: { ...report, seq: spend.seq } };
    const stored = await timing.measure('provider', 'usage_report', async () => {
      try { return await stub.engineEgress(call); }
      catch (error) {
        if (error && typeof error === 'object' &&
            ('overloaded' in error && error.overloaded || 'name' in error && error.name === 'AbortError')) throw error;
        // Only the observation is replayable. Never repeat spend or the POST.
        return env.ENGINE.get(id).engineEgress(call);
      }
    }, result => !result.allow);
    if (!stored.allow || !scoped(stored)) throw new Error('The grant ended before its usage was stored.');
    latest = report;
  };
  const interrupted = async () => {
    const report = policy.interrupted?.(latest);
    if (report) await storeReport(report);
  };
  const { source } = spend;
  if (!source || !matches(spend) || Date.now() >= until || request.signal.aborted) {
    await interrupted();
    return denied('denied_grant', 'grant_source');
  }
  const transport = transportEnv();
  const upstream = await timing.measure('provider', 'upstream_headers', () => checked.send(transport, deps, source), response => !response.ok)
    .catch(async error => { await interrupted(); throw error; });
  if (upstream.ok && !upstream.body) await interrupted();
  const headersAt = timing.now();
  const sent = { seq: spend.seq, ...policy.metadata?.(upstream.headers) };

  const { status } = upstream;
  if (status < 200 || status > 299) {
    // An error body can quote the request and names the account, so the CLI gets a fixed one and the log gets its class.
    // A rejected credential must not wait on a possibly stalled error stream.
    const { fields, rejected, renew, exhausted } = await policy.refusal(upstream, sent.limits);
    if (rejected || renew) {
      const proof = installationId && rejected ? policy.rejectionProof?.(transport, source) : undefined;
      if (installationId && rejected && !proof) return denied('denied_grant', 'rejection_proof');
      await storeReport({
        state: 'unknown', responseId: '', refusal: { v: 1, kind: renew ? 'renew' : 'rejected', id: bindingDigest,
          ...(proof ? { proof } : {}) },
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
    } else if (exhausted) {
      await storeReport({ state: 'unknown', responseId: '', refusal: { v: 1, kind: 'plan_limit' },
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    } else await interrupted();
    timing.rejected = !!rejected;
    const passable = status >= 300 && status <= 599 && status !== 304 ? status : 502;
    const retryAfter = policy.retryAfter?.(upstream.headers);
    // The pin recognizes this fixed code on HTTP 400. Keep upstream
    // identifiers, parameters and prose out of the CLI as for any refusal.
    const body = engine === 'codex' && status === 400 && fields.errorCode === 'context_length_exceeded'
      ? '{"type":"error","error":{"type":"api_error","message":"The model request failed.","code":"context_length_exceeded"}}'
      : UPSTREAM_ERROR_BODY;
    return {
      response: json(passable, body, retryAfter && retryAfter.length <= 64 ? retryAfter : undefined),
      decision: 'upstream_refused', ...sent, ...fields,
    };
  }

  // Timestamp bytes as they enter the existing scanner, before any usage RPC.
  const first = timing.start('provider', 'first_sse', headersAt);
  const text = timing.start('provider', 'first_answer_delta', headersAt);
  const last = timing.start('provider', 'last_byte', headersAt);
  let lastAt: number | undefined;
  const scanner = policy.scan(storeReport, () => {
    lastAt = timing.now();
    first('ok', undefined, lastAt);
  }, () => text('ok', undefined, lastAt), checked.tools);
  const passed = policy.responseHeaders(upstream.headers);
  // Observe the same pipe's completion (including cancellation) without a
  // second consumer, buffering, or delaying the return of the response.
  const body = upstream.body;
  if (body) {
    const end = (outcome: 'ok' | 'error') => {
      if (lastAt !== undefined) last(outcome, undefined, lastAt);
      timing.end();
    };
    void body.pipeTo(scanner.writable, policy.pipeOptions?.(request) ?? {}).then(() => end('ok'), async () => {
      try { await interrupted(); } catch { /* Stop also settles pending usage under the grant fence. */ }
      end('error');
    }).catch(() => { /* A timing failure after response delivery cannot reject the invocation. */ });
  }
  return {
    response: new Response(body ? responseStream(scanner.readable) : null, { status, headers: passed }),
    decision: 'forwarded', ...sent,
  };
}

export function engineOutbound(deps: EngineOutboundDeps, registry: Policies = companion) {
  const loggedPath = (url: string) => {
    for (const { policy } of Object.values(registry)) {
      const label = policy.path(url);
      if (label) return label;
    }
    return 'other';
  };
  return async (request: Request, rawEnv: unknown, props: unknown, defer: (task: Promise<unknown>) => void = () => {}) => {
    let began: number | undefined;
    try { began = deps.now(); } catch { /* The clock is only for logging. */ }
    const timing = new OutboundTiming(defer);
    let outcome: Outcome;
    try {
      const target = owner(props, registry);
      outcome = await answer(request, rawEnv, target, deps, timing, registry);
    } catch {
      outcome = denied('failed');
    }
    try {
      timing.send({
        decision: outcome.decision, rejected: timing.rejected,
        ...('reason' in outcome ? { reason: outcome.reason } : {}),
        ...(outcome.decision === 'models' ? { modelCount: outcome.modelCount } : {}),
        method: loggedMethods.includes(request.method) ? request.method : 'other', path: loggedPath(request.url),
        status: outcome.response.status, seq: outcome.seq, ms: began === undefined ? 0 : deps.now() - began,
        limits: outcome.limits, errorType: outcome.errorType, planRefusal: outcome.planRefusal,
        errorCode: outcome.errorCode, errorParam: outcome.errorParam,
      });
    } catch { /* Logging cannot affect the answer. */ }
    if (outcome.decision !== 'forwarded' || !outcome.response.body) timing.end();
    return outcome.response;
  };
}

export const engineModelOutbound = engineOutbound({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});
