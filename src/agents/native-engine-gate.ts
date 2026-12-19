import type { FlueExecutionInterceptor } from '@flue/runtime';

import { nativeEnginesConfigured } from '../sandbox/native/engine-routes.ts';
import { agentObjectEnv } from './turn-input.ts';

/**
 * A native engine's turn (native-engine-provider.ts). Without the lane
 * variable and the binding every operation passes through at once, with no
 * read, and that module never loads.
 */
export const nativeEngineInterceptor: FlueExecutionInterceptor = async (operation, context, next) => {
  if (!nativeEnginesConfigured(agentObjectEnv())) return next();
  return (await import('./native-engine-provider.ts')).engineTurnInterceptor(operation, context, next);
};
