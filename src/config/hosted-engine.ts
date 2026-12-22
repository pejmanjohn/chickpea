import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';
import { pins } from '../sandbox/native/engine-routes.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { engineBound, engineEnrolled, workspaceSubscriptionEnabled } from './installation-admission.ts';
import { requireInstallationScope } from './installation-scope.ts';
import { routeFor } from './model-routing.ts';
import { subscriptionFundingCurrent, subscriptionRunFunded } from './platform-funding.ts';
import type { PlatformEnv } from './state-backend.ts';

export function hostedSlackTurn(turn: NormalizedSlackTurn) {
  return !!turn.userId && !isWebConversationId(turn.channelId) && !turn.agentAsk && !turn.setupWake &&
    turn.frontDesk?.via !== 'handoff' && !turn.eventId.startsWith('oauthresume:');
}

/** Only after the selected provider is known. Each isolate owns both decisions. */
export async function warmHostedClaude(env: PlatformEnv) {
  return !await warmRefusal(env);
}

export async function warmRefusal(env: PlatformEnv) {
  if (!engineBound(env)) return 'unbound';
  if (!await workspaceSubscriptionEnabled(env, 'anthropic')) return 'unenrolled';
  if (!await subscriptionRunFunded(env)) return 'unfunded';
  if (!await workspaceSubscriptionEnabled(env, 'anthropic')) return 'unenrolled';
}

export function currentRefusal(env: PlatformEnv) {
  if (!engineBound(env)) return 'unbound';
  if (!engineEnrolled(env, { engine: 'claude-code' })) return 'unenrolled';
  if (!subscriptionFundingCurrent(env)) return 'unfunded';
}

export function hostedClaudeCurrent(env: PlatformEnv) {
  return !currentRefusal(env);
}

export function hostedClaudeRoute(env: PlatformEnv, plan: RuntimePlanV2) {
  return !routeRefusal(env, plan);
}

export function routeRefusal(env: PlatformEnv, plan: RuntimePlanV2) {
  const route = plan.modelRoute;
  const id = requireInstallationScope(env)?.installationId;
  if (!id) return 'scope';
  if (plan.installation?.installationId !== id) return 'installation';
  if (route?.connection?.installationId !== id) return 'connection_installation';
  if (route.connection.workspaceId !== plan.conversation.workspaceId) return 'workspace';
  if (isWebConversationId(plan.conversation.channelId)) return 'web';
  if (plan.conversation.surface !== 'channel_thread' && plan.conversation.surface !== 'direct_message') return 'surface';
  if (route.provider !== 'anthropic') return 'provider';
  if (route.payer !== 'workspace-subscription') return 'payer';
  if (route.harness !== 'claude-code') return 'harness';
  if (plan.modelCredential) return 'credential';
  if (plan.codingWorkspace) return 'coding';
  if (plan.imageCapability?.filled) return 'image';
  if (plan.runtimeModelRoute?.source !== 'native_engine') return 'runtime_source';
  if (plan.runtimeModelRoute.engine !== route.harness) return 'runtime_engine';
  if (plan.runtimeModel !== 'claude-code/' + plan.model.split('/')[1]) return 'runtime_model';
  if (!pins['claude-code'].pattern.test(plan.model)) return 'model_pattern';
  const refusal = currentRefusal(env);
  if (refusal) return refusal;
  if (routeFor('anthropic', route.payer, env)?.harness !== route.harness) return 'route';
  if (!resolveActiveCatalogRoute(plan.model, pins['claude-code'].lane, env)) return 'catalog';
}
