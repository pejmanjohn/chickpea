import type { FlueExecutionInterceptor } from '@flue/runtime';

import { standaloneEnginesConfigured } from '../config/installation-admission.ts';
import { currentHostedAttempt } from '../config/model-access.ts';
import { agentObjectEnv } from './turn-input.ts';

/**
 * A native engine's turn (native-engine-provider.ts). Without the lane
 * variable and the binding every operation passes through at once, with no
 * read, and that module never loads.
 */
export const nativeEngineInterceptor: FlueExecutionInterceptor = async (operation, context, next) => {
  if (!currentHostedAttempt() && !standaloneEnginesConfigured(agentObjectEnv())) return next();
  return (await import('./native-engine-provider.ts')).engineTurnInterceptor(operation, context, next);
};
