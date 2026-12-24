import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';
import { pins } from '../sandbox/native/engine-routes.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { engineBound, engineEnrolled, subscriptionEngines, workspaceSubscriptionEnabled } from './installation-admission.ts';
import { requireInstallationScope } from './installation-scope.ts';
import { routeFor, workspaceVendor, type Vendor } from './model-routing.ts';
import { subscriptionFundingCurrent, subscriptionRunFunded } from './platform-funding.ts';
import type { PlatformEnv } from './state-backend.ts';

export function hostedSlackTurn(turn: NormalizedSlackTurn) {
  if (!turn.userId) return false;
  if (!isWebConversationId(turn.channelId)) return true;
  // A web conversation belongs to one Agent, even when a setup or sign-in resumes it.
  return turn.channelType === 'im' && !turn.agentAsk && turn.frontDesk?.via !== 'handoff';
}

/** Only after the selected provider is known. Each isolate owns both decisions. */
export async function warmHostedClaude(env: PlatformEnv) {
  return !await warmRefusal(env, 'anthropic');
}

export async function warmRefusal(env: PlatformEnv, provider: Vendor) {
  if (!engineBound(env)) return 'unbound';
  if (!await workspaceSubscriptionEnabled(env, provider)) return 'unenrolled';
  if (!await subscriptionRunFunded(env)) return 'unfunded';
  if (!await workspaceSubscriptionEnabled(env, provider)) return 'unenrolled';
}

export function currentRefusal(env: PlatformEnv, provider: Vendor) {
  if (!engineBound(env)) return 'unbound';
  if (!engineEnrolled(env, { engine: subscriptionEngines[provider] })) return 'unenrolled';
  if (!subscriptionFundingCurrent(env)) return 'unfunded';
}

export function routeRefusal(env: PlatformEnv, plan: RuntimePlanV2) {
  const route = plan.modelRoute;
  const id = requireInstallationScope(env)?.installationId;
  if (!id) return 'scope';
  if (plan.installation?.installationId !== id) return 'installation';
  if (route?.connection?.installationId !== id) return 'connection_installation';
  if (route.connection.workspaceId !== plan.conversation.workspaceId) return 'workspace';
  if (isWebConversationId(plan.conversation.channelId) &&
      (!plan.actorMembershipId || plan.conversation.surface !== 'direct_message')) return 'web';
  if (plan.conversation.surface !== 'channel_thread' && plan.conversation.surface !== 'direct_message') return 'surface';
  if (!workspaceVendor(route.provider)) return 'provider';
  if (route.payer !== 'workspace-subscription') return 'payer';
  if (route.harness !== subscriptionEngines[route.provider]) return 'harness';
  if (plan.modelCredential) return 'credential';
  if (plan.codingWorkspace) return 'coding';
  if (plan.imageCapability?.filled) return 'image';
  if (plan.runtimeModelRoute?.source !== 'native_engine') return 'runtime_source';
  if (plan.runtimeModelRoute.engine !== route.harness) return 'runtime_engine';
  if (plan.runtimeModel !== route.harness + '/' + plan.model.split('/')[1]) return 'runtime_model';
  if (!pins[route.harness].pattern.test(plan.model)) return 'model_pattern';
  const refusal = currentRefusal(env, route.provider);
  if (refusal) return refusal;
  if (routeFor(route.provider, route.payer, env)?.harness !== route.harness) return 'route';
  if (!resolveActiveCatalogRoute(plan.model, pins[route.harness].lane, env)) return 'catalog';
}
