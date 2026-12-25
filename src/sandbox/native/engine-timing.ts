import { engineLog, submissionRefFields } from '../../observability/engine-log.ts';
import { createHash } from 'node:crypto';
import { codecFor, failurePhases, type Telemetry, type Failure, type Method, type Reason } from './engine-telemetry.ts';
import { clock, type engineTimingOrigin } from './engine-clock.ts';

/** Private timing only. No free-form labels or attributes. */
const daemonPhases = [
  'listening', 'ca_trust', 'home_ready', 'bridge_listening', 'permit_wait', 'prompt_written',
  'spawn', 'privilege_check', 'stdin_sent', 'mcp_initialize', 'mcp_tools_list',
  'first_stdout', 'first_answer', 'exit', 'close', 'prepared', 'claimed', 'bridge_attached', 'input_released',
  'boot_prepare', 'empty_bridge', 'catalog_refresh', 'catalog_status', 'catalog_fallback', 'app_initialize', 'thread_start', 'first_answer_delta',
  // Append only. The daemon sends phase indices and old readers ignore an unknown snapshot.
  ...failurePhases,
] as const;
const FAILURE_TAG = 1000;
const EXIT_TAG = 2000;
const exitClasses = ['zero', 'one', 'other', 'sigterm', 'sigkill'] as const;
const stages = ['before_output', 'before_request', 'during_request', 'after_answer'] as const;
export type ExitStage = typeof stages[number];
type ExitClass = typeof exitClasses[number];
export const providerPhases = [
  'body_read', 'grant_check', 'grant_spend', 'upstream_headers', 'first_sse', 'first_answer_delta', 'last_byte', 'usage_report',
] as const;
const phases = [
  ...daemonPhases, 'process_exit',
  'step_to_link', 'answer_to_flue', 'authorize_start', 'authorize_permit', 'authorize_result',
  'authorize_answer', 'authorize_read', 'authorize_prefix', 'authorize_interruption', 'authorize_refresh',
  'start', 'attach', 'poll', 'permit', 'result', 'stop', 'erase', 'release', 'render',
  'admission', 'reserve', 'container_start', 'inactivity_timeout', 'intercept_http', 'intercept_https',
  'readiness', 'active_commit', 'daemon_start', 'daemon_attach', 'daemon_poll', 'daemon_permit',
  'daemon_result', 'daemon_stop', 'daemon_erase', 'spend_commit', 'revoke', 'destroy',
  ...providerPhases,
  'prepare', 'claim', 'prepare_dispatch', 'prepare_ingress', 'claim_encode', 'prepare_requested', 'parked_verified', 'claim_received', 'claim_to_first_request',
  'spare_age', 'spare_drop', 'claim_fallback', 'spare_hit', 'spare_miss', 'spare_bind', 'spare_refill',
  'claim_parked', 'claim_booting', 'claim_none',
  'prepare_to_parked', 'owner_promotion', 'idle_promotion', 'readiness_retry', 'daemon_prepare', 'daemon_claim', 'daemon_restore',
] as const;
export const outcomes = ['ok', 'refused', 'error'] as const;
type Outcome = typeof outcomes[number];
type Phase = typeof phases[number];
export interface EngineSpan {
  name: 'link' | 'boot' | 'cli' | 'provider' | 'close';
  phase: Phase;
  startMs: number;
  endMs: number;
  outcome: Outcome;
  count?: number;
  ageMs?: number;
  reason?: 'fill_failed' | 'evicted' | 'proof_lost' | 'expired' | 'owner_drop' | 'prediction_lost' | 'gone' | Reason;
  method?: Method;
  exitClass?: ExitClass;
  stage?: ExitStage;
  instance?: 'standard-1' | 'standard-2' | 'standard-4' | 'custom-4-2';
}
// An off-route request must not touch the grant. Join its refusal to the
// owning launch without logging the object ID or trusting request fields.
export function containerRef(id: string) {
  return 'container_' + createHash('sha256').update(id).digest('hex').slice(0, 24);
}

export interface TimingRefs { flueSubmissionRef?: string; turnRef: string; launchRef: string }
export interface EngineTrace extends TimingRefs {
  event: 'chickpea.native_engine.trace';
  process: 'main' | 'companion' | 'daemon' | 'outbound';
  anchorMs: number;
  spans: EngineSpan[];
  dropped: number;
}

const LIMIT = 64;
const round = (ms: number) => Math.round(ms * 1000) / 1000;

export class EngineTiming {
  private origin: number | undefined;
  private anchorMs: number | undefined;
  private readonly spans: EngineSpan[] = [];
  private dropped = 0;
  private flushed = false;

  constructor(start: boolean | ReturnType<typeof engineTimingOrigin> = false) {
    if (typeof start === 'object') {
      this.origin = start.origin;
      this.anchorMs = start.anchorMs;
    } else if (start) {
      this.origin = 0;
      this.anchorMs = performance.timeOrigin;
    }
  }

  now() {
    const current = clock();
    this.origin ??= current;
    this.anchorMs ??= Date.now();
    return Math.max(0, round(current - this.origin));
  }

  start(name: EngineSpan['name'], phase: Phase, startMs = this.now(), instance?: EngineSpan['instance']) {
    let done = false;
    return (outcome: Outcome = 'ok', count?: number, endMs = this.now(), detail?: Pick<EngineSpan, 'reason' | 'ageMs'>) => {
      if (done || this.flushed || !phases.includes(phase)) return;
      done = true;
      if (this.spans.length >= LIMIT) { this.dropped++; return; }
      this.spans.push({
        name, phase, startMs, ...detail, endMs: Math.max(startMs, endMs), outcome,
        ...(instance ? { instance } : {}), ...(count === undefined ? {} : { count }),
      });
    };
  }

  driverFailure(phase: Failure, reason: Reason, method?: Method) {
    const at = this.now();
    this.retain({ name: 'cli', phase, startMs: at, endMs: at, outcome: 'error', reason, ...(method && { method }) });
  }

  processExit(code: number | null, signal: NodeJS.Signals | null, stage: ExitStage) {
    const at = this.now();
    const exitClass = signal === 'SIGTERM' ? 'sigterm' : signal === 'SIGKILL' ? 'sigkill' :
      code === 0 ? 'zero' : code === 1 ? 'one' : 'other';
    this.retain({ name: 'cli', phase: 'process_exit', startMs: at, endMs: at, outcome: 'ok', exitClass, stage });
  }

  // Keep both the failure and the exit, in either order, on a full trace.
  private retain(span: EngineSpan) {
    if (this.spans.length === LIMIT) { this.spans.shift(); this.dropped++; }
    this.spans.push(span);
  }

  // An isolate can reattach without a previous snapshot. Never attribute
  // a predecessor's failure or exit to a replacement in the same daemon.
  beginDriver() {
    for (let i = this.spans.length - 1; i >= 0; i--) {
      const span = this.spans[i]!;
      if (span.exitClass || codecFor(span.phase)) this.spans.splice(i, 1);
    }
  }

  get hasDriverObservation() {
    return this.spans.some(span => span.exitClass || codecFor(span.phase) && span.outcome === 'error');
  }

  sync<T>(name: EngineSpan['name'], phase: Phase, run: () => T, instance?: EngineSpan['instance']): T {
    const finish = this.start(name, phase, this.now(), instance);
    try {
      const result = run();
      finish();
      return result;
    } catch (error) {
      finish('error');
      throw error;
    }
  }

  async measure<T>(name: EngineSpan['name'], phase: Phase, run: () => Promise<T>, refused?: (value: T) => boolean) {
    const finish = this.start(name, phase);
    try {
      const result = await run();
      finish(refused?.(result) ? 'refused' : 'ok');
      return result;
    } catch (error) {
      finish('error');
      throw error;
    }
  }

  protected finishTrace() {
    if (this.flushed) return;
    this.flushed = true;
    return { anchorMs: this.anchorMs ?? Date.now(), spans: this.spans, dropped: this.dropped };
  }

  flush(process: EngineTrace['process'], refs: TimingRefs) {
    const trace = this.finishTrace();
    if (trace) emit(process, refs, trace.anchorMs, trace.spans, trace.dropped);
  }

  // A cumulative snapshot allows an erased launch to be replaced in the same daemon.
  // Only numbers cross the container boundary. The companion keeps the latest snapshot.
  snapshot(): number[] {
    return [this.anchorMs ?? Date.now(), this.dropped, ...this.spans.flatMap(span => {
      if (span.exitClass && span.stage) {
        return [EXIT_TAG, span.startMs, exitClasses.indexOf(span.exitClass), stages.indexOf(span.stage)];
      }
      const index = daemonPhases.findIndex(phase => phase === span.phase);
      // A tagged failure is always instantaneous and always an error. Use
      // its two redundant slots for the site and optional method indices.
      const codec = codecFor(span.phase);
      if (codec && span.reason) {
        return [FAILURE_TAG + index, span.startMs, codec.reasons.findIndex(word => word === span.reason),
          span.method ? codec.methods.findIndex(word => word === span.method) + 1 : 0];
      }
      return [index, span.startMs, span.endMs, outcomes.indexOf(span.outcome)];
    })];
  }
}

// The original v6 daemon knew 27 timing phases and 12 driver failures.
// Project only those entries for a reader that has not opted into exits.
export function legacyTiming(data: number[]) {
  const legacy = data.slice(0, 2);
  for (let i = 2; i < data.length; i += 4) {
    const tag = data[i]!;
    if (tag < 39 || tag >= FAILURE_TAG && tag < FAILURE_TAG + 39) legacy.push(...data.slice(i, i + 4));
  }
  return legacy;
}

export function validRefs({ turnRef, launchRef }: TimingRefs) {
  return typeof turnRef === 'string' && typeof launchRef === 'string' &&
    /^turn_[a-f0-9]{24}$/.test(turnRef) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(launchRef);
}

function emit(process: EngineTrace['process'], { turnRef, launchRef, flueSubmissionRef }: TimingRefs, anchorMs: number, spans: EngineSpan[], dropped: number) {
  if (!validRefs({ turnRef, launchRef })) return;
  try {
    console.info({ event: 'chickpea.native_engine.trace', process, turnRef, launchRef, ...submissionRefFields(flueSubmissionRef), anchorMs, spans, dropped } satisfies EngineTrace);
  } catch { /* Timing never gates a turn. */ }
}

function daemonSpans(data: number[]) {
  if (data.length < 2 || (data.length - 2) % 4 || !Number.isSafeInteger(data[1]) || data.length > 2 + LIMIT * 4 ||
      data.some(n => !Number.isFinite(n) || n < 0)) return;
  const spans: EngineSpan[] = [];
  for (let i = 2; i < data.length; i += 4) {
    const index = data[i]!;
    const startMs = data[i + 1]!;
    const third = data[i + 2]!;
    const fourth = data[i + 3]!;
    if (index === EXIT_TAG) {
      const exitClass = exitClasses[third], stage = stages[fourth];
      if (!exitClass || !stage) return;
      spans.push({ name: 'cli', phase: 'process_exit', startMs, endMs: startMs, outcome: 'ok', exitClass, stage });
      continue;
    }
    if (index >= FAILURE_TAG) {
      const phase = daemonPhases[index - FAILURE_TAG];
      const codec = codecFor(phase);
      const reason = codec?.reasons[third];
      const method = codec?.methods[fourth - 1];
      if (!phase || !reason || (fourth && !method)) return;
      spans.push({ name: 'cli', phase, startMs, endMs: startMs, outcome: 'error', reason, ...(method && { method }) });
      continue;
    }
    const phase = daemonPhases[index];
    const outcome = outcomes[fourth];
    if (!phase || !outcome || third < startMs) return;
    spans.push({ name: phase === 'listening' || phase === 'ca_trust' ? 'boot' : 'cli', phase, startMs, endMs: third, outcome,
      ...(codecFor(phase) && outcome === 'error' ? { reason: 'other' as const } : {}) });
  }
  return spans;
}

export function emitDaemonTiming(refs: TimingRefs, data: number[]) {
  const spans = daemonSpans(data);
  // The process observation has its own event. Keep the trace schema stable.
  if (spans) emit('daemon', refs, data[0]!, spans.filter(span => !span.exitClass), data[1]!);
}

// Report a failed turn on the poll that observes it, even when the later
// container teardown trace is unavailable. No CLI text crosses the boundary.
export function emitDriverFailure({ turnRef, launchRef, flueSubmissionRef }: TimingRefs, data: number[], previous?: number[], expected?: Telemetry) {
  const failure = (snapshot: number[]) => daemonSpans(snapshot)?.findLast(
    span => codecFor(span.phase) && span.outcome === 'error');
  const latest = failure(data);
  if (!latest || expected && codecFor(latest.phase) !== expected) return;
  if (previous && previous[0] === data[0] && failure(previous)?.startMs === latest.startMs) return;
  try { codecFor(latest.phase)!.failure({ turnRef, launchRef, ...submissionRefFields(flueSubmissionRef) }, latest); }
  catch { /* Timing never gates a turn. */ }
  return latest.phase as Failure;
}

export function emitProcessExit({ turnRef, launchRef, flueSubmissionRef }: TimingRefs, data: number[], previous?: number[]) {
  const exit = (snapshot: number[]) => daemonSpans(snapshot)?.findLast(span => span.exitClass);
  const latest = exit(data);
  if (!latest || previous && previous[0] === data[0] && exit(previous)?.startMs === latest.startMs) return;
  engineLog('info', { event: 'chickpea.native_engine.cli_exit', turnRef, launchRef, ...submissionRefFields(flueSubmissionRef),
    exitClass: latest.exitClass, stage: latest.stage });
  return 'engine_cli_exit' as const;
}
