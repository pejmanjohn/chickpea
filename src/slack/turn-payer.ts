import { replyFunding, type AgentFunding } from '../config/agent-funding-read.ts';
import type { StateDb } from '../state/state-db.ts';
import type { ConfigStore } from '../config/store.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';
import { pins, nativeEnginesConfigured, parseEngineRoutes, type EngineRoute } from '../sandbox/native/engine-routes.ts';
import { resolveAgentModel } from '../config/model-policy.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { NormalizedSlackTurn } from './types.ts';

// Synchronous state transactions have no request env.
let bindings: (() => PlatformEnv | undefined) | undefined;
export function bindTurnPayerEnv(read: () => PlatformEnv | undefined) {
  const prior = bindings;
  bindings = read;
  return () => { bindings = prior; };
}

let cached: { raw: string; routes: ReturnType<typeof parseEngineRoutes> } | undefined;

export interface TurnPayer {
  agentId: string;
  ownerMembershipId: string;
  route?: EngineRoute;
  choice?: Extract<AgentFunding, { kind: 'engine' }>;
  reason?: 'funding' | 'deployment' | 'allow_list' | 'model';
}

export function deploymentRoute(env: PlatformEnv | undefined, agentId: string) {
  env ??= bindings?.();
  if (!nativeEnginesConfigured(env) || (!isCloudflareTarget() && !bindings?.())) return;
  try {
    if (deploymentServesManyInstallations(env)) return;
  } catch {
    return;
  }
  const raw = env.CHICKPEA_NATIVE_ENGINES;
  if (cached?.raw !== raw) cached = { raw, routes: parseEngineRoutes(raw) };
  return cached.routes.find(candidate => candidate.agentId === agentId);
}

export async function loadEngineCatalog(id: string, settings: import('../config/settings-store.ts').SettingsStore) {
  if (!deploymentRoute(undefined, id)) return;
  const { activateStoredModelCatalog, catalogSettings } = await import('../model-catalog/refresh.ts');
  activateStoredModelCatalog(await settings.getSettings(catalogSettings));
}

/** Even a blocked subscription reserves the failure reply for its creator. */
export function turnPayer(env: PlatformEnv | undefined, agentId: string, funding: AgentFunding): TurnPayer | undefined {
  if (funding.kind === 'ordinary') return;
  if (funding.kind === 'unavailable') return { agentId, ownerMembershipId: funding.creator ?? '', reason: 'funding' };
  const owner = { agentId, ownerMembershipId: funding.ownerMembershipId };
  const route = deploymentRoute(env, agentId);
  if (!route) return { ...owner, reason: 'deployment' };
  if (route.engine !== funding.engine || route.ownerMembershipId !== owner.ownerMembershipId) {
    return { ...owner, reason: 'allow_list' };
  }
  const { pattern, lane } = pins[route.engine];
  if (!pattern.test(funding.modelPin) || !resolveActiveCatalogRoute(funding.modelPin, lane, env)) return { ...owner, reason: 'model' };
  return { ...owner, route, choice: funding };
}

export function scheduleRoute(agentId: string, runsAs: string | undefined, funding: AgentFunding) {
  const payer = turnPayer(undefined, agentId, funding);
  if (!payer) return 'ordinary';
  return payer.route && payer.ownerMembershipId === runsAs ? 'engine' : 'unavailable';
}

export function storedPayer(db: StateDb, { agentId }: ResolvedAssignment) {
  const funding = queueFunding(db, agentId);
  return funding && turnPayer(undefined, agentId, funding);
}

export function queueFunding(db: StateDb, agentId: string) {
  try {
    return replyFunding({ db }, agentId);
  } catch (error) {
    // An isolated Node queue can precede installation of the config schema.
    if (!bindings?.() && error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR' &&
        error.message === 'no such table: config_agent_funding') return;
    throw error;
  }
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

export function permitsPlan(payer: TurnPayer | undefined, plan: RuntimePlanV2 | undefined, turn: NormalizedSlackTurn) {
  return plan?.runtimeModelRoute?.source !== 'native_engine' || Boolean(payer &&
    permitsContributor(payer, plan.agentId, { userId: turn.userId, actorMembershipId: plan.actorMembershipId }));
}

/** Recheck the current route even for a cached answer or an already dispatched job. */
export async function queuedTurnFunding(env: PlatformEnv | undefined, job: {
  assignment: ResolvedAssignment;
  turn: NormalizedSlackTurn;
  runtimePlan?: RuntimePlanV2 | undefined;
}, config?: ConfigStore): Promise<AgentFunding | false> {
  const funding = await (await import('./turn-funding.ts')).jobFunding(env, job.assignment, config);
  const payer = turnPayer(env, job.assignment.agentId, funding);
  if (!permitsContributor(payer, job.assignment.agentId, job.turn)) {
    return !job.runtimePlan && (await import('./turn-commands.ts')).isHostOnlySlackCommand(job.turn) && funding;
  }
  return permitsPlan(payer, job.runtimePlan, job.turn) && funding;
}
