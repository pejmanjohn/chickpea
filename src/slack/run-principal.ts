import type { DeliveredMessage } from '@flue/runtime';

import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { getSettingsStore, type PlatformEnv } from '../config/state-backend.ts';
import {
  parseSlackManagementSignal,
  type ScheduledSlackManagementSignal,
  type SlackManagementIdentity,
  type SlackManagementSignal,
} from '../management/slack-tools.ts';
import {
  ROUTINE_SCHEDULE_SIGNAL_TYPE,
  parseRoutineSpeaker,
  routineOccurrenceRunKey,
  routineSpeakerSettingKey,
  scheduleSignalMessageTsFromAttribute,
} from '../routines/schedule-signal.ts';
import { storedRunSpeaker } from './agent-apps/index.ts';
import { parseAdmittedSlackListIds } from './lists/admission.ts';
import { parseNamedPeople, peopleNamedInRequest } from './requested-conversations/people.ts';
import type { SlackSpeaker } from './speaker.ts';

/**
 * Who a Slack-facing run acts for, and where. A live message names its
 * requester; a scheduled occurrence acts as its runs-as member in its saved
 * destination. Either way the host wrote every field: nothing here comes
 * from the model.
 */
export type SlackRunPrincipal = SlackMessagePrincipal | SlackSchedulePrincipal;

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

export type SlackRunOrigin = SlackRunPrincipal['origin'];

const SLACK_TS = /^\d{1,12}\.\d{1,6}$/;
/** Bounded like a live signal's attributes. */
const bounded = (value: string | undefined, max: number) =>
  value !== undefined && value.length > 0 && value.length <= max ? value : undefined;
/** A schedule signal never names these; one that does is not the host's. */
const SCHEDULE_RESERVED_ATTRIBUTES = ['agentId', 'publicDocRead', 'turnJobId'] as const;

/**
 * The principal of the delivery this render answers, or undefined when it
 * has none: no live message, a file-delivery check, an occurrence admitted
 * before the host sent its principal, or a legacy routine with no runs-as
 * member.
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
  return {
    origin: 'schedule',
    agentId: principal.agentId,
    workspaceId: principal.workspaceId,
    channelId: principal.channelId,
    threadTs: principal.thread ?? '',
    conversationKind: principal.conversationKind,
    slackUserId: principal.slackUserId,
  } satisfies ScheduledSlackManagementSignal;
}

/** What a run's speaker is read from: a live turn's key, or a scheduled occurrence's key and envelope speaker. */
export type SlackRunSpeakerSource =
  | Pick<SlackMessagePrincipal, 'origin' | 'runKey'>
  | Pick<SlackSchedulePrincipal, 'origin' | 'runKey' | 'speaker'>;

/** A live turn's speaker source, for a run that knows only its turn job. */
export function turnSpeakerSource(turnJobId: string): SlackRunSpeakerSource {
  return { origin: 'message', runKey: turnJobId };
}

/**
 * The bot a run speaks as: the speaker a live turn's admission stored, or
 * the one a scheduled occurrence's current runtime access chose. A later
 * attempt whose access chose another bot records it under the run key, and
 * that wins over the envelope's. A failed or malformed read throws: the
 * caller must not guess the bot. `storedSpeaker` reads a live turn's where
 * the state store is local.
 */
export async function runSpeaker(
  env: PlatformEnv | undefined,
  run: SlackRunSpeakerSource,
  storedSpeaker: (runKey: string) => Promise<SlackSpeaker | undefined> = (runKey) => storedRunSpeaker(env, runKey),
): Promise<SlackSpeaker | undefined> {
  if (run.origin === 'message') return storedSpeaker(run.runKey);
  const current = await getSettingsStore(env).getSetting(routineSpeakerSettingKey(run.runKey));
  return current === undefined ? run.speaker : parseRoutineSpeaker(current);
}
