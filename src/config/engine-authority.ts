import { resolveOccurrence } from '../routines/engine-execution.ts';
import { isOccurrenceRef, occurrenceRef } from '../sandbox/native/engine-config.ts';
import { engineBounds } from '../slack/turn-jobs.ts';
import { isDeepStrictEqual } from 'node:util';
import type { SlackSubmission } from '../agents/slack-harness.ts';
import { installationRefusesWork, InstallationNotAdmittedError } from './installation-admission.ts';
import { deploymentServesManyInstallations, requireInstallationScope } from './installation-scope.ts';
import { engineAccess, EngineReplyRefused } from '../agents/engine-route.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from '../agents/names.ts';
import { parseEarlyReference, type EarlyReference } from '../agents/turn-input.ts';
import { sha256HexNode } from '../security/digest.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { matchesConnection, routingEnv, workspaceVendor } from './model-routing.ts';
import { readConnectionInTransaction } from './workspace-connection-record.ts';
import type { PlatformEnv } from './state-backend.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { activeConnectionMembership, connectionActorMatches } from '../connections/runtime.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import type { CustomAgentConfig } from './types.ts';

export async function requireEngineAdmission(env: PlatformEnv | undefined): Promise<void> {
  if (await installationRefusesWork(env)) throw new InstallationNotAdmittedError();
}

type Authorize = (phase: Parameters<SlackSubmission['authorize']>[0], attaching?: boolean) => Promise<boolean>;

// An attaching Agent can win the race with dispatch. Its start then grants
// permit one without a separate permit command.
export function enginePermitAuthority(env: PlatformEnv | undefined, check: Authorize): Authorize {
  if (!deploymentServesManyInstallations(env)) return check;
  return async (phase, attaching) => {
    const allowed = await check(phase);
    if (allowed && (phase === 'permit' || (attaching && phase === 'start'))) await requireEngineAdmission(env);
    return allowed;
  };
}

export interface EngineAuthorityRequest {
  kind?: 'slack_turn';
  claimBy?: number;
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  agentId: string;
  workspaceId: string;
  actorMembershipId?: string;
  early?: EarlyReference;
}

export interface OccurrenceAuthority {
  kind: 'occurrence';
  claimBy?: number;
  v: 1;
  occurrenceId: string;
  attemptId: string;
  instanceId: string;
  submissionId: string;
}

type EngineAuthoritySubject = EngineAuthorityRequest | OccurrenceAuthority;
export type EngineDecision = EngineAuthorityDecision |
  { kind: 'workspace'; source: import('../sandbox/native/engine-source-contract.ts').ClaimSource };
export type ScopedEngineDecision = EngineDecision;
export type EngineAuthorityReply = ScopedEngineDecision | { kind: 'occurrence'; v: 1; decision: ScopedEngineDecision };

export type EngineAuthorityDecision =
  | 'allowed' | 'not_staged' | 'route_changed' | 'not_owner' | 'turn_ended' | 'stopped'
  | 'agent_changed' | 'member_inactive';

export function engineAuthorityRequest(
  turn: Pick<EngineAuthorityRequest, 'turnJobId' | 'instanceId' | 'submissionId'>,
  plan: RuntimePlanV2,
  actorMembershipId: string | undefined,
): EngineAuthorityRequest {
  return {
    turnJobId: turn.turnJobId, instanceId: turn.instanceId, submissionId: turn.submissionId,
    workspaceId: plan.conversation.workspaceId, ...(actorMembershipId ? { actorMembershipId } : {}), agentId: plan.agentId,
  };
}

interface EngineSnapshot {
  liveTurnJobId: string | undefined;
  agent: Pick<CustomAgentConfig, 'enabled' | 'lifecycle'>;
  activeMember: boolean;
}

export function decideEngineAuthority(request: EngineAuthorityRequest, snapshot: EngineSnapshot): EngineAuthorityDecision {
  if (snapshot.liveTurnJobId !== request.turnJobId) return 'turn_ended';
  if (!snapshot.agent.enabled || snapshot.agent.lifecycle !== 'active') return 'agent_changed';
  return snapshot.activeMember ? 'allowed' : 'member_inactive';
}

type ReadEngine = (actor: string | undefined, engine: 'claude-code' | 'codex') => boolean | void;

/** All reads run in one synchronous turn of the state owner, without a public port or self-RPC. */
export function checkEngineAuthority(stores: TagStateStores, request: EngineAuthoritySubject,
  env?: PlatformEnv, onEngine?: ReadEngine,
): EngineAuthorityDecision {
  const facts = resolveSubject(stores, request);
  if (typeof facts === 'string') return facts;
  return checkLiveEngineAuthority(stores, facts, env, onEngine);
}

interface AuthorityFacts {
  request: EngineAuthorityRequest;
  plan: RuntimePlanV2;
  incarnation?: string | undefined;
}
type Resolution = AuthorityFacts | Exclude<EngineAuthorityDecision, 'allowed'>;

function resolveSubject(stores: TagStateStores, subject: EngineAuthoritySubject): Resolution {
  switch (subject.kind) {
    case undefined:
    case 'slack_turn': return resolveSlack(stores, subject);
    case 'occurrence': {
      const current = resolveOccurrence(stores.routines, subject);
      if (!current || current === 'stopped') return current ?? 'turn_ended';
      const { target, plan } = current;
      const request = engineAuthorityRequest({ ...target, turnJobId: occurrenceRef(target.occurrenceId) },
        plan, target.runsAsMembershipId);
      return { request, plan };
    }
    default:
      subject satisfies never;
      return 'turn_ended';
  }
}

function resolveSlack(stores: TagStateStores, request: EngineAuthorityRequest): Resolution {
  const { turnJobs } = stores;
  const { instanceId, submissionId, turnJobId } = request;
  if (!turnJobId || isOccurrenceRef(turnJobId)) return 'turn_ended';
  const liveTurnJobId = turnJobs.matchFlueObservation(instanceId, submissionId)?.turnJobId;
  if (!liveTurnJobId || liveTurnJobId !== turnJobId) return 'turn_ended';
  // A recorded stop can precede delivery, while the observation still matches.
  const view = turnJobs.runnerView(turnJobId);
  const { job } = view;
  if (!job) return 'turn_ended';
  if (job.stop?.role === 'stopped') return 'stopped';

  const plan = job.runtimePlan;
  if (!plan || plan.agentId !== request.agentId || plan.conversation.workspaceId !== request.workspaceId ||
      job.assignment.agentId !== plan.agentId || job.turn.actorMembershipId !== request.actorMembershipId ||
      plan.actorMembershipId !== request.actorMembershipId) return 'not_staged';
  // Conversational Slack turns have no product principal. Only a stored
  // Slack message can authorize one, never a web, practice or scheduled job.
  if (!request.actorMembershipId && (!job.turn.userId || isWebConversationId(job.turn.channelId) ||
      plan.conversation.surface === 'test' || plan.conversation.channelId !== job.turn.channelId ||
      job.turn.workspaceId !== request.workspaceId || plan.connectionAccountIds?.length ||
      plan.managedConnections?.length || plan.connectionSelections?.length)) return 'not_staged';
  if (job.earlyEngine && !job.earlyEngine.ordinary || request.early) {
    const current = matchingEarlyStart(stores, request, view);
    if (!current) return 'route_changed';
  }
  return { request, plan, incarnation: job.assignment.agent.credentialIncarnation };
}

function checkLiveEngineAuthority(stores: TagStateStores, { request, plan, incarnation }: AuthorityFacts,
  env?: PlatformEnv, onEngine?: ReadEngine,
): EngineAuthorityDecision {
  const { config, identity } = stores;
  const { workspaceId, actorMembershipId, agentId, turnJobId: liveTurnJobId } = request;
  if (plan.installation?.installationId !== requireInstallationScope(env)?.installationId) return 'route_changed';
  const route = plan.modelRoute;
  if (!route || route.harness === 'standard' || !workspaceVendor(route.provider) ||
      route.connection?.workspaceId !== workspaceId) return 'route_changed';
  try {
    const current = readConnectionInTransaction({ db: config.db, identity, settings: stores.settings,
      env: routingEnv(env) ?? process.env }, route.provider);
    if (!matchesConnection(route, current)) return 'route_changed';
  } catch { return 'route_changed'; }
  if (deploymentServesManyInstallations(env)) return 'route_changed';
  let agent: CustomAgentConfig;
  try { agent = config.getAgent(agentId); }
  catch { return 'agent_changed'; }
  if ((isOccurrenceRef(request.turnJobId) ? route.incarnation : incarnation) !== agent.credentialIncarnation) return 'agent_changed';
  const membership = actorMembershipId && activeConnectionMembership(workspaceId, identity.getOrganization(),
    identity.getMembership(actorMembershipId), identity.getMembershipAccessOverlay(actorMembershipId));
  const user = membership && identity.getUser(membership.userId);
  const activeMember = actorMembershipId === undefined || Boolean(membership && user && user.slackTeamId === workspaceId &&
    connectionActorMatches(actorMembershipId, membership,
      identity.resolveSlackIdentity(workspaceId, user.slackUserId, membership.organizationId)));
  const decision = decideEngineAuthority(request, { liveTurnJobId, agent, activeMember });
  if (decision !== 'allowed') return decision;
  try { engineAccess(env, plan, request.submissionId); }
  catch (error) {
    if (error instanceof EngineReplyRefused) return 'route_changed';
    throw error;
  }
  return onEngine?.(actorMembershipId, route.harness) === false ? 'route_changed' : 'allowed';
}

export interface EngineStart {
  /** Retire an unspent candidate if staging could not prove bundle equality. */
  ordinary?: true;
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  early: EarlyReference;
}

export interface StoredStart extends EngineStart {
  version: 2;
  generation: string;
}

/** Exact dispatch only. The sole receiptless observation fallback is not authority for a start. */
function live(stores: TagStateStores, input: EngineStart,
  view = stores.turnJobs.runnerView(input.turnJobId)) {
  const { turnJobId, instanceId, submissionId } = input;
  const { job, executor, status } = view;
  const plan = job?.runtimePlan;
  if (status !== 'pending' || executor !== 'runner' || !job || job.stop?.role === 'stopped' ||
      job.stop?.role === 'held' || job.recoveryReason || job.flueSettlement || !job.dispatchStartedAt ||
      !plan?.actorMembershipId || plan.runtimeModelRoute?.source !== 'native_engine' ||
      plan.conversation.surface === 'test' || isWebConversationId(job.turn.channelId) ||
      job.turn.actorMembershipId !== plan.actorMembershipId || job.assignment.agentId !== plan.agentId ||
      job.agentInstanceId !== instanceId || job.dispatchEnvelope?.instanceId !== instanceId ||
      job.dispatchEnvelope.idempotencyKey !== turnJobId || !stores.turnJobs.isPersonTurn(turnJobId) ||
      job.turn.managementApprovalProposalId || job.turn.uiResponse || job.turn.interactionIntent?.disposition === 'react_only' ||
      job.dispatchReceipt && job.dispatchReceipt.submissionId !== submissionId) return;
  const digest = sha256HexNode(`flue-submission-key\n${CHICKPEA_SLACK_AGENT_NAME}\n${instanceId}\n${turnJobId}`);
  if (submissionId !== 'sub_ik_' + digest.slice(0, 32)) return;
  const generation = plan.modelRoute?.connection?.generation;
  if (generation) return { job, plan, generation, actor: plan.actorMembershipId };
}

// This record binds identity, not time. The engine fences late attaches.
// Later live gates must continue to work beyond the first attach deadline.
function matchingEarlyStart(stores: TagStateStores, request: EngineAuthorityRequest,
  view: import('../slack/turn-jobs.ts').RunnerTurnJobView) {
  const record = view.job?.earlyEngine;
  if (!record || record.ordinary || !isDeepStrictEqual(record.early, request.early) || request.instanceId !== record.instanceId ||
      request.submissionId !== record.submissionId) return;
  const current = live(stores, record, view);
  if (record.version === 2 && current?.generation === record.generation) return current;
}

export function authorizeEngineStart(stores: TagStateStores, env: PlatformEnv | undefined, input: EngineStart,
  onEngine?: (actor: string, engine: 'claude-code' | 'codex', staged: boolean) => boolean | void,
): EarlyReference | null {
  const { db } = stores.config;
  return db.transaction(() => {
    const early = parseEarlyReference(input.early);
    const now = Date.now();
    if (input.ordinary) {
      const { job, status, executor } = stores.turnJobs.runnerView(input.turnJobId);
      const prior = job?.earlyEngine;
      if (status !== 'pending' || executor !== 'runner' || !prior || job.attempts !== 1 || job.dispatchReceipt ||
          prior.instanceId !== input.instanceId || prior.submissionId !== input.submissionId ||
          !isDeepStrictEqual(prior.early, early)) return null;
      // Keep a tombstone. A delayed authority retry can never re-arm the permit.
      if (!prior.ordinary) db.run('UPDATE turn_jobs SET early_engine_json = ? WHERE id = ?',
        JSON.stringify({ ...prior, ordinary: true }), input.turnJobId);
      return early;
    }
    const current = live(stores, input);
    if (!current || current.job.attempts !== 1 || current.job.dispatchReceipt || current.plan.mcpConnections.length) return null;
    const bounds = engineBounds(current.job.dispatchStartedAt!);
    if (bounds.attachBy <= now || early.attachBy !== bounds.attachBy || early.expiresAt !== bounds.expiresAt) return null;
    const request = engineAuthorityRequest(input, current.plan, current.actor);
    if (checkLiveEngineAuthority(stores, {
      request, plan: current.plan, incarnation: current.job.assignment.agent.credentialIncarnation,
    }, env, onEngine && ((_actor, engine) => onEngine(current.actor, engine, !!current.job.earlyEngine))) !== 'allowed') return null;
    const { turnJobId, instanceId, submissionId } = input;
    const record: StoredStart = { turnJobId, instanceId, submissionId, early: { ...early, ...bounds }, version: 2, generation: current.generation };
    const prior = current.job.earlyEngine;
    if (prior) return isDeepStrictEqual(prior, record) ? prior.early : null;
    const update = db.run('UPDATE turn_jobs SET early_engine_json = ? WHERE id = ? AND early_engine_json IS NULL',
      JSON.stringify(record), turnJobId);
    return update.changes === 1 ? record.early : null;
  });
}
