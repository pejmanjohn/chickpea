/**
 * Whether one person may have a schedule post to a conversation, as a
 * schedule's own run decides it (routines/runtime.ts), read before the
 * schedule exists: for the start of a recipe's waiting schedules
 * (docs/design/agent-recipes.md, "Starting schedules"). Imported by Admin's
 * routes only, so it is not on the reply path.
 */
import { logUnavailableFacts, type MemberChannelView, type PrivateAgentPlacementFacts } from './agent-access.ts';
import { SlackTransportError, type SlackChannel } from './transport/types.ts';

/**
 * `shown` only for a Channel of this workspace that is neither archived nor
 * frozen, and that the person is in, unless they configure the workspace:
 * Admin's schedules policy asks no membership of them. A start also needs the
 * bot in the Channel (`botMustBeIn`); choosing a Channel does not, because the
 * Agent joins it afterwards. A DM, a group DM, a conversation of another
 * workspace and a Channel the bot cannot read are `hidden`, never
 * `unavailable`: Slack answered, and the answer is no.
 */
export async function scheduleChannelView(input: {
  workspaceId: string;
  channelId: string;
  slackUserId: string;
  configuresWorkspace: boolean;
  botMustBeIn: boolean;
  transport: PrivateAgentPlacementFacts;
}): Promise<MemberChannelView> {
  const { workspaceId, channelId } = input;
  // A DM's ID begins with D; a Channel's, public or private, with C or G.
  if (!/^[CG][A-Z0-9]+$/.test(channelId)) return 'hidden';
  let channel: SlackChannel;
  try {
    channel = await input.transport.lookupChannel(channelId);
  } catch (error) {
    // Slack answers a bot's look-up of a conversation it cannot read `channel_not_found`.
    if (error instanceof SlackTransportError && (error.code === 'channel_not_found' || error.code === 'not_in_channel')) {
      return 'hidden';
    }
    logUnavailableFacts('placement', error);
    return 'unavailable';
  }
  if (channel.id !== channelId) return 'unavailable';
  // Slack's context_team_id names the workspace the bot's token sees the conversation from, and wins over
  // team_id, as the run's own check reads it (credentials.ts); checked before any role exception.
  const team = channel.contextTeamId ?? channel.teamId;
  if (channel.archived || channel.frozen || channel.mpim || (input.botMustBeIn && !channel.member) ||
      (team !== undefined && team !== workspaceId)) return 'hidden';
  if (input.configuresWorkspace) return 'shown';
  try {
    return (await input.transport.listMemberChannels(input.slackUserId)).has(channelId) ? 'shown' : 'hidden';
  } catch (error) {
    logUnavailableFacts('member-channels', error);
    return 'unavailable';
  }
}
