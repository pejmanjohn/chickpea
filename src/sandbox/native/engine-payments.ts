import { codexMemberSelector, codexOperatorEnabled } from '../../config/agent-funding-read.ts';

// The explicit-payer handshake has one wire format across deployed peers.
export const payer = { memberSelector: codexMemberSelector, operatorEnabled: codexOperatorEnabled };
