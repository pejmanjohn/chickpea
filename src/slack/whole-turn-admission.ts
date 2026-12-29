import { isDeepStrictEqual } from 'node:util';
import { installationRefusesWork, INSTALLATION_ADMISSION_TTL_MS } from '../config/installation-admission.ts';
import { unplacedDmAccessOf } from '../config/types.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { activeConnectionMembership, connectionActorMatches } from '../connections/runtime.ts';
import { requireInstallationScope } from '../config/installation-scope.ts';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import { opaqueId } from '../work/opaque-id.ts';
import type { RunExecutionId, RunId } from '../work/types.ts';
import { slackConversationKey } from './thread-key.ts';
import { prepareSlackShadowAdmission } from './work-admission.ts';
import type { TurnJob } from './turn-job-types.ts';
import { wholeTurnTarget, type WholeTurnHost, type WholeTurnRoute, type WholeTurnTarget } from './whole-turn-driver.ts';

type Stores = Pick<TagStateStores, 'config' | 'identity' | 'turnJobs' | 'work'>;

// New ingress features need an explicit decision before the pilot can carry them.
const turnFields = new Set([
  'workspaceId', 'channelId', 'channelType', 'eventId', 'messageTs', 'threadTs', 'source', 'contextMode',
  'userId', 'actorMembershipId', 'speaker', 'text', 'requesterTimezone', 'sharedChannel',
]);
const assignmentFields = new Set([
  'workspaceId', 'channelId', 'agentId', 'agent', 'ownerIncarnation', 'runtimeContract', 'model', 'effort',
]);

/** Check only a verified, original human DM. A member's ability to edit or DM
 * another person's Agent never gives them that person's subscription. */
export function wholeTurnOwner(
  stores: Stores, env: PlatformEnv, { turn, assignment }: Pick<TurnJob, 'turn' | 'assignment'>,
) {
  const { workspaceId, channelId, userId, actorMembershipId } = turn;
  if (!actorMembershipId || !userId || !turn.text.trim() || turn.source !== 'dm_message' ||
      turn.channelType !== 'im' || !/^D[A-Z0-9]+$/.test(channelId) || turn.sharedChannel ||
      turn.speaker?.kind !== 'chickpea_as_agent' || !['thread', 'dm_history'].includes(turn.contextMode) ||
      assignment.workspaceId !== workspaceId || assignment.channelId !== channelId ||
      Object.keys(turn).some(key => !turnFields.has(key)) ||
      Object.keys(assignment).some(key => !assignmentFields.has(key))) {
    return undefined;
  }

  const { config, identity } = stores;
  const scope = requireInstallationScope(env);
  if (!scope) return undefined;
  const binding = InstallationBindingLogic.read(config.db);
  if (!binding || binding.installationId !== scope.installationId) return undefined;
  const { installationId, organizationId } = binding;
  const installed = config.getWorkspaceInstallation(workspaceId);
  if (!installed || installed.health !== 'healthy' || installed.teamId !== workspaceId ||
      installed.runtimeContract !== 'chickpea-v1' || assignment.runtimeContract !== installed.runtimeContract ||
      !installed.botUserId || installed.botUserId === userId) return undefined;
  const org = identity.getOrganization();
  if (!org || org.authMode !== 'slack_active' || org.id !== organizationId || org.slackTeamId !== workspaceId) return undefined;
  const overlay = identity.getMembershipAccessOverlay(actorMembershipId);
  const member = activeConnectionMembership(workspaceId, org, identity.getMembership(actorMembershipId), overlay);
  const linked = identity.resolveSlackIdentity(workspaceId, userId, organizationId);
  if (!member || member.id !== actorMembershipId || (overlay && overlay.membershipId !== member.id) ||
      !linked || !connectionActorMatches(member.id, member, linked) ||
      linked.binding.organizationId !== organizationId || linked.binding.slackTeamId !== workspaceId ||
      linked.binding.slackUserId !== userId || linked.binding.userId !== member.userId ||
      linked.user.slackTeamId !== workspaceId || linked.user.slackUserId !== userId) return undefined;

  let agent;
  try { agent = config.getAgent(assignment.agentId); }
  catch { return undefined; }
  if (agent.kind !== 'user' || !agent.enabled || agent.lifecycle !== 'active' || agent.archivedAt !== undefined ||
      agent.creatorMembershipId !== member.id || !agent.credentialIncarnation ||
      unplacedDmAccessOf(agent) !== 'creator_only' || !isDeepStrictEqual(agent, assignment.agent)) return undefined;
  if (config.listAgentChannelGrants(workspaceId).some(grant =>
    grant.agentId === agent.id && grant.status === 'active')) return undefined;
  const route = config.getAgentThreadRoute(workspaceId, channelId, turn.threadTs);
  if (!route || route.agentId !== agent.id || route.ownerIncarnation !== assignment.ownerIncarnation ||
      route.agentGeneration !== (agent.configurationGeneration ?? agent.revision) || route.handoff) return undefined;
  return {
    installationId, workspaceId, memberId: member.id, agentId: agent.id,
    agentRevision: opaqueId('revision', JSON.stringify([
      agent.credentialIncarnation, agent.revision, linked.binding.id, linked.binding.revision,
      member.role, member.status, member.updatedAt, overlay?.membershipVersion,
      installed.revision, route.ownerIncarnation, route.revision,
    ])),
  };
}

/** Issued only by the installation host for a previously selected personal
 * route. A model label, an empty credential slot or an owner match is never
 * sufficient. The host must recheck consent, included funding, profile,
 * approved tool scope and policy before returning this short-lived grant. */
export interface WholeTurnGrant {
  route: WholeTurnRoute;
  admitted: WholeTurnTarget;
  expiresAt: number;
}

interface WholeTurnLease {
  runId: RunId;
  executionId: RunExecutionId;
  leaseOwner: string;
  grant(key: string): Promise<WholeTurnGrant | undefined>;
  /** Synchronous, from this same state database. Only the exact pending
   * launch reservation can return true. Stop always revokes it.
   * Use a plain read. Node transactions cannot nest. */
  reserved(target: WholeTurnTarget): boolean;
}

/** An isolated pilot must supply its own grant and reservation. There is
 * no route from an ordinary job to this authority. A successful claim is
 * evidence of a possible submission even if the runner never responds. */
export function wholeTurnAuthority(
  stores: Stores, env: PlatformEnv, lease: WholeTurnLease, clock: () => number = Date.now,
) {
  const { runId, executionId, leaseOwner } = lease;

  async function checkGrant(target: WholeTurnTarget) {
    try {
      const start = clock();
      if (await installationRefusesWork(env)) return undefined;
      const grant = await lease.grant(target.key);
      if (!grant || await installationRefusesWork(env)) return undefined;
      const elapsed = clock() - start;
      if (elapsed >= 0 && elapsed < INSTALLATION_ADMISSION_TTL_MS) return grant;
    } catch { /* Grant or registry unavailable. Never forward a host error. */ }
    return undefined;
  }

  function local(target: WholeTurnTarget, grant: WholeTurnGrant, now: number) {
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now ||
        !isDeepStrictEqual(grant.admitted, target)) return undefined;
    const job = stores.turnJobs.getPendingByRunId(runId);
    if (!job || job.runId !== runId || job.executionAuthority !== 'ledger' || job.stop || job.fold ||
        job.executor || job.handoff || job.earlyEngine || job.recoveryReason || job.agentInstanceId || job.dispatchStartedAt !== undefined ||
        job.dispatchEnvelope || job.dispatchReceipt ||
        job.runtimePlan || job.flueSettlement) return undefined;
    const owner = wholeTurnOwner(stores, env, job);
    const { route } = grant;
    if (!owner || route.installationId !== owner.installationId || route.workspaceId !== owner.workspaceId ||
        route.memberId !== owner.memberId || route.agentId !== owner.agentId ||
        route.agentRevision !== owner.agentRevision) return undefined;

    const canonicalModel = 'google/' + route.model;
    if (job.assignment.model !== canonicalModel || job.assignment.effort !== route.effort ||
        (job.assignment.agent.modelEffort && job.assignment.agent.modelEffort !== route.effort) ||
        (job.assignment.agent.model && job.assignment.agent.model !== canonicalModel)) return undefined;
    const { work } = stores;
    const run = work.getRun(runId);
    const { turn } = job;
    if (!run) return undefined;
    const expected = prepareSlackShadowAdmission({
      turn, assignment: job.assignment, sourceVisibility: 'private', admittedAt: run.createdAt, executionAuthority: 'ledger',
    });
    if (run.kind !== 'interactive' || run.executionAuthority !== 'ledger' ||
        run.coordinatorKind !== 'interactive' || run.triggerKind !== 'slack_dm_message' ||
        run.actorTrustTier !== 'member' || run.actorRef !== expected.run.actorRef || run.id !== expected.run.id ||
        run.sourceContextWatermark !== expected.run.sourceContextWatermark || run.bindingId !== expected.binding.id ||
        run.workId !== expected.work.id || run.effectiveCapabilityDigest !== expected.run.effectiveCapabilityDigest ||
        run.status !== 'executing' || run.leaseOwner !== leaseOwner || !run.leaseUntil || run.leaseUntil <= now ||
        run.fencingToken !== target.fence || !run.preparedInputRef || !run.triggerContentRef) return undefined;
    const binding = work.getBinding(run.bindingId);
    const conversation = work.getWork(run.workId);
    const attempt = work.latestRunExecution(run.id);
    if (!binding || binding.lifecycle !== 'active' || binding.adapterKind !== 'slack' ||
        binding.workId !== run.workId || binding.sourceVisibility !== 'private' ||
        binding.externalConversationId !== expected.binding.externalConversationId ||
        binding.externalAccountId !== expected.binding.externalAccountId ||
        binding.generation !== expected.binding.generation || binding.configMode !== 'resolve_each_run' ||
        !conversation || conversation.lifecycle !== 'open' || conversation.maximumSensitivity !== 'private' ||
        !attempt || attempt.id !== executionId || attempt.attemptNumber !== 1 || attempt.agentName !== 'slack-thread' ||
        attempt.fencingToken !== target.fence || attempt.outcome !== 'pending' || attempt.executorKind !== 'agent' ||
        attempt.canonicalModel !== canonicalModel || attempt.flueInstanceRef || attempt.flueSubmissionRef ||
        attempt.providerAuthRoute !== null || attempt.modelCredentialRef !== null || attempt.modelCredentialVersion !== null ||
        attempt.catalogSource !== null || attempt.catalogRevision !== null || attempt.catalogDigest !== null || attempt.compiledProfile !== null ||
        !['ready', 'invoked'].includes(attempt.modelInvocationStatus)) return undefined;
    const question = work.getContent(run.triggerContentRef, now);
    const prepared = work.getContent(run.preparedInputRef, now);
    if (!question || question.sensitivity !== 'private' || question.body !== turn.text ||
        !prepared || prepared.sensitivity !== 'private' || !prepared.body) return undefined;
    const conversationKey = slackConversationKey(turn);
    const admitted = wholeTurnTarget({
      turnId: job.id, conversationKey, requestedModel: route.model, message: prepared.body,
      route, execution: { runId, executionId, fence: target.fence },
    });
    if (!isDeepStrictEqual(admitted, target)) return undefined;
    return {
      authority: { target: admitted, actorId: owner.memberId, ownerId: owner.memberId, route, conversationKey, turnId: job.id },
      message: prepared.body,
    };
  }

  const current: WholeTurnHost['current'] = async target => {
    const grant = await checkGrant(target);
    try { return grant && local(target, grant, clock())?.authority; }
    catch { return undefined; }
  };

  async function claim(target: WholeTurnTarget, message: string) {
    const grant = await checkGrant(target);
    if (!grant) return false;
    try {
      return stores.work.claimRunExecutionInvocation({
        executionId, fencingToken: target.fence, invokedAt: clock(),
      }, () => {
        const live = local(target, grant, clock());
        return live !== undefined && live.message === message && lease.reserved(live.authority.target) === true;
      });
    } catch { return false; }
  }

  return { current, claim };
}
