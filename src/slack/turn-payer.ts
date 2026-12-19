import { nativeEnginesConfigured } from '../sandbox/native/engine-config.ts';
import { resolveAgentModel } from '../config/model-policy.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { NormalizedSlackTurn } from './types.ts';

// State-store transactions are synchronous. Use the Worker's ambient bindings
// there, so the payer never comes from an RPC caller or a stored job.
async function loadPayerLookup() {
  const worker = isCloudflareTarget() ? await import('cloudflare:workers') : undefined;
  // Only an engine deployment needs this module. Node hosts the offline lane.
  if (worker && !nativeEnginesConfigured(worker.env)) return undefined;
  const { engineRouteFor } = await import('../agents/engine-route.ts');
  return (env: PlatformEnv | undefined, agentId: string, model: string) =>
    engineRouteFor(env ?? (worker?.env as PlatformEnv | undefined), agentId, model)?.ownerMembershipId;
}

const lookup = await loadPayerLookup();

export interface TurnPayer {
  agentId: string;
  ownerMembershipId: string;
}

/** Only this lookup knows how an Agent is funded. Never persist its result on a job. */
export function turnPayer(
  env: PlatformEnv | undefined,
  assignment: ResolvedAssignment | Pick<RuntimePlanV2, 'agentId' | 'model'>,
): TurnPayer | undefined {
  if (!lookup) return undefined;
  const { agentId } = assignment;
  const model = 'agent' in assignment ? resolvedAssignmentModel(assignment) : assignment.model;
  const ownerMembershipId = lookup(env, agentId, model ?? '');
  return ownerMembershipId === undefined ? undefined : { agentId, ownerMembershipId };
}

// Use exactly the same canonical model for queue checks and plan freeze.
export function resolvedAssignmentModel(assignment: ResolvedAssignment): string | undefined {
  if (assignment.model) return assignment.model;
  if (assignment.runtimeContract === 'chickpea-v1') return undefined;
  try {
    return resolveAgentModel(assignment.agent);
  } catch {
    return undefined;
  }
}

/** A paid request has one verified human. Visible history is never a contributor. */
export function permitsContributor(
  payer: TurnPayer | undefined,
  agentId: string,
  author: { userId: string; actorMembershipId?: string | undefined },
  requester = author.userId,
): boolean {
  return !payer || (agentId === payer.agentId && Boolean(requester) && author.userId === requester &&
    Boolean(payer.ownerMembershipId) && author.actorMembershipId === payer.ownerMembershipId);
}

/** Recheck the current route even for a cached answer or an already dispatched job. */
export function permitsQueuedTurn(env: PlatformEnv | undefined, job: {
  assignment: ResolvedAssignment;
  turn: NormalizedSlackTurn;
  runtimePlan?: RuntimePlanV2 | undefined;
}): boolean {
  const plan = job.runtimePlan;
  const native = plan?.runtimeModelRoute?.source === 'native_engine';
  const payer = turnPayer(env, native ? plan : job.assignment);
  if (!payer) return !native;
  return permitsContributor(payer, job.assignment.agentId, job.turn) &&
    (!native || permitsContributor(payer, plan.agentId, { userId: job.turn.userId, actorMembershipId: plan.actorMembershipId }));
}
