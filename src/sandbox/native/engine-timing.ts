import { createHash } from 'node:crypto';
import { codexMethods, type CodexMethod } from './codex-methods.ts';
import { clock, type engineTimingOrigin } from './engine-clock.ts';

/** Private timing only. No free-form labels or attributes. */
const daemonPhases = [
  'listening', 'ca_trust', 'home_ready', 'bridge_listening', 'permit_wait', 'prompt_written',
  'spawn', 'privilege_check', 'stdin_sent', 'mcp_initialize', 'mcp_tools_list',
  'first_stdout', 'first_answer', 'exit', 'close', 'prepared', 'claimed', 'bridge_attached', 'input_released',
  'boot_prepare', 'empty_bridge', 'catalog_refresh', 'catalog_status', 'catalog_fallback', 'app_initialize', 'thread_start', 'first_answer_delta',
  // Append only. The daemon sends phase indices and old readers ignore an unknown snapshot.
  'codex_invalid_request', 'codex_params', 'codex_internal', 'codex_model', 'codex_auth', 'codex_limit',
  'codex_connection', 'codex_context', 'codex_sandbox', 'codex_warning', 'codex_turn', 'codex_protocol',
] as const;
export type CodexFailure = Extract<typeof daemonPhases[number], `codex_${string}`>;
// Append only, like daemonPhases. The method indices follow the pinned fixture.
const codexReasons = [
  'tool_output', 'usage', 'breakdown', 'count', 'cache_count', 'window', 'decision', 'moderation',
  'presentation', 'display', 'catalog', 'sweep', 'running', 'erase', 'binary', 'spawn',
  'process', 'write', 'shutdown', 'tool_call', 'proof', 'pending', 'timeout', 'rpc_id',
  'rpc_error', 'result', 'version', 'thread_reply', 'sandbox', 'thread_id', 'started', 'start_reply',
  'turn_id', 'permit_limit', 'permit', 'call_id', 'arguments', 'tool_lost', 'mixed', 'method',
  'unknown', 'refused', 'envelope', 'params', 'info_thread', 'info_turn', 'error_event', 'warning',
  'config', 'remote', 'announcement', 'thread', 'thread_turn', 'start_event', 'turn_start', 'done',
  'completion', 'turn_error', 'answer', 'turn', 'metadata', 'batch', 'delta', 'delta_id',
  'item', 'dynamic', 'answer_start', 'item_id', 'answer_done', 'item_type', 'unhandled', 'closed',
  'child', 'stdin', 'stdout', 'eof', 'buffer', 'frame', 'model', 'restore_id',
  'restore_duplicate', 'restore_file', 'run', 'catalog_update', 'retool', 'prepare', 'consumed', 'lost',
  'claim', 'dispose', 'isolation', 'tool', 'thread_start', 'announced_id', 'json', 'receive',
  'other',
] as const;
export type CodexReason = typeof codexReasons[number];
const methods: (CodexMethod | 'other')[] = ['other', ...Object.keys(codexMethods) as CodexMethod[]];
const FAILURE_TAG = 1000;
const phases = [
  ...daemonPhases,
  'step_to_link', 'answer_to_flue', 'authorize_start', 'authorize_permit', 'authorize_result',
  'authorize_answer', 'authorize_read', 'authorize_prefix', 'authorize_interruption', 'authorize_refresh',
  'start', 'attach', 'poll', 'permit', 'result', 'stop', 'erase', 'release', 'render',
  'admission', 'reserve', 'container_start', 'inactivity_timeout', 'intercept_http', 'intercept_https',
  'readiness', 'active_commit', 'daemon_start', 'daemon_attach', 'daemon_poll', 'daemon_permit',
  'daemon_result', 'daemon_stop', 'daemon_erase', 'spend_commit', 'revoke', 'destroy',
  'body_read', 'grant_check', 'grant_spend', 'upstream_headers', 'first_sse', 'last_byte', 'usage_report',
  'prepare', 'claim', 'prepare_dispatch', 'prepare_ingress', 'claim_encode', 'prepare_requested', 'parked_verified', 'claim_received', 'claim_to_first_request',
  'spare_age', 'spare_drop', 'claim_fallback', 'spare_hit', 'spare_miss', 'spare_bind', 'spare_refill',
  'claim_parked', 'claim_booting', 'claim_none',
  'prepare_to_parked', 'owner_promotion', 'idle_promotion', 'readiness_retry', 'daemon_prepare', 'daemon_claim', 'daemon_restore',
] as const;
const outcomes = ['ok', 'refused', 'error'] as const;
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
  reason?: 'fill_failed' | 'evicted' | 'proof_lost' | 'expired' | 'owner_drop' | 'prediction_lost' | 'gone' | CodexReason;
  method?: CodexMethod | 'other';
  instance?: 'standard-1' | 'standard-2' | 'standard-4' | 'custom-4-2';
}
// An off-route request must not touch the grant. Join its refusal to the
// owning launch without logging the object ID or trusting request fields.
export function containerRef(id: string) {
  return 'container_' + createHash('sha256').update(id).digest('hex').slice(0, 24);
}

export interface TimingRefs { turnRef: string; launchRef: string }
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

  codexFailure(phase: CodexFailure, reason: CodexReason, method?: CodexMethod | 'other') {
    const at = this.now();
    // Retain the failure even if a long sequence of tool calls filled the trace.
    if (this.spans.length === LIMIT) { this.spans.pop(); this.dropped++; }
    this.spans.push({ name: 'cli', phase, startMs: at, endMs: at, outcome: 'error', reason, ...(method && { method }) });
  }

  get hasCodexFailure() {
    return this.spans.some(span => span.phase.startsWith('codex_') && span.outcome === 'error');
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

  flush(process: EngineTrace['process'], refs: TimingRefs) {
    if (this.flushed) return;
    this.flushed = true;
    emit(process, refs, this.anchorMs ?? Date.now(), this.spans, this.dropped);
  }

  // A cumulative snapshot allows an erased launch to be replaced in the same daemon.
  // Only numbers cross the container boundary. The companion keeps the latest snapshot.
  snapshot(): number[] {
    return [this.anchorMs ?? Date.now(), this.dropped, ...this.spans.flatMap(span => {
      const index = daemonPhases.findIndex(phase => phase === span.phase);
      // A tagged failure is always instantaneous and always an error. Use
      // its two redundant slots for the site and optional method indices.
      if (span.phase.startsWith('codex_') && span.reason) {
        return [FAILURE_TAG + index, span.startMs, codexReasons.indexOf(span.reason as CodexReason),
          span.method ? methods.indexOf(span.method) + 1 : 0];
      }
      return [index, span.startMs, span.endMs, outcomes.indexOf(span.outcome)];
    })];
  }
}

export function validRefs({ turnRef, launchRef }: TimingRefs) {
  return typeof turnRef === 'string' && typeof launchRef === 'string' &&
    /^turn_[a-f0-9]{24}$/.test(turnRef) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(launchRef);
}

function emit(process: EngineTrace['process'], { turnRef, launchRef }: TimingRefs, anchorMs: number, spans: EngineSpan[], dropped: number) {
  if (!validRefs({ turnRef, launchRef })) return;
  try {
    console.info({ event: 'chickpea.native_engine.trace', process, turnRef, launchRef, anchorMs, spans, dropped } satisfies EngineTrace);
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
    if (index >= FAILURE_TAG) {
      const phase = daemonPhases[index - FAILURE_TAG];
      const reason = codexReasons[third];
      const method = methods[fourth - 1];
      if (!phase?.startsWith('codex_') || !reason || (fourth && !method)) return;
      spans.push({ name: 'cli', phase, startMs, endMs: startMs, outcome: 'error', reason, ...(method && { method }) });
      continue;
    }
    const phase = daemonPhases[index];
    const outcome = outcomes[fourth];
    if (!phase || !outcome || third < startMs) return;
    spans.push({ name: phase === 'listening' || phase === 'ca_trust' ? 'boot' : 'cli', phase, startMs, endMs: third, outcome,
      ...(phase.startsWith('codex_') && outcome === 'error' ? { reason: 'other' as const } : {}) });
  }
  return spans;
}

export function emitDaemonTiming(refs: TimingRefs, data: number[]) {
  const spans = daemonSpans(data);
  if (spans) emit('daemon', refs, data[0]!, spans, data[1]!);
}

// Report a failed turn on the poll that observes it, even when the later
// container teardown trace is unavailable. No CLI text crosses the boundary.
export function emitCodexFailure({ turnRef, launchRef }: TimingRefs, data: number[], previous?: number[]) {
  const failure = (snapshot: number[]) => daemonSpans(snapshot)?.findLast(
    span => span.phase.startsWith('codex_') && span.outcome === 'error');
  const latest = failure(data);
  if (!latest || previous && previous[0] === data[0] && failure(previous)?.startMs === latest.startMs) return;
  const { phase: errorCode, reason, method } = latest;
  try { console.warn({ event: 'chickpea.codex.failure', turnRef, launchRef, errorCode, reason, ...(method && { method }) }); }
  catch { /* Timing never gates a turn. */ }
  return true;
}
