import type { ConfigStore } from '../config/store.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import { CONNECTION_CATALOG_PRESETS } from '../config/presets.ts';
import type { IdentityResolution, IdentityStore } from '../identity/types.ts';
import {
  handoffCreatedAgentThread,
  type CreatedAgentHandoffConfig,
} from '../slack/agent-routing.ts';
import { agentAvatarUrlForPresentation } from '../slack/agent-presence/avatar-assets.ts';
import { AGENT_PRESENCE_ISSUES, type AgentPresenceErrorCode } from '../slack/agent-presence/errors.ts';
import { isLaterCoAddressedTurn, personRequestTextSource } from '../slack/agent-asks.ts';
import {
  shouldResolveSlackManagementApproval,
  type SlackManagementApproval,
} from '../slack/interaction-intent.ts';
import {
  escapeSlackControlCharacters,
  renderSlackMarkdownActionLink,
  slackActionLink,
} from '../slack/message-format.ts';
import { compareSlackTs } from '../slack/thread-context.ts';
import { conversationThreadTs, slackConversationKind } from '../slack/thread-key.ts';
import type { SlackLatestAgentTurnQuery } from '../slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import type { ManagementStore } from './store.ts';
import { agentWelcomeInGroupDm, type SetupWakeRequest } from './receipts.ts';
import { slackManagementOrigin, WorkspaceManagementService } from './service.ts';
import { approvalWakeNote } from './setup-wake.ts';
import {
  resolveSlackManagementActor,
  type SlackManagementSignal,
} from './slack-tools.ts';
import {
  AgentWriteRuleError,
  ManagementError,
  type ManagementAgentCreatedWelcome,
  type ManagementActorContext,
  type ManagementApplyResult,
  type ManagementChangeSetProposalRecord,
  type ManagementDeferredSetup,
  type ManagementOperation,
  type ManagementReceiptOutboxRecord,
} from './types.ts';
import {
  managementActorOriginKey,
  managementApprovalScopeKey,
  managementResultFullyApplied,
} from './contracts.ts';

export interface SlackManagementApprovalDependencies {
  identity: Pick<IdentityStore, 'resolveSlackIdentity'>;
  config: Pick<ConfigStore, 'getAgent'> & CreatedAgentHandoffConfig;
  management: Pick<ManagementStore, 'putOutbox' | 'execute'> & {
    getChangeSetProposal?: ManagementStore['getChangeSetProposal'];
  };
  service: WorkspaceManagementService;
  publicUrl?: string;
  /** The installation Agent avatar URLs name (agentAvatarInstallation). */
  avatarInstallationId?: string;
}

export type HostSlackManagementApprovalResult =
  | { kind: 'message'; text: string; continuation?: SlackApprovalContinuation }
  | { kind: 'agent_welcome_queued'; outboxId: string };

/**
 * The Agent's next turn after an approval that added or changed its own
 * connections: Chickpea wakes it in this thread, as the person who
 * approved, to test them or take the next setup step. The approval's
 * executor queues `wake` (admitSetupWake) and posts `text` instead of the
 * result's own text only once the wake is queued; a wake that is refused
 * leaves the receipt as it was.
 */
export interface SlackApprovalContinuation {
  wake: SetupWakeRequest;
  /** The receipt without what the woken turn takes over: testing a pasted key, and its setup link. */
  text: string;
  /** Every Add key row the approval issued asks for a key the person already pasted, which the woken turn saves. */
  withholdKeyCard: boolean;
}

/**
 * One Slack approval, applied by the state owner. A thread runner holds no
 * management state, so it sends the approved turn across once and the state
 * store runs `executeHostSlackManagementApproval` against its local stores.
 * An approval is a non-idempotent write: callers never replay this request.
 */
export interface SlackManagementApprovalRpcRequest {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  turnJobId: string;
  proposalId: string;
  presentationRunId?: string;
  publicUrl?: string;
}

/** Applies one approval in the state owner (see SlackManagementApprovalRpcRequest). */
export type SlackManagementApprovalInvoke = (
  request: SlackManagementApprovalRpcRequest,
) => Promise<HostSlackManagementApprovalResult>;

export async function resolveHostSlackManagementApproval(input: {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  actorMembershipId: string;
  identity: Pick<IdentityStore, 'resolveSlackIdentity'>;
  management: Pick<ManagementStore, 'getActiveChangeSetProposal'>;
}): Promise<string | undefined> {
  return (await resolveHostSlackManagementProposal(input))?.proposalId;
}

/** The active proposal this requester could approve from this conversation. */
export async function resolveHostSlackManagementProposal(input: {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  actorMembershipId: string;
  identity: Pick<IdentityStore, 'resolveSlackIdentity'>;
  knownIdentity?: IdentityResolution;
  management: Pick<ManagementStore, 'getActiveChangeSetProposal'>;
}): Promise<ManagementChangeSetProposalRecord | undefined> {
  const signal = slackManagementSignal(input.turn, input.assignment, input.turn.eventId);
  const { knownIdentity } = input;
  let actor: ManagementActorContext;
  try {
    actor = await resolveSlackManagementActor(
      signal,
      knownIdentity ? { resolveSlackIdentity: async () => knownIdentity } : input.identity,
    );
  } catch (error) {
    if (error instanceof ManagementError && error.code === 'forbidden') return undefined;
    throw error;
  }
  if (actor.membershipId !== input.actorMembershipId) return undefined;
  const proposal = await input.management.getActiveChangeSetProposal({
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    actorMembershipId: actor.membershipId,
    approvalScopeKey: managementApprovalScopeKey(actor),
  });
  if (!proposal) return undefined;
  const conversationKind = slackConversationKind(input.turn);
  const threadedDirectReply = (conversationKind === 'im' || conversationKind === 'mpim') &&
    input.turn.threadTs !== input.turn.messageTs;
  if (threadedDirectReply && proposal.originKey !== managementActorOriginKey(actor)) {
    return undefined;
  }
  return proposal;
}

/** What the person's typed message did to the change set waiting on them. */
export type TypedSlackManagementApproval =
  | { kind: 'approve'; proposalId: string }
  | { kind: 'decline'; proposalId: string };

/**
 * Reads the requester's own typed message against the change set waiting on
 * them in this conversation and Agent. The exact approval words approve it
 * as before. Other wording is judged only when the message answers the set:
 * the turn that proposed it is still the Agent's latest here, so the Agent
 * has asked nothing since. The judge reads the message and a fixed-label
 * summary of the set, never its content. An approval stamps the set for the
 * host to apply, and a decline retires it; anything else leaves it waiting.
 * An Agent's ask, a click, a later co-addressed turn or a reaction is never
 * read.
 */
export async function resolveTypedSlackManagementApproval(input: {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  actorMembershipId: string;
  identity: Pick<IdentityStore, 'resolveSlackIdentity'>;
  knownIdentity?: IdentityResolution;
  management: Pick<ManagementStore, 'getActiveChangeSetProposal' | 'markChangeSetProposalStale'>;
  proposal?: ReturnType<typeof resolveHostSlackManagementProposal>;
  latestAgentTurnMessageTs: (query: SlackLatestAgentTurnQuery) => Promise<string | undefined>;
  judge: (reply: { text: string; change: string }) => Promise<SlackManagementApproval>;
  /**
   * A web conversation's send: asked before its words answer a change set,
   * the exact approval included, so its message is stored as read against
   * that set first. False leaves the words as conversation.
   */
  bind?: (proposalId: string) => Promise<boolean>;
  /**
   * A web conversation's send: a decline is reported and the set left
   * waiting, for the transaction that admits the send to retire.
   */
  declineAtAdmission?: boolean;
}): Promise<TypedSlackManagementApproval | undefined> {
  const { turn } = input;
  if (turn.agentAsk || turn.uiResponse || turn.setupWake || isLaterCoAddressedTurn(turn) ||
      turn.source === 'reaction_added') {
    return undefined;
  }
  const proposal = await (input.proposal ?? resolveHostSlackManagementProposal(input));
  if (!proposal) return undefined;
  // A set proposed by a turn that began after this message is not what its words answer.
  if (proposal.proposedMessageTs && compareSlackTs(proposal.proposedMessageTs, turn.messageTs) > 0) return undefined;
  const bound = async () => !input.bind || await input.bind(proposal.proposalId);
  if (shouldResolveSlackManagementApproval(turn.text)) {
    return await bound() ? { kind: 'approve', proposalId: proposal.proposalId } : undefined;
  }
  if (!await answersProposal(input, proposal) || !await bound()) return undefined;
  const approval = await input.judge({ text: turn.text, change: approvalChangeSummary(proposal) });
  if (approval === 'approve') return { kind: 'approve', proposalId: proposal.proposalId };
  if (approval !== 'decline' || proposal.status !== 'pending') return undefined;
  if (input.declineAtAdmission) return { kind: 'decline', proposalId: proposal.proposalId };
  // Only a set that still waits is retired: one a confirmation claimed while the judge read is left to finish.
  const retired = await input.management.markChangeSetProposalStale(proposal.proposalId, Date.now(), { from: 'pending' });
  return retired.status === 'stale' ? { kind: 'decline', proposalId: proposal.proposalId } : undefined;
}

async function answersProposal(
  input: Pick<Parameters<typeof resolveTypedSlackManagementApproval>[0], 'turn' | 'assignment' | 'latestAgentTurnMessageTs'>,
  proposal: ManagementChangeSetProposalRecord,
): Promise<boolean> {
  if (!proposal.proposedMessageTs) return false;
  const latest = await input.latestAgentTurnMessageTs({
    workspaceId: input.turn.workspaceId,
    channelId: input.turn.channelId,
    // A DM's or group DM's approval covers the whole conversation; a Channel's, one thread.
    ...(slackConversationKind(input.turn) === 'channel'
      ? { threadTs: conversationThreadTs(input.turn, input.assignment.runtimeContract) }
      : {}),
    agentId: input.assignment.agent.id,
  });
  return latest === proposal.proposedMessageTs;
}

const APPROVAL_OPERATION_LABELS: Readonly<Record<ManagementOperation['kind'], string>> = {
  create_agent: 'Create an Agent',
  update_agent: 'Change an Agent',
  delete_agent: 'Delete an Agent',
  archive_agent: 'Archive an Agent',
  restore_agent: 'Restore an Agent',
  admin_change: 'Change workspace settings',
  disconnect_connection: 'Disconnect a connection',
  remove_website_login: 'Remove a website login',
  put_channel: 'Change Channel settings',
  grant_agent_channel: 'Add an Agent to a Channel',
  revoke_agent_channel: 'Remove an Agent from a Channel',
  update_member: 'Change a member\'s access',
  remove_provider_credential: 'Remove a model provider key',
  set_workspace_model: 'Change a Workspace model',
  set_agent_image_model: 'Change an Agent\'s image model',
  update_agent_memory: 'Change an Agent\'s memory',
  save_routine: 'Save a routine',
  control_routine: 'Pause, resume or turn off a routine',
  run_routine: 'Run a routine now',
  delete_routine: 'Delete a routine',
  reassign_routine_agent: 'Move a routine to another Agent',
  take_over_routine: 'Run a routine as you',
  request_setup: 'Prepare a setup link',
};

const APPROVAL_AGENT_FIELD_LABELS: Readonly<Record<string, string>> = {
  name: 'name',
  description: 'description',
  instructions: 'instructions',
  requestedHandle: 'Slack handle',
  editPolicy: 'editing authority',
  model: 'model',
  modelEffort: 'effort',
  skills: 'skills',
  mcpServers: 'MCP servers',
  apiConnections: 'API connections',
  repositories: 'repositories',
  enabled: 'on or off',
};

/**
 * The approval judge's view of a change set: one fixed label per operation,
 * and for an Agent change the settings it touches. Nothing a person or a
 * model wrote reaches the judge through it, not even a name.
 */
export function approvalChangeSummary(proposal: Pick<ManagementChangeSetProposalRecord, 'operations'>): string {
  return proposal.operations.map((operation) => {
    const label = APPROVAL_OPERATION_LABELS[operation.kind];
    if (operation.kind !== 'update_agent') return label;
    const fields = Object.keys(operation.patch);
    const known = fields.filter((field) => Object.hasOwn(APPROVAL_AGENT_FIELD_LABELS, field));
    const settings = [
      ...known.map((field) => APPROVAL_AGENT_FIELD_LABELS[field]!),
      ...(known.length < fields.length ? ['other settings'] : []),
    ];
    return settings.length > 0 ? `${label}: ${settings.join(', ')}` : label;
  }).join('\n');
}

/**
 * The person's approval of one proposal, which the host resolved from their
 * typed approval or Approve click. A Slack confirmation applies only with
 * this stamp, and no model tool path can produce it.
 */
export async function resolveSlackApprovalActor(
  signal: SlackManagementSignal,
  identity: Pick<IdentityStore, 'resolveSlackIdentity'>,
  proposalId: string,
): Promise<ManagementActorContext> {
  const actor = await resolveSlackManagementActor(signal, identity);
  return { ...actor, origin: { ...slackManagementOrigin(signal), approvedProposalId: proposalId } };
}

export async function executeHostSlackManagementApproval(input: {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  turnJobId: string;
  proposalId: string;
  dependencies: SlackManagementApprovalDependencies;
  presentationRunId?: string;
  prepareAgentWelcomeTerminal?: () => Promise<void>;
}): Promise<HostSlackManagementApprovalResult> {
  const signal = slackManagementSignal(input.turn, input.assignment, input.turnJobId);
  try {
    const actor = await resolveSlackApprovalActor(signal, input.dependencies.identity, input.proposalId);
    const result = await input.dependencies.service.confirmWorkspaceChange({
      context: actor,
      proposalId: input.proposalId,
    });
    await completeDeferredAgentCreationHandoff({
      turn: input.turn,
      proposalId: input.proposalId,
      actor,
      result,
      config: input.dependencies.config,
      management: input.dependencies.management,
    }).catch(() => {
      console.warn('[chickpea:management] deferred Agent thread handoff failed');
    });
    const pastedKey = (asked: readonly string[]) =>
      input.dependencies.service.approvedProposalHoldsKey(actor, input.proposalId, asked);
    return formatHostSlackManagementReceipt({
      result,
      turn: input.turn,
      proposalId: input.proposalId,
      actorMembershipId: actor.membershipId,
      pastedKey,
      continuation: (deferredSetup) => approvalContinuation({
        turn: input.turn,
        assignment: input.assignment,
        proposalId: input.proposalId,
        deferredSetup,
        pastedKey,
        identity: input.dependencies.identity,
        management: input.dependencies.management,
        config: input.dependencies.config,
      }),
      config: input.dependencies.config,
      management: input.dependencies.management,
      ...(input.presentationRunId ? { presentationRunId: input.presentationRunId } : {}),
      ...(input.prepareAgentWelcomeTerminal
        ? { prepareAgentWelcomeTerminal: input.prepareAgentWelcomeTerminal }
        : {}),
      ...(input.dependencies.publicUrl ? { publicUrl: input.dependencies.publicUrl } : {}),
      ...(input.dependencies.avatarInstallationId
        ? { avatarInstallationId: input.dependencies.avatarInstallationId }
        : {}),
    });
  } catch (error) {
    if (error instanceof ManagementError) {
      if (error.code === 'operation_in_progress') {
        return {
          kind: 'message',
          text: 'That proposal is still being applied; it won’t be applied twice.',
        };
      }
      return { kind: 'message', text: managementApprovalFailureText(error) };
    }
    throw error;
  }
}

async function completeDeferredAgentCreationHandoff(input: {
  turn: NormalizedSlackTurn;
  proposalId: string;
  actor: ManagementActorContext;
  result: ManagementApplyResult;
  config: CreatedAgentHandoffConfig;
  management: Pick<ManagementStore, 'execute'> & {
    getChangeSetProposal?: ManagementStore['getChangeSetProposal'];
  };
}): Promise<void> {
  if (!managementResultFullyApplied(input.result)) return;
  const response = await input.management.execute({
    kind: 'get_deferred_agent_creation_welcome',
    workspaceId: input.turn.workspaceId,
    channelId: input.turn.channelId,
    threadTs: input.turn.threadTs,
    requesterMembershipId: input.actor.membershipId,
    proposalId: input.proposalId,
  });
  if (response.kind !== 'outbox') return;
  const welcome = response.outbox;
  if (!welcome || welcome.destination.kind !== 'thread' ||
      welcome.status !== 'delivered' ||
      !('kind' in welcome.receipt) || welcome.receipt.kind !== 'agent_created_welcome' ||
      welcome.receipt.requesterMembershipId !== input.actor.membershipId ||
      welcome.receipt.deferredHandoffProposalId !== input.proposalId ||
      welcome.receipt.deliveryPersona !== 'agent' ||
      welcome.receipt.publication?.incomplete.includes('slack_presence')) return;
  const delivery = /^slack:([^:]+):(\d+\.\d+)$/.exec(welcome.deliveryRef ?? '');
  if (!delivery || delivery[1] !== input.turn.channelId) return;
  if (agentWelcomeInGroupDm(welcome.receipt, welcome.destination.channelId)) return;
  await handoffCreatedAgentThread({
    workspaceId: welcome.destination.workspaceId,
    channelId: welcome.destination.channelId,
    threadTs: welcome.destination.threadTs,
    welcomeMessageTs: delivery[2]!,
    agentId: welcome.receipt.agentId,
    requesterMembershipId: welcome.receipt.requesterMembershipId,
    surface: welcome.receipt.surface,
    config: input.config,
  });
}

function slackManagementSignal(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  turnJobId: string,
): SlackManagementSignal {
  const requesterTextSource = personRequestTextSource(turn);
  return {
    agentId: assignment.agent.id,
    workspaceId: turn.workspaceId,
    channelId: turn.channelId,
    threadTs: conversationThreadTs(turn, assignment.runtimeContract),
    conversationKind: slackConversationKind(turn),
    slackUserId: turn.userId,
    eventId: turn.eventId,
    messageTs: turn.messageTs,
    turnJobId,
    // The host resolves an approval only from the person's own message or click.
    requesterText: turn.text,
    ...(requesterTextSource ? { requesterTextSource } : {}),
  };
}

async function formatHostSlackManagementReceipt(input: {
  result: ManagementApplyResult;
  turn: NormalizedSlackTurn;
  proposalId: string;
  actorMembershipId: string;
  /** Whether the message that proposed the change set holds a key, for a connection not in `asked`, that the person's next message can have tested. */
  pastedKey: (asked: readonly string[]) => Promise<boolean>;
  /** The Agent's next turn, when the approved change set added or changed its connections. */
  continuation?: (deferredSetup: readonly ManagementDeferredSetup[]) => Promise<ApprovalContinuationPlan | undefined>;
  config: Pick<ConfigStore, 'getAgent'>;
  management: Pick<ManagementStore, 'putOutbox'> & {
    getChangeSetProposal?: ManagementStore['getChangeSetProposal'];
  };
  presentationRunId?: string;
  prepareAgentWelcomeTerminal?: () => Promise<void>;
  publicUrl?: string;
  avatarInstallationId?: string;
}): Promise<HostSlackManagementApprovalResult> {
  const { result } = input;
  const applied = result.outcomes.filter(({ disposition }) => disposition === 'applied');
  // A setup the change set held (a step-up) is issued, not applied: the receipt's link is what the person approved.
  const issued = result.outcomes.filter(({ disposition }) => disposition === 'setup_required');
  const attention = result.outcomes.filter(({ disposition }) => disposition !== 'applied' && disposition !== 'setup_required');
  const warnings = result.outcomes.flatMap(({ warning }) => warning ? [warning] : []);
  // A removal that cut a connection off but kept its sign-in changed something, so it says what in its own words.
  const incomplete = attention.flatMap(({ code, instruction }) =>
    code === 'removal_incomplete' && instruction ? [escapeSlackControlCharacters(instruction)] : []);
  const codes = attention.flatMap(({ code }) => code && code !== 'removal_incomplete' ? [code] : []);
  const deferredSetup = result.deferredSetup ?? [];
  /** The receipt's text; a link for a connection in `pasted` is left to the woken turn, which saves its pasted key. */
  const receiptText = (text: string, details: readonly string[], pasted: ReadonlySet<string> = new Set()): string => {
    const lines = [
      ...details,
      ...deferredSetup.flatMap((setup) => setup.kind === 'not_issued'
        ? [`Issue: ${escapeSlackControlCharacters(setup.code)}`]
        : []),
      ...deferredSetup.flatMap((setup) => setup.kind === 'issued' && !pasted.has(setup.connectionId ?? '')
        ? [renderSlackMarkdownActionLink(slackActionLink(setup.setupUrl, `Connect ${setup.label}`))]
        : []),
    ];
    return lines.length > 0 ? `${text}\n\n${lines.join('\n')}` : text;
  };
  const message = (text: string, details: readonly string[] = []): HostSlackManagementApprovalResult =>
    ({ kind: 'message', text: receiptText(text, details) });
  // An item that failed says why in its warning: an MCP server Chickpea couldn't add names what its check found.
  const reasons = warnings.map(escapeSlackControlCharacters);
  if (applied.length === 0 && issued.length > 0 && attention.length === 0) {
    // A replayed approval, or one finished after a restart, has the setup but no longer its one-use link.
    const linked = issued.every(({ itemId }) => deferredSetup.some((setup) => setup.kind === 'issued' && setup.itemId === itemId));
    return message(linked ? APPROVED_SETUP : APPROVED_SETUP_LINK_GONE);
  }
  if (applied.length === 0 && issued.length === 0) {
    if (incomplete.length > 0) {
      return message(incomplete.join('\n'), [...issueSentences(codes), ...reasons]);
    }
    return message('I couldn’t apply the approved changes. Nothing was changed.', [...issueSentences(codes), ...reasons]);
  }
  const creation = result.outcomes.find(({ operationKind }) => operationKind === 'create_agent');
  const originKind = slackConversationKind(input.turn);
  const sourceGrant = result.outcomes.find(({ operationKind }) =>
    operationKind === 'grant_agent_channel'
  );
  const cleanCreation = Boolean(
    creation?.disposition === 'applied' &&
    result.status === 'completed' &&
    attention.length === 0 &&
    warnings.length === 0 &&
    result.outcomes.every(({ disposition }) => disposition === 'applied') &&
    deferredSetup.length === 0 &&
    (originKind !== 'channel' || sourceGrant?.disposition === 'applied')
  );
  if (cleanCreation && creation) {
    const agentId = creation.changed?.find(({ kind }) => kind === 'agent')?.id;
    const agent = agentId ? await input.config.getAgent(agentId).catch(() => undefined) : undefined;
    const handle = agent?.slackPresence?.normalizedHandle ??
      agent?.slackPresence?.requestedHandle;
    const published = agent?.slackPresence?.health === 'healthy' && handle;
    if (agent && published) {
      const suggestedConnector = suggestedUnconnectedConnector(agent);
      const avatarUrl = agentAvatarUrlForPresentation(agent, input.publicUrl, input.avatarInstallationId);
      const receipt: ManagementAgentCreatedWelcome = {
        kind: 'agent_created_welcome',
        proposalId: input.proposalId,
        ...(input.presentationRunId ? { presentationRunId: input.presentationRunId } : {}),
        agentId: agent.id,
        agentName: agent.name,
        ...(agent.description ? { agentDescription: agent.description } : {}),
        requesterMembershipId: input.actorMembershipId,
        surface: originKind === 'channel' ? 'channel' : 'direct',
        persona: {
          name: agent.name,
          ...(avatarUrl ? { avatarUrl } : {}),
        },
        ...(creation.handoffUrl ? { setupUrl: creation.handoffUrl } : {}),
        ...(suggestedConnector ? { suggestedConnector } : {}),
      };
      const at = Date.now();
      const outbox: ManagementReceiptOutboxRecord = {
        outboxId: `agent_welcome_${input.proposalId}`,
        operationId: result.operationId,
        destination: {
          kind: 'thread',
          workspaceId: input.turn.workspaceId,
          channelId: input.turn.channelId,
          threadTs: input.turn.threadTs,
        },
        receipt,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: at,
        createdAt: at,
        updatedAt: at,
      };
      const stored = await input.management.putOutbox(outbox);
      try {
        await input.prepareAgentWelcomeTerminal?.();
      } catch {
        // The durable outbox owns recovery now. Its acknowledged delivery can
        // reconstruct the terminal intent from presentationRunId.
        console.warn('[chickpea:management] deferred terminal intent will be recovered on delivery');
      }
      return { kind: 'agent_welcome_queued', outboxId: stored.outboxId };
    }
  }
  if (result.status === 'completed' && attention.length === 0 && warnings.length === 0) {
    const skillReceipt = await formatAppliedSkillReceipt(input);
    if (skillReceipt) return message(skillReceipt);
  }
  const receipt = attention.length === 0
    ? 'Applied the approved changes.'
    : `Applied some approved changes, but ${attention.length} ${
      attention.length === 1 ? 'item needs' : 'items need'
    } attention.`;
  const details = [...incomplete, ...issueSentences(codes), ...reasons];
  const [pastedKey, continued] = await Promise.all([
    input.pastedKey(askedConnections(deferredSetup)).catch(() => false),
    input.continuation?.(deferredSetup).catch(() => {
      console.warn('[chickpea:management] approval continuation unavailable; the receipt stands alone');
      return undefined;
    }),
  ]);
  const text = receiptText(receipt, pastedKey ? [...details, TEST_PASTED_KEY] : details);
  if (!continued) return { kind: 'message', text };
  const formSetups = deferredSetup.filter((setup) => setup.kind === 'form');
  return {
    kind: 'message',
    text,
    continuation: {
      wake: continued.wake,
      text: receiptText(receipt, details, continued.pasted),
      withholdKeyCard: formSetups.length > 0 &&
        formSetups.every(({ connectionId }) => connectionId !== undefined && continued.pasted.has(connectionId)),
    },
  };
}

/** The Agent's next turn after an approval, and the connections whose pasted key it saves. */
interface ApprovalContinuationPlan {
  wake: SetupWakeRequest;
  pasted: ReadonlySet<string>;
}

/**
 * The turn that carries on after the person approved a change set that
 * added or changed connections of the Agent in this thread, or, in the
 * Chickpea system Agent's thread, of any Agent it changed: one per
 * approval, in this thread, as the person, from Chickpea's note
 * (approvalWakeNote). Undefined when the approval needs nothing more than
 * its receipt: it changed no such connection, or only removed, renamed or
 * re-described them.
 */
async function approvalContinuation(input: {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  proposalId: string;
  deferredSetup: readonly ManagementDeferredSetup[];
  pastedKey: (asked: readonly string[]) => Promise<boolean>;
  identity: Pick<IdentityStore, 'resolveSlackIdentity'>;
  management: SlackManagementApprovalDependencies['management'];
  config: Pick<ConfigStore, 'getAgent'>;
}): Promise<ApprovalContinuationPlan | undefined> {
  const { turn, assignment } = input;
  const proposal = await input.management.getChangeSetProposal?.(input.proposalId);
  if (!proposal) return undefined;
  const agentId = assignment.agent.id;
  // Loaded only when an approval applies, so Worker startup does not carry it.
  const { steps, pasted } = await (await import('./slack-key-setup.ts')).approvalConnectionSteps({
    proposal,
    agentId,
    deferredSetup: input.deferredSetup,
    pastedKey: input.pastedKey,
    ...(assignment.agent.kind === 'system'
      ? { otherAgents: async (id: string) => (await input.config.getAgent(id)).name }
      : {}),
  });
  if (steps.length === 0) return undefined;
  const person = (await input.identity.resolveSlackIdentity(turn.workspaceId, turn.userId).catch(() => undefined))
    ?.user.displayName;
  return {
    pasted,
    wake: {
      setupOperationId: `${input.proposalId}.approved`,
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      threadTs: conversationThreadTs(turn, assignment.runtimeContract),
      wake: {
        agentId,
        slackUserId: turn.userId,
        conversationKind: slackConversationKind(turn),
        note: approvalWakeNote({ person: person ?? 'The person', steps }),
      },
      notice: pasted.size > 0 ? TEST_PASTED_KEY : CARRY_ON,
      startedBy: 'approval',
      // A top-level DM approval reads across the DM's roots, where the proposing message is.
      ...(turn.contextMode === 'dm_history' ? { contextMode: 'dm_history' as const } : {}),
    },
  };
}

/**
 * What the person reads for items that did not apply: a sentence for each
 * code Chickpea has one for. A code never reaches them; one with no sentence
 * leaves the reply's own sentence to speak for it.
 */
function issueSentences(codes: readonly string[]): string[] {
  return [...new Set(codes)].flatMap((code) =>
    Object.hasOwn(AGENT_PRESENCE_ISSUES, code) ? [AGENT_PRESENCE_ISSUES[code as AgentPresenceErrorCode]] : []);
}

/**
 * When no turn carries on after the approval (its wake was refused, or the
 * turn failed before it replied), the key the person pasted with the request
 * waits for their next message, which may use it for 30 minutes.
 */
const TEST_PASTED_KEY = 'Reply here and I’ll test the key you pasted.';

/** The receipt of an approved setup, such as a step-up: its link follows. */
const APPROVED_SETUP = 'Approved. Open the link to sign in again.';

/** The receipt of an approved setup whose link this reply can't show again. */
const APPROVED_SETUP_LINK_GONE = 'Approved, but I can’t show its sign-in link again here. Ask me for a new one.';

/** Shown, before the failure, when the turn that carries on after an approval fails before it replies. */
const CARRY_ON = 'Reply here and I’ll carry on.';

/** The connections whose key the receipt itself asks for, with an Add key card or a setup link. */
function askedConnections(deferredSetup: readonly ManagementDeferredSetup[]): string[] {
  return deferredSetup.flatMap((setup) => setup.kind !== 'not_issued' && setup.connectionId ? [setup.connectionId] : []);
}

async function formatAppliedSkillReceipt(input: {
  proposalId: string;
  config: Pick<ConfigStore, 'getAgent'>;
  management: {
    getChangeSetProposal?: ManagementStore['getChangeSetProposal'];
  };
}): Promise<string | undefined> {
  if (!input.management.getChangeSetProposal) return undefined;
  const proposal = await input.management.getChangeSetProposal(input.proposalId);
  if (!proposal || proposal.authoringReason !== 'skill_creation' ||
      proposal.operations.length !== 1) return undefined;
  const update = proposal.operations[0];
  if (update?.kind !== 'update_agent' || update.itemId !== 'skill-import' ||
      Object.keys(update.patch).some((field) => field !== 'skills')) return undefined;
  if (!update.patch.skills) return undefined;
  const previewChange = proposal.preview.changes.find(({ itemId }) => itemId === update.itemId);
  const beforeSkills = skillNames(recordValue(previewChange?.before)?.skills);
  const afterSkills = skillNames(recordValue(previewChange?.after)?.skills);
  if (!beforeSkills || !afterSkills) return undefined;
  const changed = [...afterSkills].filter((name) => !beforeSkills.has(name) ||
    !presentationSkillValuesEqual(
      skillRecordByName(recordValue(previewChange?.before)?.skills, name),
      skillRecordByName(recordValue(previewChange?.after)?.skills, name),
    ));
  if (changed.length === 0) return undefined;
  const agent = await input.config.getAgent(update.agentId).catch(() => undefined);
  const agentName = escapeSlackControlCharacters(agent?.name ?? update.agentId);
  const renderedSkills = changed
    .map((name) => `\`${escapeSlackControlCharacters(name)}\``)
    .join(', ');
  if (changed.length === 1) {
    const verb = beforeSkills.has(changed[0]!) ? 'Replaced' : 'Installed';
    return `${verb} skill ${renderedSkills} on ${agentName}. It’s active from the next message.`;
  }
  return `Installed skills ${renderedSkills} on ${agentName}. They’re active from the next message.`;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function skillNames(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = new Set<string>();
  for (const skill of value) {
    const name = recordValue(skill)?.name;
    if (typeof name !== 'string' || !name) return undefined;
    names.add(name);
  }
  return names;
}

function skillRecordByName(value: unknown, name: string): unknown {
  if (!Array.isArray(value)) return undefined;
  return value.find((skill) => recordValue(skill)?.name === name);
}

function presentationSkillValuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function suggestedUnconnectedConnector(agent: Awaited<ReturnType<ConfigStore['getAgent']>>): string | undefined {
  const corpus = normalizeConnectorText([
    agent.name,
    agent.description ?? '',
    agent.instructions,
  ].join(' '));
  const attached = new Set([
    ...agent.mcpServers.flatMap(({ presetId }) => presetId ? [presetId] : []),
    ...agent.apiConnections.flatMap(({ presetId }) => presetId ? [presetId] : []),
  ]);
  const matches = CONNECTION_CATALOG_PRESETS.filter(({ id, name }) => {
    if (attached.has(id)) return false;
    const candidates = [normalizeConnectorText(id), normalizeConnectorText(name)];
    return candidates.some((candidate) => candidate && ` ${corpus} `.includes(` ${candidate} `));
  });
  return matches.length === 1 ? matches[0]!.name : undefined;
}

function normalizeConnectorText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function managementApprovalFailureText(error: ManagementError): string {
  const { code } = error;
  if (code === 'proposal_not_found' || code === 'proposal_stale' ||
      code === 'revision_conflict') {
    return 'I couldn’t apply that proposal because it is no longer current. Ask me to prepare an updated proposal.';
  }
  if (code === 'forbidden' || code === 'proposal_binding_mismatch') {
    return 'I couldn’t apply that proposal from this requester or conversation.';
  }
  // A write rule's refusal is written for the person: what was refused, and why.
  return error instanceof AgentWriteRuleError
    ? `I couldn’t apply the approved changes. Nothing else was proposed or applied.\n\n${escapeSlackControlCharacters(error.message)}`
    : 'I couldn’t apply the approved changes. Nothing else was proposed or applied.';
}
