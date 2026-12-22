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
  return engineBound(env) && await workspaceSubscriptionEnabled(env, 'anthropic') &&
    await subscriptionRunFunded(env) && await workspaceSubscriptionEnabled(env, 'anthropic');
}

export function hostedClaudeCurrent(env: PlatformEnv) {
  return engineBound(env) && engineEnrolled(env, { engine: 'claude-code' }) && subscriptionFundingCurrent(env);
}

export function hostedClaudeRoute(env: PlatformEnv, plan: RuntimePlanV2) {
  const route = plan.modelRoute;
  const id = requireInstallationScope(env)?.installationId;
  return !!id && plan.installation?.installationId === id && route?.connection?.installationId === id &&
    route.connection.workspaceId === plan.conversation.workspaceId && !isWebConversationId(plan.conversation.channelId) &&
    (plan.conversation.surface === 'channel_thread' || plan.conversation.surface === 'direct_message') &&
    route.provider === 'anthropic' && route.payer === 'workspace-subscription' && route.harness === 'claude-code' &&
    !plan.modelCredential && !plan.codingWorkspace && !plan.imageCapability?.filled &&
    plan.runtimeModelRoute?.source === 'native_engine' && plan.runtimeModelRoute.engine === route.harness &&
    plan.runtimeModel === 'claude-code/' + plan.model.split('/')[1] && pins['claude-code'].pattern.test(plan.model) &&
    hostedClaudeCurrent(env) && routeFor('anthropic', route.payer, env)?.harness === route.harness &&
    !!resolveActiveCatalogRoute(plan.model, pins['claude-code'].lane, env);
}
