import { routineDestinationBindingDigest } from '../routines/ids.ts';
import { canEditAgent } from '../auth/permissions.ts';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import { mayDmUnplacedAgent } from '../slack/agent-access.ts';
import { conversationThreadTs, slackTurnSurface } from '../slack/thread-key.ts';
import type { HostedReason } from './hosted-refusal.ts';
import { hostedSlackTurn, routeRefusal, warmRefusal } from './hosted-engine.ts';
import { frozenEngineModel } from '../model-catalog/engines.ts';
import { activateStoredEngineModels, activateStoredModelCatalog, catalogSettings, engineCatalogSettings } from '../model-catalog/refresh.ts';
import { parseRoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import { executionReply, resolveOccurrence } from '../routines/engine-execution.ts';
import { isOccurrenceRef, occurrenceRef } from '../sandbox/native/engine-config.ts';
import { engineBounds } from '../slack/turn-jobs.ts';
import { isDeepStrictEqual } from 'node:util';
import type { SlackSubmission } from '../agents/slack-harness.ts';
import { installationRefusesWork, InstallationNotAdmittedError } from './installation-admission.ts';
import { deploymentServesManyInstallations, installationScopeOfObjectName, requireInstallationScope } from './installation-scope.ts';
import { engineAccess, EngineReplyRefused } from '../agents/engine-route.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from '../agents/names.ts';
import { parseEarlyReference, type EarlyReference } from '../agents/turn-input.ts';
import { sha256HexNode } from '../security/digest.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { matchesConnection, routingEnv, workspaceVendor } from './model-routing.ts';
import { readConnectionInTransaction, readWorkspaceConnection } from './workspace-connection-record.ts';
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
  hosted?: { v: 1; harnessRevision: string; phase: 'check' | 'permit'; nonce?: string };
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
  nonce?: string;
  claimBy?: number;
  v: 1;
  occurrenceId: string;
  attemptId: string;
  instanceId: string;
  submissionId: string;
}

type EngineAuthoritySubject = EngineAuthorityRequest | OccurrenceAuthority;
export type EngineDecision = EngineAuthorityDecision | 'renewal_failed' |
  { kind: 'workspace'; occurrenceProof?: string; source: import('../sandbox/native/engine-source-contract.ts').ClaimSource };
export type ScopedEngineDecision = EngineDecision | 'web_unavailable' | { kind: 'checked'; v: 1; dispatchStartedAt: number };
export type EngineAuthorityReply = ScopedEngineDecision |
  { kind: 'hosted'; v: 1; nonce: string; decision: ScopedEngineDecision } | { kind: 'occurrence'; v: 1; decision: EngineDecision };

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

function resolveSlack(stores: TagStateStores, request: EngineAuthorityRequest, picture = false,
  snapshot?: ReturnType<TagStateStores['turnJobs']['runnerView']>): Resolution {
  const { turnJobs } = stores;
  const { instanceId, submissionId, turnJobId } = request;
  if (!turnJobId || isOccurrenceRef(turnJobId)) return 'turn_ended';
  const liveTurnJobId = turnJobs.matchFlueObservation(instanceId, submissionId)?.turnJobId;
  if (!liveTurnJobId || liveTurnJobId !== turnJobId) return 'turn_ended';
  // A recorded stop can precede delivery, while the observation still matches.
  const view = snapshot ?? turnJobs.runnerView(turnJobId);
  const { job } = view;
  if (!job || picture && (view.status !== 'pending' || job.flueSettlement || job.recoveryReason ||
      job.stop?.role === 'held' || job.dispatchEnvelope?.instanceId !== instanceId)) return 'turn_ended';
  if (picture && !job.dispatchReceipt) {
    if (submissionId !== slackSubmissionKey(instanceId, turnJobId)) return 'not_staged';
  }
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
  const { workspaceId, actorMembershipId } = request;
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
  const decision = checkPrincipal(stores, request, isOccurrenceRef(request.turnJobId) ? route.incarnation : incarnation);
  if (decision !== 'allowed') return decision;
  // The state owner can be cold even when the runner already checked a published model.
  if (!frozenEngineModel(route.harness, plan.model, env)) {
    activateStoredEngineModels(stores.settings.getSettings(engineCatalogSettings), env);
  }
  try { engineAccess(env, plan, request.submissionId); }
  catch (error) {
    if (error instanceof EngineReplyRefused) return 'route_changed';
    throw error;
  }
  return onEngine?.(actorMembershipId, route.harness) === false ? 'route_changed' : 'allowed';
}

function checkPrincipal({ config, identity }: TagStateStores, request: EngineAuthorityRequest,
  incarnation: string | undefined | null, web = false): EngineAuthorityDecision {
  const { workspaceId, actorMembershipId, agentId, turnJobId: liveTurnJobId } = request;
  let agent: CustomAgentConfig;
  try { agent = config.getAgent(agentId); }
  catch { return 'agent_changed'; }
  // Ordinary schedules can lack an incarnation. Slack and model claims
  // always compare their staged value, including an absent one.
  if (incarnation !== null && incarnation !== agent.credentialIncarnation) return 'agent_changed';
  const membership = actorMembershipId && activeConnectionMembership(workspaceId, identity.getOrganization(),
    identity.getMembership(actorMembershipId), identity.getMembershipAccessOverlay(actorMembershipId));
  if (web && membership) {
    const actor = { membershipId: membership.id, role: membership.role, fullMember: true };
    if (!canEditAgent(actor, agent)) return 'member_inactive';
    // The Slack placement decision holds only for unchanged grants. With no
    // placement, the current creator and DM policy decide access locally.
    if (!mayDmUnplacedAgent(agent, actor) && !config.listAgentChannelGrants(workspaceId).some(grant =>
        grant.agentId === agentId && grant.status === 'active')) return 'member_inactive';
  }
  const user = membership && identity.getUser(membership.userId);
  const activeMember = actorMembershipId === undefined || Boolean(membership && user && user.slackTeamId === workspaceId &&
    connectionActorMatches(actorMembershipId, membership,
      identity.resolveSlackIdentity(workspaceId, user.slackUserId, membership.organizationId)));
  return decideEngineAuthority(request, { liveTurnJobId, agent, activeMember });
}

// Keep the field that failed inside the owner. Only the original decision crosses RPC.
function refused(decision: Exclude<EngineAuthorityDecision, 'allowed'>, reason: HostedReason = decision) {
  return { decision, reason };
}

type WebCheck = (turn: import('../slack/installation-execution.ts').WebTurnIdentity, agentId: string) => boolean;

// Only checks may reuse Slack's answer. The owner still compares its live
// conversation and authority inside every transaction, even after renewal.
export async function prepareHostedWebCheck(stores: TagStateStores, env: PlatformEnv, turnJobId: string,
  issue?: { instanceId: string; phase: 'check' | 'permit'; by: number }): Promise<WebCheck | 'web_unavailable' | undefined> {
  const { job, status } = stores.turnJobs.runnerView(turnJobId);
  if (!job || status !== 'pending' || job.stop?.role === 'stopped' || job.stop?.role === 'held' || job.flueSettlement ||
      !job.turn.actorMembershipId || !isWebConversationId(job.turn.channelId)) return;
  const { workspaceId, channelId, actorMembershipId, userId } = job.turn;
  const scope = requireInstallationScope(env);
  const binding = InstallationBindingLogic.read(stores.config.db);
  const org = stores.identity.getOrganization();
  if (!scope || binding?.installationId !== scope.installationId || !org || binding.organizationId !== org.id ||
      org.slackTeamId !== workspaceId) return;
  if (issue && (job.dispatchEnvelope?.instanceId !== issue.instanceId ||
      installationScopeOfObjectName(issue.instanceId)?.installationId !== scope.installationId)) return;
  const cache = stores.turnJobs.webTurnChecks;
  const [{ sameAuthority }, web] = await Promise.all([import('../web-chat/authority.ts'), stores.webChat()]);
  const identity = JSON.stringify([scope.installationId, workspaceId, channelId, userId]);
  const saved = cache.get(turnJobId);
  const now = Date.now();
  const reuse = issue?.phase === 'check' && saved?.authority && saved.until > now && saved.identity === identity &&
    saved.authority.membershipId === actorMembershipId && saved.authority.agentId === job.assignment.agentId;
  // Asks for one job share its entry, so two that Slack allows both stand. A
  // denial, Stop or settlement removes it, and then no late answer counts.
  const entry = saved?.identity === identity ? saved : { identity, authority: undefined, until: 0 };
  cache.set(turnJobId, entry);
  const until = reuse ? saved.until : now + 60_000;
  const passed = reuse ? saved.authority : await askWebAccess(stores, env, job.turn, issue?.by);
  if (passed === 'web_unavailable') return passed;
  if (cache.get(turnJobId) !== entry) return;
  if (!passed) {
    cache.delete(turnJobId);
    return;
  }
  return (turn, agentId) => {
    const current = web.live(workspaceId, channelId);
    if (!current || turn.channelId !== channelId || turn.workspaceId !== workspaceId ||
        turn.actorMembershipId !== actorMembershipId || turn.userId !== userId ||
        current.membershipId !== actorMembershipId || current.slackUserId !== userId ||
        current.agentId !== agentId || !sameAuthority(passed, web.authority(current)) ||
        cache.get(turnJobId) !== entry || Date.now() >= until) return false;
    if (until > entry.until) Object.assign(entry, { authority: passed, until });
    return true;
  };
}

async function askWebAccess(stores: TagStateStores, env: PlatformEnv, turn: import('../slack/installation-execution.ts').WebTurnIdentity,
  by?: number) {
  const [{ localGatewayAppStores }, { resolveSlackInstallationExecutionContext, normalizeSlackInstallationExecutionError },
    { createDirectSlackTransportFromWebClient }, { authorizeWebTurn }] = await Promise.all([
    import('../state/tag-state-stores.ts'), import('../slack/installation-execution.ts'), import('../slack/transport/direct.ts'),
    import('../web-chat/turn-fence.ts'),
  ]);
  const { config, identity, settings, webChat } = localGatewayAppStores(stores);
  async function ask() {
    const context = await resolveSlackInstallationExecutionContext(turn.workspaceId, env, {
      config, settings, credentialDependencies: { state: identity, env },
    }).catch(error => normalizeSlackInstallationExecutionError(error, turn.workspaceId));
    if ('retryable' in context) return context.retryable ? 'web_unavailable' as const : undefined;
    const slack = createDirectSlackTransportFromWebClient(context.client);
    let authority: import('../web-chat/types.ts').WebChatAuthority | undefined;
    const { agentDmPlacementFacts } = await import('../slack/agent-apps/index.ts');
    const access = await authorizeWebTurn({ turn, store: webChat!, config, identity,
      slackMember: id => slack.lookupMember(id),
      placementFacts: agent => agentDmPlacementFacts(env, agent, slack, { config, settings }),
      passed: value => { authority = value; } });
    return access === 'unavailable' ? 'web_unavailable' as const : access === 'allowed' ? authority : undefined;
  }
  if (!by) return ask();
  // Split the remaining owner wait. Late reads have no way to populate the
  // cache or issue a credential. The Agent's own 15 seconds began before this
  // owner's, so leave time for the result to reach it.
  for (const attempts of [2, 1]) {
    const remaining = by - Date.now() - 1_500;
    if (remaining <= 0) break;
    const timeout = Promise.withResolvers<'web_unavailable'>();
    const timer = setTimeout(() => timeout.resolve('web_unavailable'), remaining / attempts);
    try {
      const result = await Promise.race([ask(), timeout.promise]);
      if (result !== 'web_unavailable') return result;
    } finally { clearTimeout(timer); }
  }
  return 'web_unavailable' as const;
}

/** Called inside the issuing owner's transaction, after both host answers.
 * A hosted dispatch must be the exact stored Slack job even before its receipt.
 * An actor-less Slack turn still goes through resolveSlack's restrictions. */
export function hostedSlackAuthority(stores: TagStateStores, request: EngineAuthorityRequest, env: PlatformEnv, web?: WebCheck) {
  const { turnJobId, instanceId, submissionId, hosted } = request;
  const scope = requireInstallationScope(env);
  if (!scope || hosted?.v !== 1 || request.kind !== 'slack_turn' || request.early !== undefined ||
      request.claimBy !== undefined || installationScopeOfObjectName(instanceId)?.installationId !== scope.installationId ||
      (hosted.phase !== 'check' && hosted.phase !== 'permit')) return refused('not_staged');
  const view = stores.turnJobs.runnerView(turnJobId);
  const facts = resolveSlack(stores, request, false, view);
  if (typeof facts === 'string') return refused(facts, facts === 'route_changed' ? 'early' : facts);
  const { plan } = facts;
  const { job } = view;
  if (!job?.dispatchStartedAt) return refused('not_staged', 'dispatch_invalid');
  if (engineBounds(job.dispatchStartedAt).expiresAt <= Date.now()) return refused('not_staged', 'expired');
  if (job.dispatchEnvelope?.instanceId !== instanceId || job.agentInstanceId !== instanceId) return refused('not_staged', 'dispatch_instance');
  if (job.dispatchEnvelope.idempotencyKey !== turnJobId) return refused('not_staged', 'dispatch_key');
  if (job.dispatchReceipt && job.dispatchReceipt.submissionId !== submissionId) return refused('not_staged', 'dispatch_receipt');
  if (plan.harnessRevision !== hosted.harnessRevision) return refused('not_staged', 'harness_revision');
  if (submissionId !== slackSubmissionKey(instanceId, turnJobId)) return refused('not_staged', 'submission');
  const checked = hostedAssignment(stores, request, env, plan, view, web);
  return checked === 'allowed' ? { plan, dispatchStartedAt: job.dispatchStartedAt } : checked;
}

/** Bind the check to this owner's stores. The synchronous half runs inside
 * the same transaction as the first write, including during a retry. */
export async function prepareHostedFreeze(stores: TagStateStores, env: PlatformEnv, provider = 'anthropic', webJobId?: string) {
  if (!workspaceVendor(provider)) throw new EngineReplyRefused();
  const store = { db: stores.config.db, settings: stores.settings, identity: stores.identity, env };
  const selected = readWorkspaceConnection(store, provider);
  if (selected.method !== 'subscription' || !selected.usable && !(selected.expiresAt && selected.expiresAt <= Date.now()) ||
      await warmRefusal(env, provider)) throw new EngineReplyRefused();
  const web = webJobId ? await prepareHostedWebCheck(stores, env, webJobId) : undefined;
  if (web === 'web_unavailable') throw new EngineReplyRefused();
  return (turnJobId: string, plan: RuntimePlanV2) => {
    if (webJobId && turnJobId !== webJobId) return false;
    const view = readConnectionInTransaction(store, selected.vendor, selected);
    if (!plan.modelRoute || !matchesConnection(plan.modelRoute, view) || view.accessRevision !== selected.accessRevision ||
        view.usable && !view.envelope) return false;
    const request = engineAuthorityRequest({ turnJobId, instanceId: '', submissionId: '' }, plan, plan.actorMembershipId);
    return hostedAssignment(stores, request, env, plan, stores.turnJobs.runnerView(turnJobId), web) === 'allowed';
  };
}

function hostedOwner(stores: TagStateStores, request: EngineAuthorityRequest, env: PlatformEnv, plan: RuntimePlanV2) {
  const scope = requireInstallationScope(env);
  const bound = InstallationBindingLogic.read(stores.config.db);
  const org = stores.identity.getOrganization();
  if (!scope) return refused('not_owner', 'scope');
  if (!bound || bound.installationId !== scope.installationId) return refused('not_owner', 'owner_installation');
  if (!org || bound.organizationId !== org.id) return refused('not_owner', 'owner_organization');
  if (org.slackTeamId !== request.workspaceId) return refused('not_owner', 'owner_workspace');
  if (plan.installation?.installationId !== scope.installationId) return refused('not_owner', 'installation');
  return { org };
}

// Resolve only the winning, attached occurrence. Repeat these reads on every
// issuer check, including after a wait for renewal or envelope cryptography.
export function hostedOccurrenceAuthority(stores: TagStateStores, subject: OccurrenceAuthority, env: PlatformEnv) {
  const scope = requireInstallationScope(env);
  if (!scope || 'hosted' in subject || 'claimBy' in subject ||
      installationScopeOfObjectName(subject.instanceId)?.installationId !== scope.installationId) return refused('not_owner');
  const current = resolveOccurrence(stores.routines, subject);
  if (!current || current === 'stopped') return refused(current ?? 'turn_ended');
  const { plan, target, run } = current;
  if (isWebConversationId(plan.conversation.channelId)) return refused('not_staged', 'web');
  if (target.expiresAt <= Date.now()) return refused('turn_ended');
  const request = engineAuthorityRequest({ ...target, turnJobId: occurrenceRef(target.occurrenceId) }, plan, target.runsAsMembershipId);
  const owner = hostedOwner(stores, request, env, plan);
  if ('decision' in owner) return owner;
  const routine = stores.routines.getRoutineOrTrigger(run.routineId);
  // Manual runs may start while paused. A person's Stop is fenced by resolveOccurrence.
  if (!routine || routine.deletedAt !== null) return refused('stopped');
  const ref = stores.routines.currentEngineBinding(routine);
  if (!ref || ref.agentId !== target.agentId || ref.runsAsMembershipId !== target.runsAsMembershipId ||
      ref.authorityReceiptId !== run.resolvedAuthorityReceiptId || ref.workspaceId !== request.workspaceId ||
      routine.workspaceId !== ref.workspaceId || ref.channelId !== routine.channelId ||
      ref.channelId !== plan.conversation.channelId || ref.destinationKind !== routine.destination.kind ||
      (run.triggerSource === 'event') !== (routine.triggerKind === 'event')) return refused('not_staged');
  const destination = routine.destination;
  if (destination.kind === 'direct_thread' && (destination.ownerMembershipId !== ref.runsAsMembershipId ||
      destination.ownerMembershipId !== ref.createdByMembershipId || destination.conversationId !== ref.channelId ||
      ref.destinationBindingDigest !== routineDestinationBindingDigest(routine.id, routine.workspaceId, destination))) {
    return refused('not_staged');
  }
  const principal = checkPrincipal(stores, request, plan.modelRoute?.incarnation);
  if (principal !== 'allowed') return refused(principal);
  if (ref.destinationKind === 'channel' && !stores.config.listAgentChannelGrants(ref.workspaceId).some(grant =>
      grant.agentId === ref.agentId && grant.channelId === ref.channelId && grant.status === 'active')) return refused('agent_changed');
  if (run.triggerSource === 'event' && !canEditAgent({ membershipId: ref.runsAsMembershipId,
    role: stores.identity.getMembership(ref.runsAsMembershipId)!.role }, stores.config.getAgent(ref.agentId))) return refused('member_inactive');
  activateStoredModelCatalog(stores.settings.getSettings(catalogSettings), env);
  const reason = routeRefusal(env, plan);
  if (reason) return refused('route_changed', reason);
  return { plan, dispatchStartedAt: run.startedAt!, target };
}

function hostedAssignment(stores: TagStateStores, request: EngineAuthorityRequest, env: PlatformEnv,
  plan: RuntimePlanV2, view: ReturnType<TagStateStores['turnJobs']['runnerView']>, web?: WebCheck): 'allowed' | ReturnType<typeof refused> {
  const owner = hostedOwner(stores, request, env, plan);
  if ('decision' in owner) return owner;
  const { org } = owner;
  const { job, executor, status } = view;
  if (!job || status !== 'pending') return refused('not_staged', 'job_status');
  if (executor !== 'runner') return refused('not_staged', 'job_executor');
  if (job.stop?.role === 'held') return refused('not_staged', 'job_held');
  if (job.earlyEngine) return refused('not_staged', 'early');
  if (job.recoveryReason) return refused('not_staged', 'job_recovery');
  if (job.flueSettlement) return refused('not_staged', 'job_settled');
  if (!hostedSlackTurn(job.turn)) return refused('not_staged', 'turn_source');
  if (job.assignment.agentId !== plan.agentId) return refused('not_staged', 'assignment_agent');
  if (job.turn.actorMembershipId !== plan.actorMembershipId) return refused('not_staged', 'turn_actor');
  if (job.turn.workspaceId !== request.workspaceId) return refused('not_staged', 'workspace');
  if (plan.conversation.channelId !== job.turn.channelId) return refused('not_staged', 'turn_channel');
  if (plan.conversation.threadTs !== conversationThreadTs(job.turn, job.assignment.runtimeContract)) {
    return refused('not_staged', 'turn_thread');
  }
  if (plan.conversation.surface !== (slackTurnSurface(job.turn) === 'direct' ? 'direct_message' : 'channel_thread')) {
    return refused('not_staged', 'surface');
  }
  if (job.stop?.role === 'stopped') return refused('stopped');
  const incarnation = job.assignment.agent.credentialIncarnation;
  const { assignment } = job;
  if (assignment.modelUnavailable) return refused('route_changed', 'assignment_unavailable');
  if (assignment.modelCredential) return refused('route_changed', 'credential');
  if (assignment.model !== plan.model) return refused('route_changed', 'assignment_model');
  if (assignment.agent.id !== plan.agentId) return refused('route_changed', 'assignment_agent');
  if (assignment.workspaceId !== request.workspaceId) return refused('route_changed', 'assignment_workspace');
  if (isWebConversationId(job.turn.channelId) && !web?.(job.turn, plan.agentId)) return refused('not_owner', 'web');
  // A Slack conversation need not have a linked principal. If the sender does
  // have a membership, its current status still gates this permit.
  const sender = stores.identity.resolveSlackIdentity(request.workspaceId, job.turn.userId, org.id)?.membership;
  if (request.actorMembershipId && sender?.id !== request.actorMembershipId) return refused('member_inactive');
  const principal = checkPrincipal(stores, sender ? { ...request, actorMembershipId: sender.id } : request, incarnation,
    isWebConversationId(job.turn.channelId));
  if (principal !== 'allowed') return refused(principal);
  activateStoredModelCatalog(stores.settings.getSettings(catalogSettings), env);
  const reason = routeRefusal(env, plan);
  if (reason) return refused('route_changed', reason);
  if (plan.modelRoute?.incarnation !== incarnation) return refused('route_changed', 'assignment_incarnation');
  if (!isDeepStrictEqual(plan.modelRoute, assignment.modelRoute)) return refused('route_changed', 'assignment_route');
  return 'allowed';
}

function slackSubmissionKey(instanceId: string, turnJobId: string) {
  const digest = sha256HexNode(`flue-submission-key\n${CHICKPEA_SLACK_AGENT_NAME}\n${instanceId}\n${turnJobId}`);
  return 'sub_ik_' + digest.slice(0, 32);
}

export interface PictureAuthority {
  v: 1;
  subject: EngineAuthorityRequest | { kind: 'schedule'; instanceId: string; submissionId: string };
  requestDigest: string;
  selectionRevision: string;
}

function pictureRun(stores: TagStateStores, subject: PictureAuthority['subject']): Resolution {
  if (subject.kind !== 'schedule') return resolveSlack(stores, subject, true);
  const { instanceId, submissionId } = subject;
  const envelope = stores.routines.findRunningAgentDispatch(instanceId);
  if (!envelope) {
    const current = executionReply(stores.routines, { kind: 'engine_execution', v: 1, instanceId, submissionId }).execution;
    if (!current || current.expiresAt <= Date.now()) return 'turn_ended';
    return resolveSubject(stores, { ...current, kind: 'occurrence', v: 1 });
  }
  if (envelope.schemaVersion !== 2) return 'not_staged';
  const { occurrenceId } = envelope.message.attributes;
  const run = stores.routines.getRun(occurrenceId);
  const admission = stores.routines.listAdmissions(occurrenceId).find(a => a.attemptId === envelope.attemptId);
  const { runtimePlan: plan } = parseRoutineExecutionInitialData(envelope.initialData);
  if (run?.status !== 'running' || run.flueAgentEnvelope?.attemptId !== envelope.attemptId || run.flueAgentSettlement || run.deadlineAt <= Date.now() ||
      admission?.status !== 'attached' || admission.flueAgentReceipt?.submissionId !== submissionId ||
      !plan.actorMembershipId || run.resolvedRunsAsMembershipId !== plan.actorMembershipId ||
      run.resolvedAgentId !== plan.agentId) return 'turn_ended';
  const request = engineAuthorityRequest({ turnJobId: occurrenceId, instanceId, submissionId }, plan, plan.actorMembershipId);
  return { request, plan };
}

// An image belongs to the live run, independently of which provider answers its chat steps.
export function pictureWorkspace(stores: TagStateStores, subject: PictureAuthority['subject']) {
  const facts = pictureRun(stores, subject);
  if (typeof facts === 'string' || facts.plan.installation || facts.plan.toolSelections?.openai || !facts.plan.imageCapability?.filled) return;
  const { request, plan, incarnation } = facts;
  if (plan.conversation.surface === 'test') return;
  if (subject.kind === 'schedule') {
    if (!request.actorMembershipId) return;
    if (checkPrincipal(stores, request, plan.modelRoute?.incarnation ?? null) !== 'allowed') return;
  } else if (checkPrincipal(stores, request, incarnation) !== 'allowed') return;
  return request.workspaceId;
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
  if (submissionId !== slackSubmissionKey(instanceId, turnJobId)) return;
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
