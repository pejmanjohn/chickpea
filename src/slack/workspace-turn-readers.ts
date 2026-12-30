import { isDeepStrictEqual } from 'node:util';
import { compileSkills, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { ACTIVATE_SKILL, wholeTurnSkillReaders } from '../agents/whole-turn-skills.ts';
import { DISCOVER_MANAGED_READS, INVOKE_MANAGED_READ } from '../sandbox/antigravity/read-catalog.ts';
import type { ScreenPolicy } from '../sandbox/antigravity/screened-reads.ts';
import { installationScopeOf } from '../config/installation-scope.ts';
import { getConfigStore, getIdentityStore, getSlackStateStore, getUsageStore, getWorkStore } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { ConnectionAccountSelection } from '../connections/types.ts';
import type { ManagedReadPolicy } from '../connections/whole-turn-readers.ts';
import { instructionLinkSpaces, textBeforeIdentityLine } from '../web/instruction-links.ts';
import { connectionPathSpaces, webRequest } from '../web/tools.ts';
import { wholeTurnWebReaders, type WebReadPolicy } from '../web/whole-turn-readers.ts';
import type { RunExecutionId, RunId } from '../work/types.ts';
import { personRequestText, personRequestTextSource } from './agent-asks.ts';
import { slackCanvasService } from './canvases/tools.ts';
import { slackReadingService } from './reading/tools.ts';
import { messagePrincipal, turnSpeakerSource } from './run-principal.ts';
import { runAttachmentClient } from './agent-apps/files.ts';
import { READ_SLACK_FILE_TOOL_NAME } from './thread-files.ts';
import { fileInventory, wholeTurnFileReaders, type WorkspaceFilePolicy } from './whole-turn-files.ts';
import { slackConversationKind } from './thread-key.ts';
import type { NormalizedSlackTurn } from './types.ts';
import { wholeTurnReaders } from './whole-turn-readers.ts';
import type { WorkspaceReadContext } from './workspace-turn-runtime.ts';

const present = (value: string, max = 256) => typeof value === 'string' && !!value.trim() && value.length <= max;

// Only admitted Chickpea-v1 jobs reach this path. Same coordinates, timestamps
// and speaker key as the ordinary delivery. No model-proposed arguments here.
export function workspaceMessagePrincipal({ turn, plan, turnId }: {
  turn: NormalizedSlackTurn; plan: RuntimePlanV2; turnId: string;
}) {
  const { workspaceId, channelId, threadTs, userId, eventId, messageTs, requesterTimezone } = turn;
  const { conversation, agentId } = plan;
  const conversationKind = slackConversationKind(turn);
  if (!turn.actorMembershipId || turn.actorMembershipId !== plan.actorMembershipId ||
      conversation.workspaceId !== workspaceId || conversation.channelId !== channelId ||
      conversation.threadTs !== threadTs ||
      conversation.surface !== (conversationKind === 'channel' ? 'channel_thread' : 'direct_message') ||
      ![turnId, workspaceId, channelId, agentId, userId, eventId].every(value => present(value)) ||
      !present(threadTs, 80) || !present(messageTs, 80) || (requesterTimezone && !present(requesterTimezone, 64))) {
    throw new Error('Unavailable workspace requester.');
  }
  const text = personRequestText(turn);
  const source = personRequestTextSource(turn);
  return messagePrincipal({
    workspaceId, channelId, threadTs, agentId, conversationKind, eventId, messageTs,
    slackUserId: userId, turnJobId: turnId,
    ...(text === undefined ? {} : { requesterText: text.slice(0, 40_000) }),
    ...(source ? { requesterTextSource: source } : {}),
    ...(requesterTimezone ? { requesterTimezone } : {}),
  });
}

function readerAssignment(assignment: ResolvedAssignment) {
  const { workspaceId, channelId, runtimeContract, workspaceTurnKey, ownerIncarnation, agentId, agent, model, effort } = assignment;
  return {
    workspaceId, channelId, runtimeContract, workspaceTurnKey, ownerIncarnation, agentId, model, effort,
    revision: agent.revision, credentialIncarnation: agent.credentialIncarnation,
  };
}

type Reader = Parameters<typeof wholeTurnReaders>[0];

export interface WorkspaceReadPolicy extends Pick<Reader, 'reviewWithoutRead' | 'execute'> {
  /** Require a read of this Web Chat thread. The host still verifies the
   * actual result and its sources before attesting to a recoverable read.
   * Do not combine with a canvas or reviewWithoutRead. */
  webChatThreadOnly?: true;
  /** Opt in for channel turns when the pinned catalog and host policy
   * cover canvas reads. For a page with nextOffset, return more: true
   * and include the continuation in the screened output. If a page
   * changes, cannot fit or becomes unavailable mid-read, the only
   * approvable expectedReply is CANVAS_INCOMPLETE_REPLY. */
  includeCanvas?: boolean;
  /** The host's live grant for this running execution, independent of the observer. */
  authorized(): Promise<boolean>;
}

function workspaceReaderAccess(
  context: WorkspaceReadContext, authorized: WebReadPolicy['authorized'],
  saved?: {
    instructions?: string;
    skills?: RuntimePlanV2['skills'];
    files?: Pick<NormalizedSlackTurn, 'attachments' | 'attachmentIntake'>;
  },
) {
  const { route, plan, env, execution, turnId } = context;
  const principal = workspaceMessagePrincipal(context);
  const { runId, executionId, fence } = execution;
  const assignment = readerAssignment(context.assignment);
  const speaker = structuredClone(context.turn.speaker);
  if (!assignment.workspaceTurnKey || !speaker || speaker.kind === 'unavailable' ||
      route.agentId !== principal.agentId || route.memberId !== plan.actorMembershipId ||
      route.channelId !== principal.channelId || route.threadTs !== principal.thread ||
      route.workspaceId !== principal.workspaceId || route.installationId !== plan.installation?.installationId ||
      route.installationId !== installationScopeOf(env)?.installationId) throw new Error('Inactive workspace reader.');

  async function check(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!await context.current()) throw new Error('Workspace turn unavailable.');
    const work = getWorkStore(env);
    const [view, run, attempt, member] = await Promise.all([
      getSlackStateStore(env).turnJobView?.(turnId),
      work.getRun(runId as RunId), work.getRunExecution(executionId as RunExecutionId),
      getIdentityStore(env).resolveSlackIdentity(principal.workspaceId, principal.slackUserId),
    ]);
    const job = view?.job;
    if (view?.status !== 'pending' || !job || job.id !== turnId || job.runId !== runId ||
        job.stop && job.stop.role !== 'released' || job.assignment.modelUnavailable !== true ||
        job.assignment.modelCredential || job.assignment.modelRoute || job.assignment.modelProblem ||
        saved?.instructions !== undefined && job.assignment.agent.instructions !== saved.instructions ||
        saved?.skills && !isDeepStrictEqual(compileSkills(job.assignment.agent.skills), saved.skills) ||
        !isDeepStrictEqual(readerAssignment(job.assignment), assignment)) {
      throw new Error('Workspace turn unavailable.');
    }
    if (member?.membership.id !== route.memberId || member.membership.status !== 'active' ||
        !isDeepStrictEqual(job.turn.speaker, speaker) ||
        saved?.files && (!isDeepStrictEqual(job.turn.attachments, saved.files.attachments) ||
          !isDeepStrictEqual(job.turn.attachmentIntake, saved.files.attachmentIntake)) ||
        !isDeepStrictEqual(workspaceMessagePrincipal({ turn: job.turn, plan, turnId }), principal)) {
      throw new Error('Workspace turn unavailable.');
    }
    if (run?.id !== runId || run.executionAuthority !== job.executionAuthority ||
        run.status !== 'executing' || run.fencingToken !== fence ||
        attempt?.runId !== runId || attempt.id !== executionId || attempt.fencingToken !== fence ||
        attempt.modelInvocationStatus !== 'invoked' || attempt.outcome !== 'pending') {
      throw new Error('Workspace turn unavailable.');
    }
    if (await authorized(signal) !== true ||
        run.executionAuthority === 'ledger' && (!run.leaseOwner || !run.leaseUntil || run.leaseUntil <= Date.now())) {
      throw new Error('Workspace turn unavailable.');
    }
    signal.throwIfAborted();
  }

  return { principal, speaker, check };
}

/** Give an installed host the ordinary Slack readers for this exact turn.
 * No Slack read, fee or execution starts while listing or preparing a tool. */
export function workspaceSlackReaders(context: WorkspaceReadContext, policy: WorkspaceReadPolicy) {
  const { plan, env } = context;
  const { principal, speaker, check } = workspaceReaderAccess(context, () => policy.authorized());
  const { channelId, threadTs, surface } = context.route;
  if (policy.webChatThreadOnly && (surface !== 'direct_message' || policy.includeCanvas)) {
    throw new Error('Unavailable Web Chat thread.');
  }
  return wholeTurnReaders({
    ...(policy.webChatThreadOnly && { webChatThread: { channelId, rootTs: threadTs } }),
    ...(policy.reviewWithoutRead && { reviewWithoutRead: policy.reviewWithoutRead }),
    service: () => slackReadingService(plan, principal, env, speaker),
    ...(policy.includeCanvas === true && principal.conversationKind === 'channel' && {
      canvas: {
        workspaceId: principal.workspaceId,
        service: (signal: AbortSignal) => slackCanvasService(plan, principal, env, signal),
      },
    }),
    async execute({ read, ...call }) {
      // Task admission may take time. Check again when the host actually
      // starts the read and after screening, before releasing the result.
      await check(call.signal);
      let open = true;
      try {
        const result = await policy.execute({
          ...call,
          async read(onStarted) {
            if (!open) throw new Error('Unavailable Slack read.');
            await check(call.signal);
            if (!open) throw new Error('Unavailable Slack read.');
            open = false;
            return read(onStarted);
          },
        });
        open = false;
        await check(call.signal);
        return result;
      } finally {
        open = false;
      }
    },
  });
}

/** Mount the saved Agent skills only. The host must keep the Agent
 * revision current through review and delivery, as for all turn reads. */
export function workspaceSkillReaders(context: WorkspaceReadContext, policy: ScreenPolicy) {
  const skills = compileSkills(context.assignment.agent.skills);
  if (!isDeepStrictEqual(skills, context.plan.skills)) throw new Error('Inactive workspace skills.');
  const { check } = workspaceReaderAccess(context, signal => policy.authorized(signal), { skills });
  return wholeTurnSkillReaders({
    skills,
    async authorized(signal) { await check(signal); return true; },
    execute: call => policy.execute(call),
    screen: call => policy.screen(call),
  });
}

/** Only the pass that stored the prompt has its original file order.
 * Keep the IDs in Chickpea. The guest receives opaque handles only. */
export function workspaceFileReaders(
  context: WorkspaceReadContext, threadFileIds: readonly string[] | undefined, policy: WorkspaceFilePolicy,
) {
  const { env, turn, turnId } = context;
  const { ids, uploads } = fileInventory(turn, threadFileIds);
  const files = structuredClone({
    ...(turn.attachments && { attachments: turn.attachments }),
    ...(turn.attachmentIntake && { attachmentIntake: turn.attachmentIntake }),
  });
  const { principal, speaker, check } = workspaceReaderAccess(context, signal => policy.authorized(signal), { files });
  const { workspaceId, channelId, agentId } = principal;
  const plan = { agentId, conversation: { workspaceId, channelId } };
  const catalog = wholeTurnFileReaders({
    fileIds: ids,
    async client() {
      return runAttachmentClient(env, plan, turnSpeakerSource(turnId), { speakerOf: async () => speaker });
    },
    async authorized(signal) { await check(signal); return true; },
    confirmInventory: (ordered, signal) => policy.confirmInventory(ordered, signal),
    execute: call => policy.execute(call),
    screen: call => policy.screen(call),
    review: request => policy.review(request),
  });
  return { catalog, uploads, confirm: (signal: AbortSignal) => policy.confirmInventory(ids, signal) };
}

export interface WorkspaceWebPolicy extends Omit<WebReadPolicy, 'input'> {
  input: Pick<WebReadPolicy['input'], 'turn' | 'readPage' | 'searchProvider'>;
}

/** Opt in for one admitted request. The host supplies its guarded page
 * transport, any search provider with ordinary reservation, and the same
 * WebTurn for the lifetime of the job. Only Chickpea supplies link scope. */
export function workspaceWebReaders(context: WorkspaceReadContext, policy: WorkspaceWebPolicy) {
  const { plan, turnId } = context;
  const { turn, readPage, searchProvider } = policy.input;
  if (turn.turnKey !== turnId) throw new Error('Inactive workspace web reader.');
  const saved = context.assignment.agent.instructions;
  const { principal, check } = workspaceReaderAccess(context, signal => policy.authorized(signal), { instructions: saved });
  const { requesterText, requesterTextSource } = principal.signal;
  // The workspace prompt places identity first. Use only the original
  // saved text, with the same cutoff as instruction-link expansion review.
  const links = instructionLinkSpaces(textBeforeIdentityLine(saved) ?? saved);
  return wholeTurnWebReaders({
    input: {
      turn, readPage, request: webRequest(requesterText, requesterTextSource),
      agentSpaces: [...connectionPathSpaces(plan), ...links],
      ...(plan.webSearch && searchProvider && { searchProvider }),
    },
    async authorized(signal) { await check(signal); return true; },
    execute: call => policy.execute(call),
    screen: call => policy.screen(call),
  });
}

interface PreviousChoices {
  installationId: string;
  workspaceId: string;
  agentId: string;
  actorMembershipId: string;
  channelId: string;
  threadTs: string;
  ownerIncarnation: number;
  selections: readonly ConnectionAccountSelection[];
}

export interface WorkspaceManagedPolicy extends Omit<ManagedReadPolicy, 'input'> {
  providers: ManagedReadPolicy['input']['providers'];
  reservedToolNames?: readonly string[];
  /** From the host's own history. Never accept a guest-supplied choice. */
  previous?: PreviousChoices;
}

/** Selection is per requester, independent of the workspace subscription.
 * Return ambiguity and choices only to the host. Mount just the catalog. */
export async function workspaceManagedReaders(context: WorkspaceReadContext, policy: WorkspaceManagedPolicy) {
  const { route, plan, env, turnId, execution } = context;
  const { principal, check } = workspaceReaderAccess(context, signal => policy.authorized(signal));
  const { installationId, workspaceId, channelId, threadTs, agentId, memberId: actorMembershipId } = route;
  const scope = {
    installationId, workspaceId, channelId, threadTs, agentId, actorMembershipId,
    ownerIncarnation: plan.ownerIncarnation ?? 1,
  };
  const { selections: prior, ...previous } = policy.previous ?? {};
  const previousSelections = isDeepStrictEqual(scope, previous) ? structuredClone(prior) : undefined;
  const { requesterText, requesterTextSource } = principal.signal;
  // Discovery precedes invocation. No task, provider or runner is started.
  if (!await context.current()) throw new Error('Inactive workspace reader.');
  const { wholeTurnManagedReaders } = await import('../connections/whole-turn-readers.ts');
  const { selections, ...readers } = await wholeTurnManagedReaders({
    input: {
      workspaceId, agentId, actorMembershipId, providers: policy.providers,
      stores: { config: getConfigStore(env), identity: getIdentityStore(env), usage: getUsageStore(env) },
      // runTurn uses the admitted job ID as this interactive operation's ID.
      usageCorrelation: { operationId: turnId, runId: execution.runId, runExecutionId: execution.executionId },
      // Subscription jobs don't fold follow-ups (TurnJobStoreLogic).
      // Clicks and setup notices aren't account choices by the requester.
      requestText: requesterTextSource ? '' : requesterText ?? '',
      reservedToolNames: [
        ACTIVATE_SKILL, READ_SLACK_FILE_TOOL_NAME, DISCOVER_MANAGED_READS, INVOKE_MANAGED_READ,
        ...plan.skills.map(skill => skill.name), ...(policy.reservedToolNames ?? []),
      ],
      ...(previousSelections && { previousSelections }),
    },
    async authorized(signal) { await check(signal); return true; },
    execute: call => policy.execute(call),
    screen: call => policy.screen(call),
  });
  if (!await context.current()) throw new Error('Inactive workspace reader.');
  return { ...readers, previous: { ...scope, selections } };
}
