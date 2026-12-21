import { messagesPolicy } from './claude-outbound.ts';
import { responsesPolicy } from './codex-policy.ts';
import type { EngineId } from './engine-driver.ts';
import type { OutboundPolicy } from './engine-policy.ts';

// This projection belongs only to the companion. Never import it from the daemon.
export const policies: Record<EngineId, OutboundPolicy> = {
  'claude-code': messagesPolicy,
  codex: responsesPolicy,
};

export { decideEngineEgress, usageScanner, type EngineEgressDecision } from './claude-outbound.ts';
