import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { RoutineDestination } from './types.ts';

const OPAQUE_ROUTINE_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function createRoutineId(): string {
  return `routine_${randomUUID().replaceAll('-', '')}`;
}

/** The store gives no schedule such an ID and no trigger any other, so a reference alone says which it is for. */
export const EVENT_TRIGGER_ID = 'trigger_';
export const isEventTriggerId = (routineId: string) => routineId.startsWith(EVENT_TRIGGER_ID);

export function createRoutineRunId(): string {
  return `rrun_${randomUUID().replaceAll('-', '')}`;
}

export function createConfirmationId(): string {
  return `rconfirm_${randomUUID().replaceAll('-', '')}`;
}

export function createConfirmationToken(): string {
  return randomBytes(32).toString('base64url');
}

export function scheduleActionId(turnJobId: string, actionFingerprint: string): string {
  return `rsaction_${hashRoutineValue(
    `routine-schedule-action-v1\0${turnJobId}\0${actionFingerprint}`,
  ).slice(0, 32)}`;
}

export function hashRoutineValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function routineDestinationBindingDigest(
  routineId: string,
  workspaceId: string,
  destination: Extract<RoutineDestination, { kind: 'direct_thread' }>,
): string {
  return hashRoutineValue([
    'routine-destination-v1',
    routineId,
    workspaceId,
    destination.kind,
    destination.conversationId,
    destination.threadTs,
    destination.ownerMembershipId,
  ].join('\0'));
}

export function scheduledOccurrenceKey(routineId: string, scheduledFor: number): string {
  return hashRoutineValue(`routine-slot\0${routineId}\0${scheduledFor}`);
}

export function runNowOccurrenceKey(routineId: string, nonce: string): string {
  return hashRoutineValue(`routine-run-now\0${routineId}\0${nonce}`);
}

const DAILY_LIMIT_NOTICE = 'daily_limit_';

/**
 * The daily-limit notice reserved with a run's start. It is about its
 * trigger's day, so it never shares the run's own notice record: either could
 * then hide the other.
 */
export function dailyLimitNoticeId(runId: string): string {
  return `${DAILY_LIMIT_NOTICE}${runId}`;
}

/** The run a pause notice's record names, whichever kind it is. */
export function noticeRunId(noticeId: string): string {
  return noticeId.startsWith(DAILY_LIMIT_NOTICE) ? noticeId.slice(DAILY_LIMIT_NOTICE.length) : noticeId;
}

export function routineAuditId(idempotencyKey: string): string {
  return `audit_${hashRoutineValue(idempotencyKey).slice(0, 32)}`;
}

export function isOpaqueRoutineId(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_ROUTINE_ID.test(value);
}

/** The routine one schedule of one start of a recipe's schedules becomes (recipe-store.ts). Stores derive it; no caller's ID is trusted. */
export function recipeRoutineId(agentId: string, incarnation: string, activationId: string, scheduleKey: string): string {
  return `routine_${hashRoutineValue(`agent-recipe-start:${agentId}:${incarnation}:${activationId}:${scheduleKey}`).slice(0, 32)}`;
}

/** What a staged routine's pending row binds: this routine, in this start, to this Channel. Never a DM digest. */
export function recipeRoutineActivationDigest(
  routineId: string, agentId: string, activationId: string, scheduleKey: string, workspaceId: string, channelId: string,
): string {
  return hashRoutineValue(
    ['routine-recipe-activation-v1', routineId, agentId, activationId, scheduleKey, workspaceId, channelId].join('\0'),
  );
}
