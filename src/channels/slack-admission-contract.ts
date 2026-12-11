import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import type { StateRpcResult, TurnJob } from '../config/state-rpc.ts';
import type { AgentThreadRoute, WorkspaceInstallation } from '../config/types.ts';
import type { PrivateAgentPlacementFacts } from '../slack/agent-access.ts';
import type { ResolvedSlackInstallationCredentials } from '../slack/installation-credentials.ts';
import type { createSlackWebClient } from '../slack/run-turn.ts';
import type { AgentAppBot } from '../slack/agent-app-bots.ts';
import type { SlackTransport } from '../slack/transport/types.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import type { SlackUiAdmission } from '../slack/ui/authorize.ts';
import type { WebBrowserReply, WebChatAuthority, WebChatSend, WebTurnRefusal } from '../web-chat/types.ts';

/** The gateway's execution, unless it names an Agent app or a direct installation's own bot. */
export interface SlackEventExecution {
  transport: SlackTransport;
  client: ReturnType<typeof createSlackWebClient>;
  botUserId: string;
  stores?: AppStores;
  /** The Agent whose own Slack app received this delivery: it runs as that bot on a direct installation. */
  agentApp?: { agentId: string };
  /** A direct installation's own bot, with the credentials its transport was made from. */
  direct?: { credentials: ResolvedSlackInstallationCredentials };
  /** Chickpea's own bot, beside an Agent app's `transport`. */
  installationBot?: SlackTransport;
  /** Where Agents' private-use placements are read when not through `transport` (agentAppPlacementFacts). */
  placementFacts?: PrivateAgentPlacementFacts;
  enqueueTurn?: (job: TurnJob) => Promise<StateRpcResult<null>>;
  /** A durable upstream inbox owns retry when local turn persistence fails. */
  durableIngress?: boolean;
}

export class SlackDurableEnqueueError extends Error {
  override readonly name = 'SlackDurableEnqueueError';
}

/**
 * A turn the host addressed to an Agent: an ask, one of the later Agents a
 * person's message mentioned, or a front-desk takeover. Admitted like a
 * person's message, minus everything only a person's own words may do.
 */
export type SlackHostAddressedAdmission = SlackAgentAskAdmission | SlackFrontDeskAdmission;

/** An ask, or one of the later Agents a person's message mentioned: a guest that never takes the thread. */
export interface SlackAgentAskAdmission {
  kind: 'ask';
  /** Built by the host: from the asking Agent's delivered message, or from the person's. */
  turn: NormalizedSlackTurn;
  targetAgentId: string;
  /** The turn's claim key and job id, when the message and Agent alone do not name it (a setup's wake). */
  messageKey?: string;
  /**
   * In a DM, the host knows whose DM it is: the turn's `dmBotUserId` names an
   * Agent app's, and its absence means Chickpea's. Admission then asks no
   * app's token which DM this is.
   */
  dmKnown?: true;
  /** Called once the turn is durably queued, before anything else can fail. */
  onQueued?(): void;
  /**
   * The queue of the host that admits the ask, when that host runs inside
   * the state store: it must never enqueue through its own stub.
   */
  enqueueTurn?: SlackEventExecution['enqueueTurn'];
  /**
   * The exchange used every ask it may: pause it, once, in the thread.
   * Only an ask can reach the limit.
   */
  onLimitReached?(client: ReturnType<typeof createSlackWebClient>): Promise<void>;
}

/**
 * The front desk's takeover of Chickpea's root DM thread: the person's own
 * message, admitted again for the Agent Chickpea handed it to or the person
 * picked. It takes the thread over, so routing gets its own seed, and the
 * caller learns how admission went: `duplicate` when this message was
 * already handed over, which admits nothing.
 */
export interface SlackFrontDeskAdmission {
  kind: 'takeover';
  turn: NormalizedSlackTurn;
  targetAgentId: string;
  enqueueTurn?: SlackEventExecution['enqueueTurn'];
  outcome: FrontDeskAdmissionOutcome;
}

export type FrontDeskAdmissionOutcome = 'admitted' | 'duplicate' | 'refused' | 'failed';

/** The claim key, and the queued turn's ID, of one Agent's turn on a message another Agent's turn holds. */
export function askMessageKey(channelId: string, messageTs: string, agentId: string): string {
  return `msg:${channelId}:${messageTs}:ask-${agentId}`;
}

/**
 * One normalized turn and the installation it runs on, ready for admission.
 * Slack ingress builds it from a delivery; any other caller builds the turn
 * itself and names its own event.
 */
export interface SlackTurnAdmission {
  turn: NormalizedSlackTurn;
  /** Names the delivery: its claim is `evt:<eventId>`, so one event is admitted once. */
  eventId: string;
  /** The message's files as Slack sent them, for the thread record. */
  files: unknown;
  installation: WorkspaceInstallation;
  stores: AppStores;
  credentials: ResolvedSlackInstallationCredentials;
  /** The bot that heard the turn. Without one nothing is admitted. */
  botUserId: string | undefined;
  /** The installation's other bots that are Chickpea too. */
  siblingBotUserIds: string[];
  appBots: AgentAppBot[];
  threadRoute(channelId: string, threadTs: string): Promise<AgentThreadRoute | undefined>;
  platformEnv: PlatformEnv | undefined;
  execution: SlackEventExecution | undefined;
  /** A click or form answer: admitted with its surface claim, never as typed words. */
  ui: SlackUiAdmission | undefined;
  /** The Agent the host addressed this turn to: a trusted target that replaces mention-based selection. */
  ask: SlackHostAddressedAdmission | undefined;
  /**
   * The Agent of the web conversation the turn's channel id names, read from
   * the web conversation store: the one Agent routing may select there.
   * Without it no turn in a web conversation is admitted.
   */
  webAgentId?: string;
  /** What only an admission into a web conversation carries, and how the store answered it. */
  web?: SlackWebAdmission;
  /** Admit the other Agents the message mentioned. The caller owns that fan-out. */
  admitCoAddressedTurns(queued?: (turnJobId: string) => Promise<boolean>): Promise<void>;
}

export interface SlackWebAdmission {
  /** Whose live conversation the turn's channel id names, read from the web conversation store. */
  conversation?: { agentId: string; membershipId: string };
  /** A person's send, stored with its turn. Absent for a press, a modal submit, a setup wake and a follow-up. */
  send?: WebChatSend;
  /**
   * Decides the chat rule for the turn's person now. True leaves the
   * authority it read in `authority`; false leaves `refusal`. Admission asks
   * before anything reads the turn's text, and again when the store finds the
   * authority changed.
   */
  authorize?: () => Promise<boolean>;
  authority?: WebChatAuthority;
  /**
   * Set when the admission was refused: nothing was claimed, queued or
   * stored. `chat_unavailable`: the person does not pass the chat rule.
   * `unavailable`: Slack or a store could not answer for it.
   */
  refusal?: WebTurnRefusal | 'unavailable' | 'failed';
  /**
   * Set when the send's message is in the conversation by its admission,
   * whether a turn was queued for it or the running turn took it as a stop.
   */
  stored?: true;
  /** The browser step the send's reply was read against, answered by the admission's transaction. */
  browserReply?: WebBrowserReply;
  /** Set when that transaction answered the step. */
  browserAnswered?: true;
  /** Set once admission ends, for a caller that reaches it through an event. */
  outcome?: SlackTurnAdmissionOutcome;
}

/**
 * How admission left a turn. `duplicate`: its claims were held already, by an
 * earlier delivery of the same event or message. `not_admitted`: nothing was
 * queued, whether the turn was ignored, refused, answered at admission (a
 * stop or check-in), or joined to a queued turn.
 */
export type SlackTurnAdmissionOutcome =
  | { kind: 'admitted'; turnJobId: string; runId?: string }
  | { kind: 'duplicate' }
  | { kind: 'not_admitted' };

export const NOT_ADMITTED: SlackTurnAdmissionOutcome = { kind: 'not_admitted' };

export const DUPLICATE: SlackTurnAdmissionOutcome = { kind: 'duplicate' };
