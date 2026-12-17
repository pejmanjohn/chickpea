import type { FlueExecutionInterceptor } from '@flue/runtime';

import { nativeEnginesConfigured } from '../sandbox/egress-outbound.ts';
import { agentObjectEnv } from './turn-input.ts';

/**
 * A native engine's turn (native-engine-provider.ts). Without the lane
 * variable and the token every operation passes through at once, with no
 * read, and that module never loads.
 */
export const nativeEngineInterceptor: FlueExecutionInterceptor = async (operation, context, next) => {
  if (!nativeEnginesConfigured(agentObjectEnv())) return next();
  return (await import('./native-engine-provider.ts')).engineTurnInterceptor(operation, context, next);
};
