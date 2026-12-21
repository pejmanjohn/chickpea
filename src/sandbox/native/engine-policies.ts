import { messagesPolicy } from './claude-outbound.ts';
import { responsesPolicy } from './codex-policy.ts';
import { registerHarnesses, specs, type EngineId } from './engine-spec.ts';
import type { OutboundPolicy } from './engine-policy.ts';

// This projection belongs only to the companion. Never import it from the daemon.
export const companion = registerHarnesses<EngineId, Record<EngineId, { policy: OutboundPolicy }>>(specs, {
  'claude-code': { policy: messagesPolicy },
  codex: { policy: responsesPolicy },
});

// The RPC name selects the matching payment handshake, even if another
// harness later gains its own member credential.
export const memberReadiness = { codexMemberReady: companion.codex.policy.payer! };

export { decideEngineEgress, usageScanner, type EngineEgressDecision } from './claude-outbound.ts';
