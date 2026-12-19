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
const phases = [
  ...daemonPhases,
  'step_to_link', 'answer_to_flue', 'authorize_start', 'authorize_permit', 'authorize_result',
  'authorize_answer', 'authorize_read', 'authorize_prefix', 'authorize_interruption', 'authorize_refresh',
  'start', 'attach', 'poll', 'permit', 'result', 'stop', 'erase', 'release',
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
  reason?: 'fill_failed' | 'evicted' | 'proof_lost' | 'expired' | 'owner_drop' | 'prediction_lost' | 'gone';
  instance?: 'standard-1' | 'standard-2' | 'standard-4' | 'custom-4-2';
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
    return [this.anchorMs ?? Date.now(), this.dropped, ...this.spans.flatMap(span => [
      daemonPhases.findIndex(phase => phase === span.phase), span.startMs, span.endMs, outcomes.indexOf(span.outcome),
    ])];
  }
}

function emit(process: EngineTrace['process'], { turnRef, launchRef }: TimingRefs, anchorMs: number, spans: EngineSpan[], dropped: number) {
  if (!/^turn_[a-f0-9]{24}$/.test(turnRef) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(launchRef)) return;
  try {
    console.info({ event: 'chickpea.native_engine.trace', process, turnRef, launchRef, anchorMs, spans, dropped } satisfies EngineTrace);
  } catch { /* Timing never gates a turn. */ }
}

export function emitDaemonTiming(refs: TimingRefs, data: number[]) {
  const [anchor, dropped] = data;
  if (anchor === undefined || dropped === undefined || !Number.isSafeInteger(dropped) || data.length > 2 + LIMIT * 4 ||
      data.some(n => !Number.isFinite(n) || n < 0)) return;
  const spans: EngineSpan[] = [];
  for (let i = 2; i < data.length; i += 4) {
    const phase = daemonPhases[data[i]!];
    const outcome = outcomes[data[i + 3]!];
    const startMs = data[i + 1]!;
    const endMs = data[i + 2]!;
    if (!phase || !outcome || endMs < startMs) return;
    spans.push({ name: phase === 'listening' || phase === 'ca_trust' ? 'boot' : 'cli', phase, startMs, endMs, outcome });
  }
  emit('daemon', refs, anchor, spans, dropped);
}

// Report a failed turn on the poll that observes it, even when the later
// container teardown trace is unavailable. No CLI text crosses the boundary.
export function emitCodexFailure({ turnRef, launchRef }: TimingRefs, data: number[]) {
  for (let i = data.length - 4; i >= 2; i -= 4) {
    const errorCode = daemonPhases[data[i]!];
    if (errorCode?.startsWith('codex_') && outcomes[data[i + 3]!] === 'error') {
      try { console.warn({ event: 'chickpea.codex.failure', turnRef, launchRef, errorCode }); }
      catch { /* Timing never gates a turn. */ }
      return;
    }
  }
}
