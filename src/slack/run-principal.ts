import type { DeliveredMessage } from '@flue/runtime';

import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { getSettingsStore, type PlatformEnv } from '../config/state-backend.ts';
import {
  parseSlackManagementSignal,
  type PracticeSlackManagementSignal,
  type ScheduledSlackManagementSignal,
  type SlackManagementIdentity,
  type SlackManagementSignal,
} from '../management/slack-tools.ts';
import {
  ROUTINE_SCHEDULE_SIGNAL_TYPE,
  parseRoutineSpeaker,
  routineOccurrenceRunKey,
  routineSpeakerSettingKey,
  scheduleSignalMessageTs,
  scheduleSignalMessageTsFromAttribute,
} from '../routines/schedule-signal.ts';
import { storedRunSpeaker } from './agent-apps/index.ts';
import { parseAdmittedSlackListIds } from './lists/admission.ts';
import { parseNamedPeople, peopleNamedInRequest } from './requested-conversations/people.ts';
import type { SlackSpeaker } from './speaker.ts';

/**
 * Who a Slack-facing run acts for, and where. A live message names its
 * requester; a scheduled occurrence acts as its runs-as member in its saved
 * destination; a practice run acts as its caller, in no Slack conversation.
 * The host wrote every field: nothing here comes from the model.
 */
export type SlackRunPrincipal = SlackMessagePrincipal | SlackSchedulePrincipal | SlackPracticePrincipal;

interface SlackRunPlace {
  agentId: string;
  workspaceId: string;
  channelId: string;
  conversationKind?: 'channel' | 'im' | 'mpim';
  /** The member the run acts for. */
  slackUserId: string;
  /** Keys the run's write ledgers, receipts and per-run state. */
  runKey: string;
  /** The thread the run answers in; undefined when it posts a new message. */
  thread: string | undefined;
  /** Reads of the current conversation stop at this Slack ts. */
  watermark: string;
  admittedListIds?: readonly string[];
  requesterTimezone?: string;
  /**
   * The people the member named, whom a group DM or new channel may include:
   * the @-mentions of a live request they typed, or those a scheduled run's
   * host found they named when they set it up. Undefined when no request of
   * theirs names anyone.
   */
  namedPeople?: readonly string[];
}

export interface SlackMessagePrincipal extends SlackRunPlace {
  origin: 'message';
  signal: SlackManagementSignal;
}

export interface SlackSchedulePrincipal extends SlackRunPlace {
  origin: 'schedule';
  conversationKind: 'channel' | 'im';
  /** The bot the occurrence speaks as, decided by its routine runtime access. */
  speaker: SlackSpeaker;
  /** The due-time stamp the prompt shows as the request's message. No Slack message has it. */
  dueTs: string;
  /** Nobody typed this run's request. */
  startedWithoutPerson: true;
}

/**
 * A practice run: a question from an app its caller connected, answered as
 * their direct message with the Agent would be. Its conversation is the
 * practice run's own, which is no Slack conversation, so DM rules apply and
 * nothing in Slack is current.
 */
export interface SlackPracticePrincipal extends SlackRunPlace {
  origin: 'practice';
  conversationKind: 'im';
  /** The bot the caller's direct message with the Agent speaks as, decided by the host at admission. */
  speaker: SlackSpeaker;
}

export type SlackRunOrigin = SlackRunPrincipal['origin'];

/** What practice admission found about its caller in Slack (test-turn.ts carries it to the run). */
export interface PracticeSlackFacts {
  userId: string;
  admittedListIds?: readonly string[] | undefined;
  /** The Agent's own app's bot, when the caller's direct message with the Agent speaks as it. */
  speakerBotUserId?: string | undefined;
}

/** A test run's principal, or undefined for any other plan. `runKey` names the run. */
export function practicePrincipal(
  plan: RuntimePlanV2,
  facts: PracticeSlackFacts,
  requester: { timezone: string; askedAt: number },
  runKey: string,
): SlackPracticePrincipal | undefined {
  if (plan.conversation.surface !== 'test' || !plan.actorMembershipId) return undefined;
  return {
    origin: 'practice',
    agentId: plan.agentId,
    workspaceId: plan.conversation.workspaceId,
    channelId: plan.conversation.channelId,
    conversationKind: 'im',
    slackUserId: facts.userId,
    runKey,
    thread: undefined,
    watermark: scheduleSignalMessageTs(requester.askedAt),
    ...(facts.admittedListIds?.length ? { admittedListIds: facts.admittedListIds } : {}),
    requesterTimezone: requester.timezone,
    speaker: facts.speakerBotUserId ? { kind: 'own_bot', botUserId: facts.speakerBotUserId } : { kind: 'chickpea_as_agent' },
  };
}

const SLACK_TS = /^\d{1,12}\.\d{1,6}$/;
/** Bounded like a live signal's attributes. */
const bounded = (value: string | undefined, max: number) =>
  value !== undefined && value.length > 0 && value.length <= max ? value : undefined;
/** A schedule signal never names these; one that does is not the host's. */
const SCHEDULE_RESERVED_ATTRIBUTES = ['agentId', 'publicDocRead', 'turnJobId'] as const;

/**
 * The principal of the delivery this render answers, or undefined when it
 * has none: no live message, a file-delivery check itself (its render
 * passes the delivery the check is about), an occurrence admitted before
 * the host sent its principal, or a legacy routine with no runs-as member.
 */
export function resolveSlackRunPrincipal(
  delivery: DeliveredMessage,
  plan: RuntimePlanV2,
): SlackRunPrincipal | undefined {
  const signal = parseSlackManagementSignal(delivery, plan);
  return signal ? messagePrincipal(signal) : schedulePrincipal(delivery, plan);
}

export function messagePrincipal(signal: SlackManagementSignal): SlackMessagePrincipal {
  return {
    origin: 'message',
    signal,
    agentId: signal.agentId,
    workspaceId: signal.workspaceId,
    channelId: signal.channelId,
    ...(signal.conversationKind ? { conversationKind: signal.conversationKind } : {}),
    slackUserId: signal.slackUserId,
    runKey: signal.turnJobId,
    thread: signal.threadTs,
    watermark: signal.messageTs,
    ...(signal.admittedListIds ? { admittedListIds: signal.admittedListIds } : {}),
    ...(signal.requesterTimezone ? { requesterTimezone: signal.requesterTimezone } : {}),
    ...withNamedPeople(peopleNamedInRequest(signal.requesterText, signal.requesterTextSource)),
  };
}

const withNamedPeople = (people: readonly string[] | undefined) => people ? { namedPeople: people } : {};

function schedulePrincipal(delivery: DeliveredMessage, plan: RuntimePlanV2): SlackSchedulePrincipal | undefined {
  if (delivery.kind !== 'signal' || delivery.type !== ROUTINE_SCHEDULE_SIGNAL_TYPE || !delivery.attributes) return undefined;
  const attributes = delivery.attributes;
  if (SCHEDULE_RESERVED_ATTRIBUTES.some((key) => Object.hasOwn(attributes, key))) return undefined;
  // A legacy routine runs as its creator with no membership of record, so it has no principal.
  if (!plan.actorMembershipId || attributes.ownerMembershipId !== plan.actorMembershipId) return undefined;
  if (attributes.workspaceId !== plan.conversation.workspaceId ||
      attributes.conversationId !== plan.conversation.channelId ||
      attributes.ownerAgentId !== plan.agentId) return undefined;
  const conversationKind = attributes.destinationKind === 'direct_thread' ? 'im'
    : attributes.destinationKind === 'channel' ? 'channel' : undefined;
  const savedThread = attributes.threadTs;
  if (savedThread === undefined || (savedThread !== '' && !SLACK_TS.test(savedThread))) return undefined;
  const thread = savedThread || undefined;
  const occurrenceId = bounded(attributes.occurrenceId, 200);
  const slackUserId = bounded(attributes.actorSlackUserId, 256);
  // An occurrence admitted before the host sent its start has no principal.
  const watermark = scheduleSignalMessageTsFromAttribute(attributes.startedAt);
  const dueTs = scheduleSignalMessageTsFromAttribute(attributes.scheduledFor);
  if (!conversationKind || (conversationKind === 'im' && !thread) ||
      !occurrenceId || !slackUserId || !watermark || !dueTs) {
    return undefined;
  }
  const admittedListIds = parseAdmittedSlackListIds(attributes.admittedListIds);
  if (attributes.admittedListIds !== undefined && !admittedListIds) return undefined;
  const botUserId = bounded(attributes.speakerBotUserId, 256);
  if (attributes.speakerBotUserId !== undefined && !botUserId) return undefined;
  const timezone = bounded(attributes.requesterTimezone, 64);
  // Absent when no request the runs-as member authored names anyone.
  const named = attributes.namedPeople === undefined ? undefined : parseNamedPeople(attributes.namedPeople);
  if (attributes.namedPeople !== undefined && !named) return undefined;
  return {
    origin: 'schedule',
    agentId: plan.agentId,
    workspaceId: plan.conversation.workspaceId,
    channelId: plan.conversation.channelId,
    conversationKind,
    slackUserId,
    runKey: routineOccurrenceRunKey(occurrenceId),
    thread,
    watermark,
    ...(admittedListIds ? { admittedListIds } : {}),
    ...(timezone ? { requesterTimezone: timezone } : {}),
    ...withNamedPeople(named),
    speaker: botUserId ? { kind: 'own_bot', botUserId } : { kind: 'chickpea_as_agent' },
    dueTs,
    startedWithoutPerson: true,
  };
}

/** Whom the run's management calls act for. */
export function principalManagementSignal(principal: SlackRunPrincipal): SlackManagementIdentity {
  if (principal.origin === 'message') return principal.signal;
  const { agentId, workspaceId, channelId, slackUserId } = principal;
  if (principal.origin === 'practice') {
    return { origin: 'practice', agentId, workspaceId, channelId, threadTs: '', conversationKind: 'im', slackUserId } satisfies PracticeSlackManagementSignal;
  }
  return {
    origin: 'schedule',
    agentId,
    workspaceId,
    channelId,
    threadTs: principal.thread ?? '',
    conversationKind: principal.conversationKind,
    slackUserId,
  } satisfies ScheduledSlackManagementSignal;
}

/** What a run's speaker is read from: a live turn's key, a scheduled occurrence's key and envelope speaker, or a practice run's speaker. */
export type SlackRunSpeakerSource =
  | Pick<SlackMessagePrincipal, 'origin' | 'runKey'>
  | Pick<SlackSchedulePrincipal, 'origin' | 'runKey' | 'speaker'>
  | Pick<SlackPracticePrincipal, 'origin' | 'runKey' | 'speaker'>;

/** A live turn's speaker source, for a run that knows only its turn job. */
export function turnSpeakerSource(turnJobId: string): SlackRunSpeakerSource {
  return { origin: 'message', runKey: turnJobId };
}

/**
 * The bot a run speaks as: the speaker a live turn's admission stored, the
 * one a scheduled occurrence's current runtime access chose, or the one a
 * practice run's caller's direct message would. A later scheduled attempt
 * whose access chose another bot records it under the run key, and that
 * wins over the envelope's. A failed or malformed read throws: the caller
 * must not guess the bot. `storedSpeaker` reads a live turn's where the
 * state store is local.
 */
export async function runSpeaker(
  env: PlatformEnv | undefined,
  run: SlackRunSpeakerSource,
  storedSpeaker: (runKey: string) => Promise<SlackSpeaker | undefined> = (runKey) => storedRunSpeaker(env, runKey),
): Promise<SlackSpeaker | undefined> {
  if (run.origin === 'message') return storedSpeaker(run.runKey);
  if (run.origin === 'practice') return run.speaker;
  const current = await getSettingsStore(env).getSetting(routineSpeakerSettingKey(run.runKey));
  return current === undefined ? run.speaker : parseRoutineSpeaker(current);
}
