import { errorFacts } from '../observability/error-facts.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import { type SlackSteeringCommand, slackSteeringCommand } from '../slack/interaction-intent.ts';
import { createSlackWebClient } from '../slack/run-turn.ts';
import { wakeNodeTurnRelay } from '../slack/node-turn-relay.ts';
import { agentSlackAddress } from '../slack/agent-app-bots.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import {
  STEERING_REPLY_TEXT,
  type SteeringReplyTarget,
  postSteeringReply,
  readSteeringRunFacts,
  slackCheckInReply,
  steeringReplyTarget,
} from '../slack/steering-replies.ts';
import { turnStopThreadKey } from '../slack/turn-jobs.ts';
import type {
  TurnSteeringDecision,
  TurnSteeringInterception,
  TurnSteeringRequest,
  TurnStopSource,
} from '../slack/turn-job-types.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import { refuseWebConversation } from '../slack/web-conversation-id.ts';

export type SlackSteeringAdmission = Extract<TurnSteeringRequest, { kind: 'stop' | 'check_in' }>;

/** A stop or check-in decided at admission, as one content-free token. */
function logSteeringAdmission(
  outcome: 'stopped' | 'check_in' | 'stop_refused' | 'check_in_refused' | 'ended' | 'unsettled',
  source?: TurnStopSource,
  detail?: { created: boolean },
): void {
  console.info('[chickpea] steering.admission', {
    outcome,
    ...(source === 'button' ? { source } : {}),
    ...detail,
  });
}

/**
 * A typed stop or check-in for one thread (KTD1). A stop's cutoff is the
 * typed message's own timestamp, and its stopper is the sender. `agentId`,
 * when given, is the Agent the sender was checked against (R3).
 */
export function slackSteeringRequest(
  command: SlackSteeringCommand,
  threadKey: string,
  turn: NormalizedSlackTurn,
  agentId?: string,
): SlackSteeringAdmission {
  const bound = agentId ? { agentId } : {};
  return command === 'stop'
    ? {
        kind: 'stop',
        threadKey,
        source: 'typed',
        stopperUserId: turn.userId,
        cutoffTs: turn.messageTs,
        ...bound,
      }
    : { kind: 'check_in', threadKey, ...bound };
}

/** How settleSlackSteering left a stop or check-in; `ended` is as with nothing running. */
type SlackSteeringSettlement = 'settled' | 'refused' | 'ended';

/**
 * Settle a stop or check-in the thread's run took (KTD1). When that run is
 * another Agent's than the one the sender was routed to (the previous
 * owner's, after a handoff), only a sender who may use that Agent here
 * steers it (R3): the request is decided again bound to that Agent, so a
 * handoff mid-run does not hide the running turn from them. Anyone else's
 * stop is refused privately, and their check-in gets no answer, since what
 * it would tell is that Agent's run's (R11). A run that ended meanwhile
 * leaves nothing to steer (`ended`). One still moving on to other Agents
 * after two decisions is refused the same way, fail closed (`unsettled`).
 * The message's claims are held already; a failure gives them back and
 * rethrows, so a redelivery decides it again.
 */
export async function settleSlackSteering(input: {
  decision: TurnSteeringInterception;
  request: SlackSteeringAdmission;
  keys: readonly [string, string];
  mayUse(agentId: string): Promise<boolean>;
  turn: NormalizedSlackTurn;
  state: SlackStateStore;
  client: ReturnType<typeof createSlackWebClient>;
  platformEnv: PlatformEnv | undefined;
  source?: TurnStopSource;
}): Promise<SlackSteeringSettlement> {
  let decision: TurnSteeringDecision = input.decision;
  try {
    // Twice at most: the thread's run may move on to yet another Agent's.
    for (let round = 0; decision.outcome === 'other_agent'; round += 1) {
      if (round === 2 || !input.state.steerTurn) {
        logSteeringAdmission('unsettled', input.source);
        break;
      }
      if (!(await input.mayUse(decision.agentId))) break;
      decision = await input.state.steerTurn({ ...input.request, agentId: decision.agentId });
    }
  } catch (err) {
    await releaseSteeringMessage(input.state, ...input.keys);
    throw err;
  }
  if (decision.outcome === 'other_agent') {
    if (input.request.kind === 'stop') {
      await tellIneligibleStopper(input.client, steeringReplyTarget(input.turn), input.source ?? 'typed');
    } else {
      logSteeringAdmission('check_in_refused');
    }
    return 'refused';
  }
  // A stop bound to an app's bot is settled by its caller; none reaches here.
  if (decision.outcome === 'enqueue' || decision.outcome === 'other_speaker') {
    logSteeringAdmission('ended', input.source);
    return 'ended';
  }
  await answerSlackSteering({
    decision,
    turn: input.turn,
    state: input.state,
    client: input.client,
    platformEnv: input.platformEnv,
    ...(input.source ? { source: input.source } : {}),
  });
  return 'settled';
}

/**
 * Act on a stop or check-in the thread's run took. A stop is recorded and
 * already offered to its runner; the stopped ending posts its note. A
 * check-in reads the run's facts without touching the run and answers only
 * the asker (R9-R11). Nothing here is retried: the claims already make a
 * Slack retry a duplicate.
 */
async function answerSlackSteering(input: {
  decision: Extract<TurnSteeringDecision, { outcome: 'stopped' | 'check_in' }>;
  turn: NormalizedSlackTurn;
  state: SlackStateStore;
  client: ReturnType<typeof createSlackWebClient>;
  platformEnv: PlatformEnv | undefined;
  target?: SteeringReplyTarget;
  /** Slack's Stop button rather than a typed message. */
  source?: TurnStopSource;
}): Promise<void> {
  const { decision } = input;
  logSteeringAdmission(
    decision.outcome,
    input.source,
    decision.outcome === 'stopped' ? { created: decision.stop.created } : undefined,
  );
  if (decision.outcome === 'stopped') {
    // Node has no state store alarm: its relay delivers the new stop in this
    // process, beside the run it stops (KTD16). Never awaited, and never
    // rejects; on Cloudflare the state store delivered it already.
    if (decision.stop.created) void wakeNodeTurnRelay(input.platformEnv);
    return;
  }
  const facts = await readSteeringRunFacts(decision.run, {
    state: input.state,
    env: input.platformEnv as Record<string, unknown> | undefined,
  });
  await replyToSteering(
    input.client,
    input.target ?? steeringReplyTarget(input.turn),
    slackCheckInReply({ facts, dispatched: decision.run.dispatched }),
  );
}

/**
 * Claim a steering message's event and message keys, as ordinary admission
 * does (a Stop press claims its event and the press itself).
 */
export async function claimSteeringMessage(
  state: SlackStateStore,
  evtKey: string,
  msgKey: string,
): Promise<boolean> {
  if (!(await state.claim(evtKey))) return false;
  if (await state.claim(msgKey)) return true;
  await state.release(evtKey);
  return false;
}

/** Give a steering message's claims back, so a redelivery decides it again. */
export async function releaseSteeringMessage(
  state: SlackStateStore,
  evtKey: string,
  msgKey: string,
): Promise<void> {
  await state.release(evtKey);
  await state.release(msgKey);
}

async function replyToSteering(
  client: ReturnType<typeof createSlackWebClient>,
  target: SteeringReplyTarget,
  text: string,
): Promise<void> {
  try {
    await postSteeringReply(client, target, text);
  } catch (err) {
    console.warn('[chickpea] steering reply failed:', errorFacts(err));
  }
}

/**
 * A stop or check-in typed at the top of a DM means the sender's single
 * running DM thread (KTD1); with none or several, the sender gets a hint in
 * a reply to their message. It is never queued as a turn.
 */
export async function steerTopLevelDirectMessage(input: {
  command: SlackSteeringCommand;
  turn: NormalizedSlackTurn;
  evtKey: string;
  msgKey: string;
  state: SlackStateStore;
  client: ReturnType<typeof createSlackWebClient>;
  platformEnv: PlatformEnv | undefined;
}): Promise<void> {
  const { turn, state } = input;
  refuseWebConversation(turn.channelId, 'Top-level DM steering');
  if (!(await claimSteeringMessage(state, input.evtKey, input.msgKey))) return;
  const target = steeringReplyTarget(turn);
  let decision: Extract<TurnSteeringDecision, { outcome: 'stopped' | 'check_in' }> | undefined;
  let running: string[];
  try {
    running = await state.runningDirectThreads?.({
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      requesterUserId: turn.userId,
    }) ?? [];
    if (running.length === 1) {
      const steered = await state.steerTurn?.(
        slackSteeringRequest(input.command, running[0]!, turn),
      );
      // Unbound (no Agent): the sender's own run in their DM.
      if (steered?.outcome === 'stopped' || steered?.outcome === 'check_in') decision = steered;
    }
  } catch (err) {
    // Free the claims so a redelivery decides it again; a recorded stop is
    // idempotent, so deciding twice records one stop.
    await releaseSteeringMessage(state, input.evtKey, input.msgKey);
    throw err;
  }
  if (decision) {
    await answerSlackSteering({
      decision,
      turn,
      state,
      client: input.client,
      platformEnv: input.platformEnv,
      target,
    });
    return;
  }
  // Several running threads, or none (the one just finished).
  await replyToSteering(
    input.client,
    target,
    running.length > 1
      ? STEERING_REPLY_TEXT.directSeveralRunning
      : STEERING_REPLY_TEXT.directNoneRunning,
  );
}

/**
 * R3: a stop typed by someone who may not use the thread's Agent leaves its
 * run alone, and only they are told. True when the stop was answered here;
 * false leaves the message to today's routing feedback (no run in progress,
 * not a stop, or the store could not say).
 */
export async function refuseIneligibleSlackStop(input: {
  turn: NormalizedSlackTurn;
  evtKey: string;
  msgKey: string;
  state: SlackStateStore;
  config: AppStores['config'];
  client: ReturnType<typeof createSlackWebClient>;
  botUserId: string;
  runtimeContract: ResolvedAssignment['runtimeContract'];
}): Promise<boolean> {
  const { turn, state } = input;
  try {
    const route = await input.config.getAgentThreadRoute(
      turn.workspaceId,
      turn.channelId,
      turn.threadTs,
    );
    const agent = route
      ? await input.config.getAgent(route.agentId).catch(() => undefined)
      : undefined;
    const command = slackSteeringCommand(turn.text, {
      botUserId: input.botUserId,
      ...agentSlackAddress(agent),
    });
    if (command !== 'stop') return false;
  } catch {
    return false;
  }
  const refusal = await refuseSlackStop({
    threadKey: turnStopThreadKey(
      turn,
      input.runtimeContract ? { runtimeContract: input.runtimeContract } : {},
    ),
    keys: [input.evtKey, input.msgKey],
    target: steeringReplyTarget(turn),
    state,
    client: input.client,
    source: 'typed',
  });
  return refusal !== 'idle';
}

/**
 * R3 for a typed stop and the Stop button alike: a stop from someone who may
 * not use the thread's Agent leaves its run alone, and only they are told,
 * once per stop (its claim keys). `idle` when nothing runs in the thread, or
 * the store could not say: there is no run to refuse.
 */
export async function refuseSlackStop(input: {
  threadKey: string;
  keys: readonly [string, string];
  target: SteeringReplyTarget;
  state: SlackStateStore;
  client: ReturnType<typeof createSlackWebClient>;
  source: TurnStopSource;
}): Promise<'refused' | 'duplicate' | 'idle'> {
  try {
    const decision = await input.state.steerTurn?.({ kind: 'message', threadKey: input.threadKey });
    if (decision?.outcome !== 'enqueue' || !decision.undelivered) return 'idle';
  } catch {
    return 'idle';
  }
  if (!(await claimSteeringMessage(input.state, ...input.keys))) return 'duplicate';
  await tellIneligibleStopper(input.client, input.target, input.source);
  return 'refused';
}

/** The private R3 note to someone whose stop was refused (its claims held). */
async function tellIneligibleStopper(
  client: ReturnType<typeof createSlackWebClient>,
  target: SteeringReplyTarget,
  source: TurnStopSource,
): Promise<void> {
  logSteeringAdmission('stop_refused', source);
  await replyToSteering(client, target, STEERING_REPLY_TEXT.ineligibleStop);
}
