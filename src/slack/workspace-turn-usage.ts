import { isDeepStrictEqual } from 'node:util';
import { INSTALLATION_ADMISSION_TTL_MS } from '../config/installation-admission.ts';
import { requireInstallationScope } from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { outsideTurnReads } from '../config/turn-reads.ts';
import { antigravityModel, selectWorkspaceTurn, type WorkspaceTurnReader } from '../config/whole-turn-selection.ts';
import { membershipAccessIsActive } from '../identity/access.ts';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import { agentMemoryPromptBlock, installationAnswersAs } from '../memory/runtime.ts';
import { parseCurrentRequestEnvelope } from '../memory/tool-policy.ts';
import type { ApprovedReadCatalog } from '../sandbox/antigravity/read-catalog.ts';
import { localGatewayAppStores, type TagStateStores } from '../state/tag-state-stores.ts';
import { notPriced } from '../usage/pricing/estimate.ts';
import { interactiveSuccessFields, interactiveUsageAdmission, usageRuntimeRecordingEnabled } from '../usage/runtime-recorder.ts';
import type { WebChatStoreLogic } from '../web-chat/store.ts';
import { authorizeWebTurn } from '../web-chat/turn-fence.ts';
import type { WebChatAuthority } from '../web-chat/types.ts';
import { shadowRunExecutionId } from '../work/lifecycle.ts';
import type { RunId } from '../work/types.ts';
import { heldWorkspaceSource, type readHeldWorkspaceJob } from './held-workspace-turn.ts';
import type { FileHandle } from './thread-files.ts';
import { slackConversationKind } from './thread-key.ts';
import type { SlackTransport } from './transport/types.ts';
import { validSlackTs, type NormalizedSlackTurn } from './types.ts';
import { promptMemoryText } from './web-client-context.ts';
import {
  readWorkspaceTurnUsage, workspaceTurnTarget, type WholeTurnHost, type WholeTurnReceipt, type WholeTurnTarget,
} from './whole-turn-driver.ts';
import { prepareSlackShadowAdmission } from './work-admission.ts';
import { prepareWorkspaceTurn } from './workspace-turn.ts';
import { workspaceTurnKeyFor, workspaceTurnRecovery } from './workspace-turn-host.ts';

type WebAccess = {
  chat: WebChatStoreLogic;
  subject: NonNullable<ReturnType<WebChatStoreLogic['heldWorkspaceSubject']>>;
  authority: WebChatAuthority;
};

export interface WorkspaceTurnRecovery {
  stores: TagStateStores;
  env: PlatformEnv;
  runId: RunId;
  read: WorkspaceTurnReader;
  /** The installation transport, for Web Chat's ordinary access rule. */
  slack?: SlackTransport;
  /** Original launch facts held by the owner, independent of the answer.
   * Never substitute today's catalog or grant a replacement execution. */
  binding: {
    target: WholeTurnTarget;
    receipt: WholeTurnReceipt;
    memoryEpoch: number;
    tools: ApprovedReadCatalog['tools'];
    uploads: readonly FileHandle[];
  };
  /** Observation only. Recheck the original Slack actor, app, destination,
   * read dependencies, policy, funding, expiry and Stop on every access. */
  host: Pick<WholeTurnHost, 'current' | 'readSettlement'>;
  /** Plain local read under the installation transaction. Check that same
   * observation grant, dependency revisions, deadline and revocation. */
  currentInTransaction(target: WholeTurnTarget, receipt: WholeTurnReceipt): boolean;
  now?: () => number;
}

function webAccess({ stores, runId, slack }: WorkspaceTurnRecovery, chat: WebChatStoreLogic) {
  return workspaceWebAccess(stores, chat, chat.heldWorkspaceSubject(runId), slack);
}

export async function workspaceWebAccess(
  stores: TagStateStores, chat: WebChatStoreLogic, subject: WebAccess['subject'] | undefined, slack?: SlackTransport,
) {
  if (!subject || !slack) return;
  const { identity, config } = localGatewayAppStores(stores);
  let authority: WebChatAuthority | undefined;
  const access = await authorizeWebTurn({
    turn: subject, store: { execute: async request => chat.execute(request) },
    identity, config, slackMember: id => slack.lookupMember(id), placementFacts: slack,
    passed: value => { authority = value; },
  });
  return access === 'allowed' && authority ? { chat, subject, authority } : undefined;
}

// A unique interactive execution without a reply. Each caller must still
// check the invocation state and audit history for its own transition.
export function workspaceExecution({ work }: TagStateStores, runId: RunId) {
  const run = work.getRun(runId);
  if (!run || run.kind !== 'interactive' || run.coordinatorKind !== 'interactive' ||
      (run.executionAuthority !== 'legacy' && run.executionAuthority !== 'ledger') ||
      (run.executionAuthority === 'legacy' ? run.status !== 'executing' || run.safeFailureCode !== null :
        run.status !== 'recovery_required' ||
        (run.safeFailureCode !== 'execution_lease_expired_after_submit' && run.safeFailureCode !== workspaceTurnRecovery)) ||
      run.leaseOwner !== null || run.leaseUntil !== null || run.terminalDisposition !== null || run.settledAt !== null ||
      run.recoveryResolutionKind !== null || run.recoveryResolvedAt !== null || run.deliveryStatus !== 'not_ready' ||
      run.deliveryAttemptId !== null || run.deliveryMethod !== null || run.deliveryRef !== null || run.deliveryFinalizedAt !== null ||
      run.policyApprovedOutputRef !== null || run.renderedPayloadRef !== null) return;
  const attempts = work.listRunExecutions(run.id, 2);
  const attempt = attempts[0];
  if (attempts.length !== 1 || !attempt || attempt.id !== shadowRunExecutionId(run.id, 1) ||
      attempt.attemptNumber !== 1 || attempt.fencingToken !== run.fencingToken || run.fencingToken !== 1 ||
      attempt.executorKind !== 'agent' || attempt.canonicalModel !== antigravityModel ||
      attempt.flueInstanceRef !== null || attempt.flueSubmissionRef !== null || attempt.providerAuthRoute !== null ||
      attempt.modelCredentialRef !== null || attempt.modelCredentialVersion !== null ||
      attempt.safeFailureCode !== null || attempt.safeDisagreementCode !== null) return;
  return { run, attempt };
}

// Check Work history before opening either grant. The caller must also
// verify the held job and current access before observing a settlement.
export function undeliveredWorkspaceExecution(stores: TagStateStores, runId: RunId) {
  const execution = workspaceExecution(stores, runId);
  if (!execution) return;
  const { work, config } = stores;
  const { run, attempt } = execution;
  const invoked = attempt.modelInvocationStatus === 'invoked' && attempt.outcome === 'pending' &&
    attempt.rawSettlementStatus === null && attempt.finishedAt === null;
  const settled = attempt.modelInvocationStatus === 'settled' && attempt.outcome === 'succeeded' &&
    attempt.rawSettlementStatus === 'whole_turn_succeeded' && attempt.finishedAt !== null;
  if ((!invoked && !settled) || !work.hasUndeliveredWorkspaceHistory(runId, settled)) return;
  const source = heldWorkspaceSource(config.db, runId, run.executionAuthority);
  if (source) return { run, attempt, ...source };
}

// A resumed run can carry an older prepared prompt alongside a fresh
// launch epoch. Require the host's terminal selection for this message
// and exactly one unambiguous copy of the current memory frame.
function preparedWithMemory(message: string, turn: NormalizedSlackTurn, body: string) {
  const block = agentMemoryPromptBlock(body);
  const request = parseCurrentRequestEnvelope(message);
  if (!block || !request?.memoryInfluenced ||
      request.slackActorId !== turn.userId || request.slackMessageTs !== turn.messageTs) return false;
  const start = message.indexOf('<agent_memory>');
  return start >= 0 && start === message.lastIndexOf('<agent_memory>') &&
    message.startsWith(promptMemoryText(block), start);
}

// All stores belong to the same installation. Called synchronously under
// its transaction, including at the final comparison before an insert.
function held(input: WorkspaceTurnRecovery, web: WebAccess | undefined, at: number, purpose: Purpose) {
  const { stores, runId, env } = input;
  const execution = undeliveredWorkspaceExecution(stores, runId);
  if (!execution || (execution.mode === 'web') !== !!web) return;
  const job = web
    ? purpose === 'web_reply'
      ? web.chat.heldWorkspaceReplyInTransaction(runId, web.subject, web.authority)
      : web.chat.heldWorkspaceTurnInTransaction(runId, web.subject, web.authority)
    : execution.job;
  if (job) return workspaceJobFacts(stores, env, execution, job, input.binding.memoryEpoch, at, purpose);
}

// Shared by the single first invocation and later observation. Call only
// after the matching queue state and Web Chat send have been verified.
export function workspaceJobFacts(
  stores: TagStateStores, env: PlatformEnv,
  execution: NonNullable<ReturnType<typeof workspaceExecution>> & { mode: 'web' | 'legacy_slack' | 'ledger_slack' },
  job: NonNullable<ReturnType<typeof readHeldWorkspaceJob>>, memoryEpoch: number, at: number,
  purpose: Purpose | 'invoke',
) {
  const { config, identity, work } = stores;
  const scope = requireInstallationScope(env);
  const installation = InstallationBindingLogic.read(config.db);
  if (!scope || installation?.installationId !== scope.installationId || !usageRuntimeRecordingEnabled(env)) return;
  const { turn, assignment } = job;
  const { workspaceId, channelId, actorMembershipId, userId, messageTs, threadTs } = turn;
  if (!actorMembershipId || !userId || !turn.speaker || turn.speaker.kind === 'unavailable' ||
      !validSlackTs(messageTs) || !validSlackTs(threadTs) || job.id !== job.msgKey ||
      job.id !== `msg:${channelId}:${messageTs}` || job.evtKey !== 'evt:' + turn.eventId ||
      !['dm_message', 'app_mention', 'implicit_thread_reply', 'agent_mention'].includes(turn.source) ||
      turn.agentAsk || turn.frontDesk || turn.edit || turn.uiResponse || turn.setupWake || turn.reactionTargetTs ||
      turn.managementApprovalProposalId || turn.managementProposalPending || turn.approvedBrowserActionId ||
      turn.coAddressed || assignment.interactionMode) return;
  const actor = identity.resolveSlackIdentity(workspaceId, userId, installation.organizationId);
  const agent = config.getAgent(assignment.agentId);
  const memory = stores.memory.getAgentMemory(assignment.agentId);
  if (!actor || actor.membership.id !== actorMembershipId || actor.membership.organizationId !== installation.organizationId ||
      !membershipAccessIsActive(actor.membership, identity.getMembershipAccessOverlay(actorMembershipId)) ||
      !agent.enabled || agent.lifecycle !== 'active' || agent.revision !== assignment.agent.revision ||
      agent.credentialIncarnation !== assignment.agent.credentialIncarnation ||
      memory.agentId !== agent.id || memory.revision + 1 !== memoryEpoch) return;

  if (execution.attempt.agentName !== agent.id) return;
  const { run, attempt } = execution;
  if (!run.triggerContentRef || !run.preparedInputRef) return;
  const binding = work.getBinding(run.bindingId);
  if (!binding || binding.lifecycle !== 'active' || binding.adapterKind !== 'slack' ||
      binding.workId !== run.workId || binding.sourceVisibility === 'unknown' ||
      ((execution.mode === 'web' || (execution.mode === 'legacy_slack' && slackConversationKind(turn) !== 'channel')) &&
        binding.sourceVisibility !== 'private') || work.getWork(run.workId)?.lifecycle !== 'open') return;
  const original = prepareSlackShadowAdmission({
    turn, assignment, sourceVisibility: binding.sourceVisibility, admittedAt: run.createdAt, executionAuthority: run.executionAuthority,
  });
  if (run.id !== original.run.id || run.workId !== original.work.id || run.bindingId !== original.binding.id ||
      run.actorRef !== original.run.actorRef || run.actorTrustTier !== 'member' ||
      run.triggerKind !== original.run.triggerKind || run.triggerRef !== original.run.triggerRef ||
      run.dedupeKey !== original.run.dedupeKey || run.sourceContextWatermark !== original.run.sourceContextWatermark ||
      run.effectiveCapabilityDigest !== original.run.effectiveCapabilityDigest ||
      binding.generation !== original.binding.generation || binding.externalAccountId !== original.binding.externalAccountId ||
      binding.externalConversationId !== original.binding.externalConversationId) return;
  const trigger = work.getContent(run.triggerContentRef, at);
  const prepared = work.getContent(run.preparedInputRef, at);
  if (!trigger || trigger.body !== turn.text || trigger.sensitivity !== binding.sourceVisibility ||
      !prepared?.body?.trim() || prepared.sensitivity !== binding.sourceVisibility) return;

  let channel;
  const kind = slackConversationKind(turn);
  if (purpose !== 'usage' && (purpose === 'invoke' || kind !== 'im' || memoryEpoch > 1)) {
    if (kind === 'mpim' || (kind === 'im' && binding.sourceVisibility !== 'private')) return;
    if (memoryEpoch > 1) {
      // A fresh workspace session has no earlier transcript to carry a
      // selection. A cleared memory has a revision but no frame to inject.
      if (purpose === 'invoke' && !memory.body.trim()) {
        if (prepared.body.includes('<agent_memory>') || parseCurrentRequestEnvelope(prepared.body)?.memoryInfluenced) return;
      } else if (!preparedWithMemory(prepared.body, turn, memory.body)) return;
    }
    const app = config.getWorkspaceInstallation(workspaceId);
    if (!app?.botUserId || app.health === 'revoked' || (purpose === 'invoke' && app.health !== 'healthy')) return;
    const { speaker } = turn;
    if (speaker.kind === 'own_bot' && (!speaker.botUserId || speaker.botUserId === app.botUserId ||
        !installationAnswersAs(app, agent, speaker.botUserId))) return;
    if (kind === 'channel') {
      const destination = config.getChannel(workspaceId, channelId);
      const grant = config.listAgentChannelGrants(workspaceId, channelId).find(row => row.agentId === agent.id);
      if (destination?.lifecycle !== 'active' || !destination.revision || destination.revision !== assignment.channelRevision ||
          grant?.status !== 'active' || !grant.revision || assignment.threadGuest) return;
      channel = {
        botUserId: speaker.kind === 'own_bot' ? speaker.botUserId : app.botUserId,
        revision: destination.revision, grantRevision: grant.revision,
      };
    }
  }

  return { job, run, attempt, binding, actor: actor.binding, role: actor.membership.role, message: prepared.body, channel };
}

type Purpose = 'usage' | 'web_reply' | 'slack_reply';

// Both callers run outside cached turn reads and handle failures as
// unconfirmed. Compare the same admission, prepared input and receipt.
// The caller must invoke current again in its installation transaction.
export async function observeHeldWorkspaceTurn(request: WorkspaceTurnRecovery, purpose: Purpose) {
  const input = { ...request, binding: structuredClone(request.binding) };
  const { env, stores, read, runId, binding, host, now = Date.now } = input;
  const { target, receipt, memoryEpoch } = binding;
  Object.freeze(target);
  Object.freeze(receipt);
  const start = now();
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(memoryEpoch) ||
      memoryEpoch < 1 || memoryEpoch === Number.MAX_SAFE_INTEGER) return;
  const db = stores.config.db;
  const initial = db.transaction(() => undeliveredWorkspaceExecution(stores, runId));
  if (!initial || (purpose === 'slack_reply' && initial.mode !== 'ledger_slack') ||
      (purpose === 'web_reply' && initial.mode !== 'web')) return;
  const access = initial.mode === 'web' ? await webAccess(input, await stores.webChat()) : undefined;
  if (initial.mode === 'web' && !access) return;
  const original = db.transaction(() => held(input, access, start, purpose));
  if (!original || !isDeepStrictEqual(original.run, initial.run) || !isDeepStrictEqual(original.attempt, initial.attempt) ||
      (initial.job && !isDeepStrictEqual(original.job, initial.job))) return;
  const { job, attempt, message } = original;
  const { turn, id: turnId } = job;
  const { workspaceTurnKey, modelUnavailable: _, ...assignment } = job.assignment;
  const admission = interactiveUsageAdmission({
    turn, assignment, operationId: turnId, runId, platformEnv: env, requestedModel: antigravityModel, engine: 'antigravity',
  }, now);
  if (!stores.usage.hasWorkspaceTurnAdmission(admission)) return;
  const selected = await selectWorkspaceTurn(env, read, {
    workspaceId: turn.workspaceId, model: antigravityModel, ...(assignment.effort && { effort: assignment.effort }),
  });
  if (selected?.kind !== 'subscription' || workspaceTurnKeyFor(selected) !== workspaceTurnKey) return;
  const prepared = await prepareWorkspaceTurn({ env, read, selected, turn, assignment, memoryEpoch });
  const execution = { runId, executionId: attempt.id, fence: attempt.fencingToken };
  const bound = prepared.input({ message, turnId, execution }, { tools: binding.tools }, binding.uploads);
  if (!isDeepStrictEqual(workspaceTurnTarget(bound), target)) return;

  const current = () => {
    const at = now();
    return Number.isSafeInteger(at) && at >= start && at - start < INSTALLATION_ADMISSION_TTL_MS &&
      input.currentInTransaction(target, receipt) === true &&
      isDeepStrictEqual(request.binding, binding) && isDeepStrictEqual(held(input, access, at, purpose), original);
  };
  const report = await readWorkspaceTurnUsage({
    async current(subject) {
      if (!await prepared.current()) return;
      if (access) {
        const latest = await webAccess(input, access.chat);
        if (!latest || !isDeepStrictEqual(latest.subject, access.subject) ||
            !isDeepStrictEqual(latest.authority, access.authority)) return;
      }
      const grant = await host.current(subject);
      return grant && db.transaction(current) ? grant : undefined;
    },
    async readSettlement(subject) {
      const result = await host.readSettlement(subject);
      return result && isDeepStrictEqual(result.receipt, receipt) ? result : undefined;
    },
  }, bound);
  if (!report || report.requestedModel !== antigravityModel) return;
  const at = now();
  if (!Number.isSafeInteger(at) || at < start || at - start >= INSTALLATION_ADMISSION_TTL_MS) return;
  const terminal = {
    operationId: turnId, executionId: `exec:${turnId}:antigravity`, runExecutionId: attempt.id, billingRunId: runId,
    observedAt: at, finishedAt: at, requestedProvider: admission.requestedProvider, requestedModel: admission.requestedModel,
    credentialRefId: null, credentialVersion: null, ...notPriced(),
    ...interactiveSuccessFields(report, admission.requestedProvider, 'antigravity'),
  };
  return { admission, terminal, current, original, binding, access };
}

/**
 * Fill only the missing usage of an already admitted turn. Undefined
 * includes unknown outcomes and conflicts. Every result leaves the hold,
 * Work, tool history, fees and delivery exactly where they were.
 */
export function reconcileWorkspaceTurnUsage(request: WorkspaceTurnRecovery): Promise<'recorded' | 'existing' | undefined> {
  return outsideTurnReads(async () => {
    try {
      const { stores } = request;
      const observed = await observeHeldWorkspaceTurn(request, 'usage');
      if (!observed) return;
      const { admission, terminal, current } = observed;
      return stores.usage.reconcileWorkspaceTurn(admission, terminal, current);
    } catch {
      // No callback or storage failure establishes a known outcome.
      return;
    }
  });
}
