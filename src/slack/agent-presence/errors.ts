import { NamedError } from '../../core-error.ts';
import type { CustomAgentConfig } from '../../config/types.ts';
import { SlackTransportError } from '../transport/types.ts';
import {
  alternativeAgentHandles,
  handlesOtherAgentsHoldInSlack,
  handlesOtherAgentsStore,
  normalizeAgentHandle,
} from './handles.ts';

export type AgentPresenceErrorCode =
  | 'paid_plan_required'
  | 'user_group_policy_denied'
  | 'two_factor_required'
  | 'handle_collision'
  | 'name_collision'
  | 'invalid_handle'
  | 'channel_membership_required'
  | 'private_channel_invite_required'
  | 'rate_limited'
  | 'user_group_create_ambiguous'
  | 'slack_reconnect_required'
  | 'slack_unavailable'
  | 'slack_operation_failed'
  | 'agent_off';

/**
 * What a person reads when a change of this kind did not apply, for replies
 * that name no Agent: a sentence for every code, so a code never reaches them.
 */
export const AGENT_PRESENCE_ISSUES: Readonly<Record<AgentPresenceErrorCode, string>> = {
  paid_plan_required: 'Slack user groups require a paid Slack plan.',
  user_group_policy_denied: 'Slack blocked Chickpea from creating or editing the Agent’s handle.',
  two_factor_required: 'Slack requires two-factor authentication before the Agent’s handle can be changed.',
  handle_collision: 'That Slack handle is already in use.',
  name_collision: 'A Slack user group already has the Agent’s name. Retry in Chickpea picks a free one.',
  invalid_handle: 'Slack rejected the Agent’s handle.',
  channel_membership_required: 'Join the Slack Channel before adding the Agent to it.',
  private_channel_invite_required: 'Invite Chickpea to the private Channel, then try again.',
  rate_limited: 'Slack is limiting changes to Agent handles. Try again in a moment.',
  user_group_create_ambiguous: 'Chickpea couldn’t tell whether Slack made the Agent’s handle. Open the Agent in Chickpea to finish it.',
  slack_reconnect_required: 'Chickpea needs Slack reconnected before it can change Agent handles.',
  slack_unavailable: 'Slack couldn’t be reached. Try again in a moment.',
  slack_operation_failed: 'Slack couldn’t finish the change.',
  agent_off: 'The Agent is off. Turn it on first, then try again.',
};

export class AgentPresenceError extends NamedError {
  constructor(
    readonly code: AgentPresenceErrorCode,
    message: string,
    readonly options: {
      retryable?: boolean;
      suggestions?: string[];
      slackCode?: string;
    } = {},
  ) {
    super(message);
  }

  get retryable(): boolean { return this.options.retryable ?? false; }
  get suggestions(): string[] { return this.options.suggestions ?? []; }
  get slackCode(): string | undefined { return this.options.slackCode; }
}

/** Adding an Agent to a Channel never turns it on; that stays the person's own step. */
export function agentOffMessage(agent: Pick<CustomAgentConfig, 'name'>): string {
  return `${agent.name} is off. Turn it on first, then add it to the Channel.`;
}

/**
 * Restoring takes an Agent's handle back in Slack, so it is refused while
 * another Agent in Slack holds it. An archived Agent cannot be renamed, so
 * the refusal says what to do instead.
 */
export function restoreHandleRefusal(
  agents: readonly CustomAgentConfig[],
  agent: CustomAgentConfig,
): AgentPresenceError | undefined {
  const handle = agent.slackPresence?.normalizedHandle;
  if (!handle || !handlesOtherAgentsHoldInSlack(agents, agent.id).has(handle)) return undefined;
  return new AgentPresenceError(
    'handle_collision',
    `Another Agent in Slack uses @${handle}. Rename or archive that Agent, then restore this one.`,
    { suggestions: alternativeAgentHandles(handle, new Set([handle, ...handlesOtherAgentsStore(agents, agent.id)])) },
  );
}

export function agentOffError(agent: Pick<CustomAgentConfig, 'name'>): AgentPresenceError {
  return new AgentPresenceError('agent_off', agentOffMessage(agent));
}

/**
 * Adding an Agent not in Slack yet to a Channel keeps the Channel waiting for
 * it: the Agent joins once an Owner adds it to Slack. Its bot is never brought
 * into a private Channel, so there it answers through Chickpea until someone
 * in the Channel adds it. `channel` names the Channel as the reader sees it:
 * `#support`, or `this channel` inside it.
 */
export function joinsOnceInSlackMessage(
  agent: Pick<CustomAgentConfig, 'name'>,
  channel: string,
  channelIsPrivate: boolean,
): string {
  return channelIsPrivate
    ? `Once a workspace Owner adds ${agent.name} to Slack, it answers in ${channel} through Chickpea until someone in the channel adds it.`
    : `${agent.name} joins ${channel} once a workspace Owner adds it to Slack.`;
}

const PAID_PLAN_ERRORS = new Set([
  'paid_teams_only',
  'paid_team_only',
  'feature_not_enabled',
]);
const POLICY_ERRORS = new Set([
  'permission_denied',
  'not_allowed',
  'restricted_action',
]);
const TWO_FACTOR_ERRORS = new Set([
  'two_factor_setup_required',
  'two_factor_required',
]);
const HANDLE_COLLISION_ERRORS = new Set([
  'handle_already_exists',
  'already_exists',
]);
const INVALID_HANDLE_ERRORS = new Set([
  'invalid_handle',
  'invalid_name',
  'invalid_arguments',
]);
const RECONNECT_ERRORS = new Set([
  'binding_mismatch',
  'binding_reconnect_required',
  'gateway_binding_missing',
  'gateway_binding_mismatch',
  'gateway_not_connected',
]);

export function classifyAgentPresenceError(error: unknown): AgentPresenceError {
  if (error instanceof AgentPresenceError) return error;
  if (!(error instanceof SlackTransportError)) {
    return new AgentPresenceError(
      'slack_unavailable',
      'Slack could not be reached. The Agent is saved; retry when Slack is available.',
      { retryable: true },
    );
  }
  const common = { slackCode: error.code };
  if (RECONNECT_ERRORS.has(error.code)) {
    return new AgentPresenceError(
      'slack_reconnect_required',
      'Chickpea no longer has a valid Slack authorization for this workspace.',
      common,
    );
  }
  if (PAID_PLAN_ERRORS.has(error.code)) {
    return new AgentPresenceError(
      'paid_plan_required',
      'Slack user groups require a paid Slack plan.',
      common,
    );
  }
  if (POLICY_ERRORS.has(error.code)) {
    return new AgentPresenceError(
      'user_group_policy_denied',
      'Slack blocked Chickpea from creating or editing the Agent handle.',
      common,
    );
  }
  if (TWO_FACTOR_ERRORS.has(error.code)) {
    return new AgentPresenceError(
      'two_factor_required',
      'Slack requires two-factor authentication before this Agent handle can be managed.',
      common,
    );
  }
  if (error.code === 'name_already_exists') {
    return new AgentPresenceError(
      'name_collision',
      'A Slack user group already has this Agent’s name. Retry picks a free name for its Slack group.',
      common,
    );
  }
  if (HANDLE_COLLISION_ERRORS.has(error.code)) {
    return new AgentPresenceError(
      'handle_collision',
      'That Slack handle is already in use.',
      common,
    );
  }
  if (INVALID_HANDLE_ERRORS.has(error.code)) {
    return new AgentPresenceError(
      'invalid_handle',
      'Slack rejected the Agent handle.',
      common,
    );
  }
  if (error.code === 'ratelimited') {
    return new AgentPresenceError(
      'rate_limited',
      'Slack is rate limiting Agent-handle changes. Retry in a moment.',
      { ...common, retryable: true },
    );
  }
  return new AgentPresenceError(
    error.retryable ? 'slack_unavailable' : 'slack_operation_failed',
    error.retryable
      ? 'Slack could not complete the Agent-handle change. Retry in a moment.'
      : 'Slack could not complete the Agent-handle change.',
    { ...common, retryable: error.retryable },
  );
}

interface AgentPresenceRecovery {
  title: string;
  explanation: string;
  steps: string[];
  actionLabel: 'Retry' | 'Reconnect Slack';
  actionKind?: 'retry' | 'reconnect';
  adminUrl?: string;
  note?: string;
  suggestions?: string[];
}

/** Atlas-quality explanation plus exact remediation instead of reconnect advice. */
export function agentPresenceRecovery(
  error: Pick<AgentPresenceError, 'code' | 'message'> & { suggestions?: string[] },
  agent: Pick<CustomAgentConfig, 'name' | 'slackPresence'>,
): AgentPresenceRecovery {
  const handle = agent.slackPresence?.normalizedHandle ?? normalizeAgentHandle(agent.name);
  const desiredState = agent.slackPresence?.desiredState ?? 'active';
  if (desiredState === 'disabled') {
    return {
      title: `Slack could not finish archiving @${handle}`,
      explanation: 'The Agent is not archived yet because its Slack handle could not be disabled. Retry will finish archiving it, without reactivating the handle. If you chose a replacement default Agent, it is already in place.',
      steps: error.code === 'user_group_policy_denied'
        ? [
            `Ask an authorized Slack Workspace Owner or Admin to deactivate the @${handle} user group: in Slack, open Directories → User Groups, select @${handle}, and deactivate it from its ⋮ menu.`,
            'Come back here and select Retry to finish archiving the Agent.',
          ]
        : ['Resolve the Slack error, then select Retry to finish archiving the Agent.'],
      actionLabel: 'Retry',
      actionKind: 'retry',
    };
  }
  if (error.code === 'paid_plan_required') {
    return {
      title: `Slack won't create @${handle}`,
      explanation: 'Agent handles are Slack user groups, which require a paid Slack plan. The Agent itself is saved.',
      steps: ['Upgrade the Slack workspace to a paid plan.', 'Come back here and select Retry.'],
      actionLabel: 'Retry',
      adminUrl: 'https://slack.com/plans',
    };
  }
  if (error.code === 'user_group_policy_denied') {
    return {
      title: `Slack blocked Chickpea from creating @${handle}`,
      explanation: 'Agent handles are Slack user groups, and new workspaces may allow only Owners and Admins to create them. Reconnecting Slack will not change this permission.',
      steps: [
        'Ask a Slack Workspace Owner or Admin to open Roles & permissions → Account types at slack.com/admin.',
        'Next to “Create and edit user groups,” choose … → Edit permission.',
        'Add Members, then Save.',
        'Come back here and select Retry.',
      ],
      actionLabel: 'Retry',
      adminUrl: 'https://slack.com/admin',
      note: 'On Enterprise Grid, an Org Owner sets the same permission from Organization settings → Roles & permissions.',
    };
  }
  if (error.code === 'two_factor_required') {
    return {
      title: 'Slack requires two-factor authentication',
      explanation: `The Agent is saved, but Slack will not create @${handle} until the acting member completes 2FA.`,
      steps: ['Complete two-factor authentication in Slack.', 'Come back here and select Retry.'],
      actionLabel: 'Retry',
      adminUrl: 'https://slack.com/account/settings',
    };
  }
  if (error.code === 'slack_reconnect_required') {
    return {
      title: 'Reconnect Slack to manage Agent handles',
      explanation: `The Agent is saved, but Chickpea cannot create or update @${handle} until a current Slack Owner or Admin reconnects the workspace.`,
      steps: [
        'Select Reconnect Slack and approve the Chickpea app as a current Slack Workspace Owner or Admin.',
        'Return to this Agent and select Retry.',
      ],
      actionLabel: 'Reconnect Slack',
      actionKind: 'reconnect',
      note: 'The shared app keeps the approving member’s encrypted Slack authorization only for managing Agent user groups.',
    };
  }
  if (error.code === 'handle_collision') {
    const suggestions = error.suggestions?.length
      ? error.suggestions
      : agent.slackPresence?.handleSuggestions ?? [];
    return {
      title: `@${handle} is already in use`,
      explanation: 'Slack handles are shared across the whole workspace, so a person or a Slack user group already uses this one. The Agent is saved.',
      steps: suggestions.length > 0
        ? ['Choose a suggested handle below, or type another one and save.']
        : ['Type another handle and save.'],
      actionLabel: 'Retry',
      ...(suggestions.length > 0 ? { suggestions } : {}),
    };
  }
  if (error.code === 'name_collision') {
    return {
      title: `A Slack user group is already named “${agent.name}”`,
      explanation: 'Press Retry and Chickpea will pick a free name for its Slack group.',
      steps: [],
      actionLabel: 'Retry',
    };
  }
  if (error.code === 'channel_membership_required') {
    return {
      title: 'Join the Channel first',
      explanation: 'You can add an Agent only to Slack Channels you belong to.',
      steps: ['Join the Channel in Slack.', 'Come back here and select Retry.'],
      actionLabel: 'Retry',
    };
  }
  if (error.code === 'private_channel_invite_required') {
    return {
      title: 'Invite Chickpea to this private Channel',
      explanation: `The Agent is saved, but Slack does not let apps join private Channels themselves.`,
      steps: ['In the private Channel, run /invite @Chickpea.', 'Come back here and select Retry.'],
      actionLabel: 'Retry',
    };
  }
  return {
    title: `Slack couldn't finish @${handle}`,
    explanation: `${error.message} The Agent is saved.`,
    steps: ['Check the Slack installation and try again.', 'Select Retry.'],
    actionLabel: 'Retry',
  };
}
