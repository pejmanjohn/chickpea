import { claudePhases } from '../../observability/engine-exit.ts';
import type { EngineSpan, TimingRefs } from './engine-timing.ts';

const reasons = [
  'failed', 'timeout', 'exited', 'refused', 'option_not_applied', 'settings_not_applied',
  'binary', 'spawn', 'model', 'server', 'catalog', 'catalog_changed', 'not_applied',
  'error_result', 'incomplete', 'duplicate_result', 'other',
] as const;
export type ClaudeReason = typeof reasons[number];
export type ClaudeFailure = typeof claudePhases[number];

export const claudeTelemetry = {
  phases: claudePhases, reasons, methods: [] as const,
  launch(refs: TimingRefs, containerRef: string) {
    console.info({ event: 'chickpea.claude.launch', ...refs, containerRef });
  },
  unavailable(refs: TimingRefs) {
    console.warn({ event: 'chickpea.claude.failure', ...refs, errorCode: 'claude_connection', reason: 'daemon_unavailable' });
  },
  failure(refs: TimingRefs, span: EngineSpan) {
    console.warn({ event: 'chickpea.claude.failure', ...refs, errorCode: span.phase, reason: span.reason });
  },
};
