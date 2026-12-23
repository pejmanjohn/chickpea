import type { SlackTurnInput } from '../../src/agents/turn-input.ts';

// The SQL round trip is exercised in hosted-engine-owner. Inject the parsed
// value here to cover individual predicates even for inconsistent records.
export const stage: { read(): SlackTurnInput | undefined } = { read: () => undefined };
export const readStagedSlackTurnInput = () => stage.read();
export { agentObjectEnv } from '../../src/agents/turn-input.ts';
