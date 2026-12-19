import { resolveOccurrence } from '../routines/engine-execution.ts';
import { isOccurrenceRef, occurrenceRef } from '../sandbox/native/engine-config.ts';
import { engineBounds } from '../slack/turn-jobs.ts';
import { isDeepStrictEqual } from 'node:util';
import { engineAccess, EngineReplyRefused } from '../agents/engine-route.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from '../agents/names.ts';
import { parseEarlyReference, type EarlyReference } from '../agents/turn-input.ts';
import { sha256HexNode } from '../security/digest.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { readAgentFunding } from './agent-funding.ts';
import type { PlatformEnv } from './state-backend.ts';
import { replyFunding } from './agent-funding-read.ts';
import { createHash, createHmac, randomUUID } from 'node:crypto';

import { compileApiConnections, compileManagedConnections, compileMcpConnections, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import {
  activeConnectionMembership, connectionActorMatches, projectEffectiveConnectionAccounts,
  projectEffectiveApiConnections, projectEffectiveManagedConnections, projectEffectiveMcpConnections,
} from '../connections/runtime.ts';
import type { AgentMemory } from '../memory/types.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import type { CustomAgentConfig, McpConnectionConfig } from './types.ts';

export interface EngineAuthorityRequest {
  kind?: 'slack_turn';
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  agentId: string;
  agentRevision: number | undefined;
  workspaceId: string;
  actorMembershipId: string;
  selected: { id: string; digest: string }[];
  memoryEpoch: number;
  editOperationIds?: string[];
  early?: import('../agents/turn-input.ts').EarlyReference;
  saved?: { nonce: string; digest: string };
}

export interface OccurrenceAuthority {
  kind: 'occurrence';
  v: 1;
  occurrenceId: string;
  attemptId: string;
  instanceId: string;
  submissionId: string;
  editOperationIds?: string[];
  saved?: { nonce: string; digest: string };
}

type EngineAuthoritySubject = EngineAuthorityRequest | OccurrenceAuthority;
export type EngineAuthorityReply = EngineAuthorityDecision | { kind: 'occurrence'; v: 1; decision: EngineAuthorityDecision };

export type EngineAuthorityDecision =
  | 'allowed' | 'not_staged' | 'route_changed' | 'not_owner' | 'turn_ended' | 'stopped'
  | 'agent_changed' | 'memory_changed' | 'member_inactive' | 'connection_changed';

// Plan records contain JSON values. Object insertion order is immaterial, array order is not.
function connectionDigest(connection: RuntimePlanV2['mcpConnections'][number]) {
  const canonical = JSON.stringify(connection, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  return createHash('sha256').update(canonical).digest('hex');
}

function memoryDigest(memory: AgentMemory, nonce: string) {
  return createHmac('sha256', nonce).update(JSON.stringify([memory.agentId, memory.revision, memory.body])).digest('hex');
}

export function engineAuthorityRequest(
  turn: Pick<EngineAuthorityRequest, 'turnJobId' | 'instanceId' | 'submissionId'>,
  plan: RuntimePlanV2,
  actorMembershipId: string,
  saved?: AgentMemory,
): EngineAuthorityRequest {
  // Only the harness can supply a confirmed save. Never send its text or a stable fingerprint.
  const nonce = saved && randomUUID();
  return {
    turnJobId: turn.turnJobId, instanceId: turn.instanceId, submissionId: turn.submissionId,
    workspaceId: plan.conversation.workspaceId, actorMembershipId,
    agentId: plan.agentId, agentRevision: plan.configurationRevision?.agent,
    selected: plan.mcpConnections.map(connection => ({ id: connection.id, digest: connectionDigest(connection) })),
    memoryEpoch: plan.memoryEpoch,
    ...(saved && nonce ? { saved: { nonce, digest: memoryDigest(saved, nonce) } } : {}),
  };
}

interface EngineSnapshot {
  liveTurnJobId: string | undefined;
  agent: Pick<CustomAgentConfig, 'enabled' | 'lifecycle' | 'revision'>;
  memory: AgentMemory;
  activeMember: boolean;
  connections: McpConnectionConfig[];
}

export function decideEngineAuthority(request: EngineAuthorityRequest, snapshot: EngineSnapshot): EngineAuthorityDecision {
  if (snapshot.liveTurnJobId !== request.turnJobId) return 'turn_ended';
  const { agent, memory } = snapshot;
  if (!agent.enabled || agent.lifecycle !== 'active' || agent.revision !== request.agentRevision) return 'agent_changed';
  // Same rule as slackMemoryCurrent, with the entire confirmed save represented by its witness.
  const { saved, memoryEpoch } = request;
  if (saved
    ? memory.revision !== memoryEpoch || memoryDigest(memory, saved.nonce) !== saved.digest
    : memory.revision + 1 !== memoryEpoch) return 'memory_changed';
  if (!snapshot.activeMember) return 'member_inactive';
  const current = compileMcpConnections(snapshot.connections);
  for (const held of request.selected) {
    const live = current.find(connection => connection.id === held.id);
    if (!live || connectionDigest(live) !== held.digest) return 'connection_changed';
  }
  return 'allowed';
}

// Advance only across this turn's successful, contiguous Agent writes. A
// concurrent edit, a replay or a proposal cannot fill a gap in the chain.
function revisionAfterEdits(stores: TagStateStores, request: EngineAuthorityRequest, staged: RuntimePlanV2 | undefined) {
  let revision = request.agentRevision;
  if (!request.editOperationIds?.length || revision === undefined || revision !== staged?.configurationRevision?.agent) return;
  for (const id of request.editOperationIds) {
    const edit = stores.management.getRequest(id);
    if (edit?.status !== 'completed' || edit.actorMembershipId !== request.actorMembershipId) continue;
    for (const outcome of edit.result?.outcomes ?? []) {
      if (outcome.disposition !== 'applied') continue;
      const op = edit.operations.find(item => item.itemId === outcome.itemId);
      if (!op || (op.kind !== 'update_agent' && op.kind !== 'set_agent_image_model') ||
          op.agentId !== request.agentId || op.expectedRevision !== revision) continue;
      const changed = outcome.changed?.find(ref => ref.kind === 'agent' && ref.id === request.agentId);
      // A single presentation edit also reconciles Slack presence. Its
      // receipt names the final revision after those system writes.
      if (changed?.revision && changed.revision > revision) revision = changed.revision;
    }
  }
  return revision === request.agentRevision ? undefined : revision;
}

function planAtRevision(plan: RuntimePlanV2, editedRevision?: number) {
  const original = plan.configurationRevision;
  return original && editedRevision ? { ...plan, configurationRevision: { ...original, agent: editedRevision } } : plan;
}

/** All reads run in one synchronous turn of the state owner, without a public port or self-RPC. */
export function checkEngineAuthority(stores: TagStateStores, request: EngineAuthoritySubject,
  env?: PlatformEnv,
): EngineAuthorityDecision {
  const facts = resolveSubject(stores, request, env);
  if (typeof facts === 'string') return facts;
  return checkLiveEngineAuthority(stores, facts, env);
}

type AuthorityFacts = { request: EngineAuthorityRequest; plan?: RuntimePlanV2; editedRevision?: number | undefined };
type Resolution = AuthorityFacts | Exclude<EngineAuthorityDecision, 'allowed'>;

function resolveSubject(stores: TagStateStores, subject: EngineAuthoritySubject, env?: PlatformEnv): Resolution {
  switch (subject.kind) {
    case undefined:
    case 'slack_turn': return resolveSlack(stores, subject, env);
    case 'occurrence': {
      const current = resolveOccurrence(stores.routines, subject);
      if (!current || current === 'stopped') return current ?? 'turn_ended';
      const { target, plan } = current;
      const request = engineAuthorityRequest({ ...target, turnJobId: occurrenceRef(target.occurrenceId) },
        plan, target.runsAsMembershipId);
      if (subject.saved) request.saved = subject.saved;
      if (subject.editOperationIds) request.editOperationIds = subject.editOperationIds;
      return { request, plan, editedRevision: revisionAfterEdits(stores, request, plan) };
    }
    default:
      subject satisfies never;
      return 'turn_ended';
  }
}

function resolveSlack(stores: TagStateStores, request: EngineAuthorityRequest, env?: PlatformEnv): Resolution {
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

  const editedRevision = revisionAfterEdits(stores, request, job.runtimePlan);
  if (job.earlyEngine && !job.earlyEngine.ordinary || request.early) {
    if (!job.earlyEngine || !request.early || !matchesEarlyStart(stores, env, request, view, editedRevision)) return 'route_changed';
  }
  return { request, editedRevision };
}

function checkLiveEngineAuthority(stores: TagStateStores, { request, plan, editedRevision }: AuthorityFacts,
  env?: PlatformEnv,
): EngineAuthorityDecision {
  const { config, identity, memory } = stores;
  const { workspaceId, actorMembershipId, agentId, turnJobId: liveTurnJobId } = request;
  // A related write can suspend funding without changing the definition.
  const funding = plan ? config.turnFunding(agentId) : replyFunding(config, agentId);
  if (funding.kind !== 'engine' || funding.ownerMembershipId !== actorMembershipId) return 'agent_changed';
  const membership = activeConnectionMembership(workspaceId, identity.getOrganization(),
    identity.getMembership(actorMembershipId), identity.getMembershipAccessOverlay(actorMembershipId));
  const user = membership && identity.getUser(membership.userId);
  const activeMember = Boolean(membership && user && user.slackTeamId === workspaceId &&
    connectionActorMatches(actorMembershipId, membership,
      identity.resolveSlackIdentity(workspaceId, user.slackUserId, membership.organizationId)));
  const accounts = projectEffectiveConnectionAccounts(
    config.listConnectionAccounts(workspaceId), config.listAgentConnectionBindings(agentId), actorMembershipId,
  );
  const decision = decideEngineAuthority(editedRevision ? { ...request, agentRevision: editedRevision } : request, {
    liveTurnJobId, agent: config.getAgent(agentId), memory: memory.getAgentMemory(agentId),
    activeMember, connections: projectEffectiveMcpConnections(accounts),
  });
  // Slack checks its staged route at Flue. A routine stages its plan here.
  if (decision === 'allowed' && plan) {
    try { engineAccess(env, planAtRevision(plan, editedRevision), funding, request.submissionId); }
    catch (error) {
      if (error instanceof EngineReplyRefused) return error.reason === 'not_owner' ? 'not_owner' : 'route_changed';
      throw error;
    }
  }
  return decision;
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
  funding: string;
}

/** Exact dispatch only. The sole receiptless observation fallback is not authority for a start. */
function live(stores: TagStateStores, env: PlatformEnv | undefined, input: EngineStart,
  view = stores.turnJobs.runnerView(input.turnJobId), editedRevision?: number) {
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
  const original = plan.configurationRevision;
  const funding = readAgentFunding(stores.config, plan.agentId, plan.actorMembershipId, editedRevision ? original?.agent : undefined);
  if (funding.kind !== 'engine' || funding.ownerMembershipId !== plan.actorMembershipId ||
      stores.config.getAgent(plan.agentId).credentialIncarnation !== job.assignment.agent.credentialIncarnation) return;
  stores.config.loadEngineCatalog(plan.agentId);
  try { engineAccess(env, planAtRevision(plan, editedRevision), funding, turnJobId); }
  catch (error) {
    if (error instanceof EngineReplyRefused) return;
    throw error;
  }
  const selected = new Set(plan.connectionAccountIds);
  const accounts = projectEffectiveConnectionAccounts(
    stores.config.listConnectionAccounts(plan.conversation.workspaceId),
    stores.config.listAgentConnectionBindings(plan.agentId), plan.actorMembershipId,
  ).filter(item => selected.has(item.account.id));
  if (accounts.length !== selected.size ||
      !isDeepStrictEqual(compileApiConnections(projectEffectiveApiConnections(accounts)), plan.apiConnections) ||
      !isDeepStrictEqual(compileManagedConnections(projectEffectiveManagedConnections(accounts)), plan.managedConnections ?? [])) return;
  return { job, plan, funding: funding.comparison, actor: plan.actorMembershipId };
}

// This record binds identity, not time. The engine fences late attaches.
// Later live gates must continue to work beyond the first attach deadline.
/** Revalidate the stored payer and the entire selected catalog at attach and every later gate. */
function matchesEarlyStart(stores: TagStateStores, env: PlatformEnv | undefined, request: EngineAuthorityRequest,
  view: import('../slack/turn-jobs.ts').RunnerTurnJobView, editedRevision?: number) {
  const record = view.job?.earlyEngine;
  if (!record || record.ordinary || !isDeepStrictEqual(record.early, request.early) || request.instanceId !== record.instanceId ||
      request.submissionId !== record.submissionId) return false;
  const current = live(stores, env, record, view, editedRevision);
  return !!current && current.funding === record.funding && current.plan.agentId === request.agentId &&
    current.actor === request.actorMembershipId && current.plan.conversation.workspaceId === request.workspaceId;
}

export function authorizeEngineStart(stores: TagStateStores, env: PlatformEnv | undefined, input: EngineStart): EarlyReference | null {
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
    const current = live(stores, env, input);
    if (!current || current.job.attempts !== 1 || current.job.dispatchReceipt || current.plan.mcpConnections.length) return null;
    const bounds = engineBounds(current.job.dispatchStartedAt!);
    if (bounds.attachBy <= now || early.attachBy !== bounds.attachBy || early.expiresAt !== bounds.expiresAt) return null;
    const request = engineAuthorityRequest(input, current.plan, current.actor);
    if (checkLiveEngineAuthority(stores, { request }) !== 'allowed') return null;
    const { turnJobId, instanceId, submissionId } = input;
    const record: StoredStart = { turnJobId, instanceId, submissionId, early: { ...early, ...bounds }, funding: current.funding };
    const prior = current.job.earlyEngine;
    if (prior) return isDeepStrictEqual(prior, record) ? prior.early : null;
    const update = db.run('UPDATE turn_jobs SET early_engine_json = ? WHERE id = ? AND early_engine_json IS NULL',
      JSON.stringify(record), turnJobId);
    return update.changes === 1 ? record.early : null;
  });
}
