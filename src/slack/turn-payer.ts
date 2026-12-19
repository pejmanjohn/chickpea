import { nativeEnginesConfigured, parseEngineRoutes } from '../sandbox/native/engine-config.ts';
import { resolveAgentModel } from '../config/model-policy.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { NormalizedSlackTurn } from './types.ts';

// Synchronous state transactions have no request env.
let bindings: (() => PlatformEnv | undefined) | undefined;
export function bindTurnPayerEnv(read: () => PlatformEnv | undefined): void {
  bindings = read;
}

let cached: { raw: string; routes: ReturnType<typeof parseEngineRoutes> } | undefined;

export interface TurnPayer {
  agentId: string;
  ownerMembershipId: string;
}

/** Resolve the live payer. Never store it on a job. */
export function turnPayer(
  env: PlatformEnv | undefined,
  assignment: string | ResolvedAssignment | Pick<RuntimePlanV2, 'agentId' | 'model'>,
): TurnPayer | undefined {
  const ambient = bindings?.();
  env ??= ambient;
  if (!nativeEnginesConfigured(env) || (!ambient && !isCloudflareTarget())) return undefined;
  const agentId = typeof assignment === 'string' ? assignment : assignment.agentId;
  const raw = env.CHICKPEA_NATIVE_ENGINES;
  if (cached?.raw !== raw) cached = { raw, routes: parseEngineRoutes(raw) };
  const route = cached.routes.find(candidate => candidate.agentId === agentId);
  if (!route) return undefined;
  try {
    if (deploymentServesManyInstallations(env)) return undefined;
  } catch {
    return undefined;
  }
  // Before a handoff the Agent id alone rules out an ordinary route.
  if (typeof assignment === 'string') return route;
  const model = 'agent' in assignment ? resolvedAssignmentModel(assignment) : assignment.model;
  return /^anthropic\/./.test(model ?? '') ? route : undefined;
}

export function hasTurnPayers(): boolean {
  return nativeEnginesConfigured(bindings?.());
}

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

export function jobPayer(env: PlatformEnv | undefined, assignment: ResolvedAssignment, plan?: RuntimePlanV2) {
  return turnPayer(env, plan?.runtimeModelRoute?.source === 'native_engine' ? plan : assignment);
}

export function permitsPlan(payer: TurnPayer | undefined, plan: RuntimePlanV2 | undefined, turn: NormalizedSlackTurn) {
  return plan?.runtimeModelRoute?.source !== 'native_engine' || Boolean(payer &&
    permitsContributor(payer, plan.agentId, { userId: turn.userId, actorMembershipId: plan.actorMembershipId }));
}

/** Recheck the current route even for a cached answer or an already dispatched job. */
export function permitsQueuedTurn(env: PlatformEnv | undefined, job: {
  assignment: ResolvedAssignment;
  turn: NormalizedSlackTurn;
  runtimePlan?: RuntimePlanV2 | undefined;
}): boolean {
  const payer = jobPayer(env, job.assignment, job.runtimePlan);
  return permitsPlan(payer, job.runtimePlan, job.turn) && permitsContributor(payer, job.assignment.agentId, job.turn);
}
