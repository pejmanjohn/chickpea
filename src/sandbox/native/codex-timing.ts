import { codexMethods, type CodexMethod } from './codex-methods.ts';
import type { EngineSpan, TimingRefs } from './engine-timing.ts';

const failurePhases = [
  'codex_invalid_request', 'codex_params', 'codex_internal', 'codex_model', 'codex_auth', 'codex_limit',
  'codex_connection', 'codex_context', 'codex_sandbox', 'codex_warning', 'codex_turn', 'codex_protocol',
] as const;
export type CodexFailure = typeof failurePhases[number];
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

export const appServerTelemetry = {
  phases: failurePhases, reasons: codexReasons, methods,
  launch(refs: TimingRefs, containerRef: string) {
    console.info({ event: 'chickpea.codex.launch', ...refs, containerRef });
  },
  unavailable(refs: TimingRefs) {
    console.warn({ event: 'chickpea.codex.failure', ...refs, errorCode: 'codex_connection', reason: 'daemon_unavailable' });
  },
  failure({ turnRef, launchRef }: TimingRefs, span: EngineSpan) {
    const { phase: errorCode, reason, method } = span;
    console.warn({ event: 'chickpea.codex.failure', turnRef, launchRef, errorCode, reason, ...(method && { method }) });
  },
};
