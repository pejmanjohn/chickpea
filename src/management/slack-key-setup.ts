import { API_CLIENT_FIELDS, MCP_CLIENT_FIELDS } from './agent-connections.ts';
import { approvedNewKeyedApiConnections, approvedNewKeyedConnections } from './connection-approval.ts';
import {
  addressedRequestText,
  deferredSetupOf,
  keyTypedForApprovedConnection,
  type WorkspaceManagementServiceInput,
} from './service.ts';
import { setupWakeAgent, type ApprovalConnectionNext, type ApprovalConnectionStep } from './setup-wake.ts';
import type {
  LiveManagementActor,
  ManagementChangeSetProposalRecord,
  ManagementDeferredSetup,
  ManagementOperation,
  ManagementSetupRecord,
} from './types.ts';

export type SetupDelivery = { kind: 'link'; url: string } | { kind: 'form'; instruction: string };
export interface IssuedSetup {
  record: ManagementSetupRecord;
  delivery: SetupDelivery;
}

type RequestSetup = Extract<ManagementOperation, { kind: 'request_setup' }>;

export function formSetupInstruction(record: ManagementSetupRecord): string {
  const wake = setupWakeAgent(record)
    ? ' When they save it, Chickpea starts your next turn in this thread with a note saying so: test the connection with a real read and carry on with their request.'
    : '';
  const replaces = record.target.replacement
    ? ' The connection keeps its current key until the new one passes Chickpea\'s check, so it keeps working meanwhile.'
    : '';
  return `Chickpea posts ${record.target.replacement ? 'a Replace key' : 'an Add key'} button under your reply, where the person adds the key in a private Slack form. Point them to that button; do not post a setup link, and never ask them to paste the key here.${replaces}${wake} If they ask for a setup link instead, call revoke_setup_link with this setupOperationId and reissue true.`;
}

/**
 * The keys a Slack change set's new connections need, asked for when the
 * person approves it and it asked for none: what request_setup would issue
 * them now, an Add key card where the form applies and a setup link
 * elsewhere. A connection that signs in, or needs no key, gets nothing.
 */
export async function keySetupsAfterApproval(
  proposal: Parameters<typeof approvedNewKeyedConnections>[0],
  issue: (operation: RequestSetup) => Promise<IssuedSetup | undefined>,
): Promise<ManagementDeferredSetup[]> {
  const added = [
    ...approvedNewKeyedConnections(proposal, 'apiConnections').map((entry) => ({ ...entry, lane: 'api' as const })),
    ...approvedNewKeyedConnections(proposal, 'mcpServers').map((entry) => ({ ...entry, lane: 'mcp' as const })),
  ];
  const setups: ManagementDeferredSetup[] = [];
  for (const { lane, agentId, connection: { id: connectionId } } of added) {
    const operation: RequestSetup = {
      itemId: `key_${lane}_${connectionId}`,
      kind: 'request_setup',
      target: { kind: lane === 'api' ? 'api_connection' : 'mcp_connection', agentId, connectionId },
    };
    const setup = await issue(operation);
    if (setup) setups.push(deferredSetupOf(operation, setup));
  }
  return setups;
}

/**
 * Whether the message that proposed this approved change set holds a key
 * for an API connection it added and its receipt asks no key for, as the
 * approval window reads that message (keyFromApprovedConnection): one
 * key-shaped word it would admit. The person's next message then lets the
 * Agent test it.
 */
export async function approvedProposalHoldsKey(
  actor: LiveManagementActor,
  proposalId: string,
  asked: readonly string[],
  stores: Pick<WorkspaceManagementServiceInput, 'management' | 'identity' | 'typedSlackMessage'>,
): Promise<boolean> {
  const { origin } = actor;
  if (origin.kind !== 'slack' || !stores.typedSlackMessage) return false;
  const proposal = await stores.management.getChangeSetProposal(proposalId);
  const approved = (proposal ? approvedNewKeyedApiConnections(proposal) : [])
    .filter(({ connectionId }) => !asked.includes(connectionId));
  if (!proposal?.proposedMessageTs || approved.length === 0) return false;
  const [message, user] = await Promise.all([
    stores.typedSlackMessage({
      workspaceId: origin.workspaceId,
      channelId: origin.channelId,
      messageTs: proposal.proposedMessageTs,
    }),
    stores.identity.getUser(actor.userId),
  ]);
  if (!message || !user || message.userId !== user.slackUserId) return false;
  const text = addressedRequestText(message.text, actor.commandAddress);
  return text !== undefined && keyShapedWords(text).some((key) =>
    approved.some((connection) => keyTypedForApprovedConnection(text, key, connection)));
}

/**
 * The words of a message shaped like an API key: 16 or more key characters
 * with a letter and a digit, not starting with a slash. A word, a path or a
 * URL is none.
 */
function keyShapedWords(text: string): string[] {
  return text.split(/\s+/)
    .map((word) => word.replace(/^[(\[{'"`]+|[)\]}'"`.,;:!?]+$/g, ''))
    .filter((word) => /^[A-Za-z0-9_\-+=][A-Za-z0-9_\-+/=]{15,}$/.test(word) && /[A-Za-z]/.test(word) && /\d/.test(word));
}

/**
 * What the Agent does next, after the person approved this completed change
 * set, for each connection it added to or changed on the Agent: set up the
 * key the proposing message holds, or take the step its kind needs, noting
 * how the receipt already asked for a key or sign-in. `pasted` names the
 * connections whose key the proposing message holds.
 *
 * With `otherAgents`, the woken Agent is the Chickpea system Agent, which
 * changes other Agents: every Agent's connections count, and each step on
 * another Agent names it.
 */
export async function approvalConnectionSteps(input: {
  proposal: ManagementChangeSetProposalRecord;
  agentId: string;
  deferredSetup: readonly ManagementDeferredSetup[];
  /** Whether the proposing message holds a key for a new API connection not in `asked`. */
  pastedKey: (asked: readonly string[]) => Promise<boolean>;
  /** The name of another Agent the change set touched. */
  otherAgents?: (agentId: string) => Promise<string | undefined>;
}): Promise<{ steps: ApprovalConnectionStep[]; pasted: ReadonlySet<string> }> {
  const { proposal, agentId, otherAgents } = input;
  const ours = (owner: string) => otherAgents !== undefined || owner === agentId;
  const changed = approvedConnectionChanges(proposal, ours);
  const pasted = new Set<string>();
  if (changed.length === 0) return { steps: [], pasted };
  // Each candidate is checked alone: the others count as asked, so only its own key is read.
  const candidates = approvedNewKeyedApiConnections(proposal)
    .filter((connection) => ours(connection.agentId))
    .map(({ connectionId }) => connectionId);
  for (const connectionId of candidates) {
    if (await input.pastedKey(candidates.filter((other) => other !== connectionId))) pasted.add(connectionId);
  }
  const names = new Map<string, string>();
  for (const owner of new Set(changed.map((change) => change.agentId))) {
    if (owner !== agentId && otherAgents) names.set(owner, await otherAgents(owner).catch(() => undefined) ?? 'another Agent');
  }
  const steps = changed.map(({ agentId: owner, connectionId, connector, mcp, next }): ApprovalConnectionStep => ({
    connector,
    mcp,
    next: pasted.has(connectionId) ? { kind: 'pasted_key' } : withAsked(next, input.deferredSetup, connectionId),
    ...(names.has(owner) ? { agent: names.get(owner)! } : {}),
  }));
  return { steps, pasted };
}

/** How the approval's receipt already asked for a connection's key or sign-in. */
function withAsked(
  next: ApprovalConnectionNext,
  deferredSetup: readonly ManagementDeferredSetup[],
  connectionId: string,
): ApprovalConnectionNext {
  if (next.kind !== 'key' && next.kind !== 'sign_in') return next;
  const asked = deferredSetup.find((setup) => setup.kind !== 'not_issued' && setup.connectionId === connectionId);
  if (!asked) return next;
  return next.kind === 'key'
    ? { kind: 'key', asked: asked.kind === 'form' ? 'form' : 'link' }
    : { kind: 'sign_in', asked: 'link' };
}

const DESCRIPTIVE_FIELDS: ReadonlySet<string> = new Set(['id', 'displayName', 'guide', 'presetId']);

/** The fields that decide where a connection reaches and how it signs in; a name or guide is neither. */
const REACH_FIELDS = {
  apiConnections: API_CLIENT_FIELDS.filter((field) => !DESCRIPTIVE_FIELDS.has(field)),
  mcpServers: MCP_CLIENT_FIELDS.filter((field) => !DESCRIPTIVE_FIELDS.has(field)),
};

/**
 * The connections an applied change set wrote to this Agent that are new to
 * it or now reach elsewhere or sign in differently, with what each needs
 * before it works: a new keyed connection its key, a new signed-in one its
 * sign-in, and the rest a test.
 */
function approvedConnectionChanges(
  proposal: ManagementChangeSetProposalRecord,
  ours: (agentId: string) => boolean,
): Array<{ agentId: string; connectionId: string; connector: string; mcp: boolean; next: ApprovalConnectionNext }> {
  if (proposal.status !== 'completed') return [];
  return proposal.operations.flatMap((operation) => {
    if (operation.kind !== 'update_agent' || !ours(operation.agentId)) return [];
    const outcome = proposal.result?.outcomes.find(({ itemId }) => itemId === operation.itemId);
    const change = proposal.preview.changes.find(({ itemId }) => itemId === operation.itemId);
    if (outcome?.disposition !== 'applied') return [];
    return (['apiConnections', 'mcpServers'] as const).flatMap((lane) => {
      const before = recordValue(change?.before)?.[lane];
      if (!Array.isArray(before)) return [];
      return (operation.patch[lane] ?? []).flatMap((connection) => {
        const prior = before.map(recordValue).find((entry) => entry?.id === connection.id);
        const mcp = lane === 'mcpServers';
        // A field the change left out keeps its value, and an API connection without authMode takes a key.
        const reach = (entry: Record<string, unknown>, field: string) =>
          comparable(field === 'authMode' && !mcp ? entry[field] ?? 'credential' : entry[field]);
        if (prior && !REACH_FIELDS[lane].some((field) =>
          field in connection && reach(connection as Record<string, unknown>, field) !== reach(prior, field))) {
          return [];
        }
        const next: ApprovalConnectionNext = prior
          ? { kind: 'test' }
          : connection.authMode === 'oauth'
            ? { kind: 'sign_in' }
            : mcp && connection.authMode === 'none'
              ? { kind: 'test' }
              : { kind: 'key' };
        return [{ agentId: operation.agentId, connectionId: connection.id, connector: connection.displayName, mcp, next }];
      });
    });
  });
}

/** A value as a change compares it: unset and empty alike, and lists in any order. */
function comparable(value: unknown): string {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
    return 'null';
  }
  if (Array.isArray(value)) return JSON.stringify(value.map(comparable).sort());
  if (typeof value === 'object') {
    return JSON.stringify(Object.keys(value).sort().map((key) => [key, comparable((value as Record<string, unknown>)[key])]));
  }
  return JSON.stringify(value);
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
