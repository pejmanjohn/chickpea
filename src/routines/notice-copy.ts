/**
 * The words of an occurrence's one notice. Each says what happened in the
 * reader's terms and what, if anything, they can do: a missed run or an
 * unconfirmed post needs nothing and keeps the schedule on; a blocker names
 * the blocker, the action, and what it unlocks; an unconfirmed external
 * change says what to check. Loaded with the notice (routines/delivery.ts).
 */
import { escapeSlackControlCharacters } from '../slack/message-format.ts';
import { CREDITED_BACK_TEXT } from '../usage/run-settlement.ts';
import { formatScheduledTime } from './delivery.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import type { RoutineNoticeKind } from './recovery-types.ts';
import { routinePostCount, type RoutineDefinition, type RoutineRecoveryDelivery, type RoutineFailureClass, type RoutineRun } from './types.ts';

const MISSED = new Set<RoutineFailureClass>([
  'deadline_exceeded', 'slack_rate_limited', 'internal_error', 'workflow_interrupted', 'admission_unknown',
  'delivery_unknown',
]);

const EFFECT_PLACES: Record<string, string> = {
  slack_list: 'to a Slack List or canvas',
  slack_group_dm: 'to a group DM',
  slack_channel: 'creating a Slack channel',
  mcp: 'in a connected MCP server',
  connector: 'in a connected app',
};

export function routineNoticeCopy(
  run: RoutineRun,
  routine: RoutineDefinition,
  publicError: string,
): { kind: RoutineNoticeKind; text: string } {
  const notice = scheduleNoticeCopy(run, routine, publicError);
  return run.triggerSource === 'event' ? { ...notice, text: eventNoticeText(notice.kind, run, routine, publicError) } : notice;
}

/** An event trigger's notice, by the kind its schedule's would be. A trigger is changed in Admin, never by asking here. */
function eventNoticeText(kind: RoutineNoticeKind, run: RoutineRun, routine: RoutineDefinition, publicError: string): string {
  const name = escapeSlackControlCharacters(routine.name);
  const started = `The run an event started ${formatScheduledTime(run.scheduledFor, routine.timezone)}`;
  const off = routine.state !== 'active';
  const next = off ? 'I paused the trigger. Resume it in Admin once the cause is fixed.' : 'The trigger stays on.';
  const reason = escapeSlackControlCharacters(publicError);
  switch (kind) {
    case 'uncertain_effect':
      return noticeLines(`⚠️ **${name}** is paused`,
        `${started} stopped after a change I could not confirm. Check whether it went through, then resume the trigger in Admin.`);
    case 'uncertain_delivery':
      return noticeLines(`⚠️ **${name}**`, `${started} finished, but Slack did not confirm its post, so I did not post it again. ${next}`);
    case 'missed':
      if (run.failureClass === 'capacity_limited') return noticeLines(`⚠️ **${name}**`, `${reason} ${next}`);
      return noticeLines(`⚠️ **${name}**`, `${started} could not finish or post in time. ${next}`);
    default:
      return noticeLines(`⚠️ **${name}**${off ? ' is paused' : ''}`, `${started} did not finish: ${reason} ${next}`);
  }
}

/** What no single run's notice says of a trigger: why it paused, or that its events wait. */
export function eventPauseNotice(reason: RoutineRecoveryDelivery['failureClass'], name: string): string {
  const paused = `Chickpea paused the trigger “${escapeSlackControlCharacters(name)}”`;
  switch (reason) {
    case 'event_daily_limit':
      return `The trigger “${escapeSlackControlCharacters(name)}” reached its limit of ${ROUTINE_LIMITS.eventStartsPerTriggerPerDay} runs in a day. ` +
        'New events wait, for up to a day, until earlier runs are a day old. If this keeps happening, choose fewer events for it.';
    case 'consecutive_failures':
      return `${paused} after repeated failures. Fix the cause, then resume it in Admin.`;
    default:
      return `${paused} because a result or a change could not be confirmed. Check whether it went through, then resume it in Admin.`;
  }
}

function scheduleNoticeCopy(
  run: RoutineRun,
  routine: RoutineDefinition,
  publicError: string,
): { kind: RoutineNoticeKind; text: string } {
  const direct = routine.destination.kind === 'direct_thread';
  const name = escapeSlackControlCharacters(routine.name);
  const at = formatScheduledTime(run.scheduledFor, routine.timezone);
  const here = direct ? 'here' : 'in this channel';
  const next = routine.triggerKind === 'once'
    ? `This was a one-time run: ask me ${here} if you still need it.`
    : routine.state !== 'active' ? ''
    : routine.nextRunAt !== null && routine.nextRunAt > run.scheduledFor
      ? `The next run, ${formatScheduledTime(routine.nextRunAt, routine.timezone)}, stays on schedule.`
      : 'The schedule stays on.';
  // The caller adds that the run's usage was credited back; every notice keeps it.
  const credit = publicError.endsWith(CREDITED_BACK_TEXT) ? ` ${CREDITED_BACK_TEXT}` : '';
  const failure = run.failureClass;
  const reported = run.flueAgentSettlement?.outcome === 'completed';
  const bare = credit ? publicError.slice(0, publicError.length - CREDITED_BACK_TEXT.length).trimEnd() : publicError;
  const blocker = failure ? blockerCopy(failure, direct, bare) : undefined;
  // A run with several posts may stop after some went out: running it again would repeat those.
  const sent = run.deliveryPosts?.posted.length ?? 0;
  const lines = (heading: string, body: string) => noticeLines(heading,
    sent ? `${sent} of its ${routinePostCount(run)} posts went out before it stopped. ${body}` : body);
  if (blocker) {
    const state = routine.state === 'disabled' ? 'is turned off' : routine.state === 'paused' ? 'is paused' : 'needs attention';
    return {
      kind: 'blocked',
      text: lines(`⚠️ **${name}** ${state}`,
        `${blocker} ${reported ? `I withheld the report scheduled for ${at}.` : `The run scheduled for ${at} did not post.`}${credit}`),
    };
  }
  if (failure === 'unknown_external_outcome') {
    const effects = run.sideEffects ?? run.flueAgentSettlement?.sideEffects;
    const places = [...new Set((effects?.uncertainCategories ?? effects?.categories ?? [])
      .map((category) => EFFECT_PLACES[category] ?? 'in a connected tool'))];
    return {
      kind: 'uncertain_effect',
      text: lines(`⚠️ **${name}** is paused`,
        `The run scheduled for ${at} stopped after a change ${places.length ? places.join(' and ') : 'in a connected tool'} that I could not confirm. ` +
        `Check whether that change went through, then ask me ${here} to resume the schedule. Pausing keeps the next run from repeating it.${credit}`),
    };
  }
  if (failure === 'delivery_unknown' && reported) {
    // After a retry, posting once more could repeat a post Slack took without saying so.
    const unconfirmed = (run.deliveryAttempts ?? 0) > 1
      ? 'Slack did not confirm that it was posted. I stopped retrying so you do not get a duplicate.'
      : 'Slack did not confirm that it was posted, so I did not post it again.';
    return {
      kind: 'uncertain_delivery',
      text: lines(`⚠️ **${name}**`,
        `I finished the report scheduled for ${at}, but ${unconfirmed} ` +
        `If you don't see it ${here}, ask me to run it again. ${next}${credit}`),
    };
  }
  // The task ran out of time while it worked; a run that never started is Chickpea's miss, below.
  if (failure === 'deadline_exceeded' && run.flueAgentSettlement && !reported) {
    return {
      kind: 'missed',
      text: lines(`⚠️ **${name}**`,
        `The run scheduled for ${at} timed out before it finished. If this keeps happening, try shortening the task or narrowing what it covers. ${next}${credit}`),
    };
  }
  if (failure === 'capacity_limited') {
    return { kind: 'missed', text: lines(`⚠️ **${name}**`, `${escapeSlackControlCharacters(bare)} ${next}${credit}`) };
  }
  if (failure && MISSED.has(failure)) {
    return {
      kind: 'missed',
      text: lines(`⚠️ **${name}**`, reported
        ? `I finished the report scheduled for ${at}, but couldn't deliver it in time. Nothing is needed from you. ${next}${credit}`
        : `The run scheduled for ${at} could not be delivered. Nothing is needed from you. ${next}${credit}`),
    };
  }
  const paused = routine.state === 'paused' ? pausedCopy(routine.pausedReason, here) : next;
  return {
    kind: 'task_failed',
    text: lines(`⚠️ **${name}**`, `The run scheduled for ${at} didn't finish: ${escapeSlackControlCharacters(publicError)} ${paused}`),
  };
}

/** A blocker the reader can clear, the action that clears it, and what that unlocks. */
function blockerCopy(failure: RoutineFailureClass, direct: boolean, publicError: string): string | undefined {
  const resume = direct ? 'then ask me here to resume it so it posts again.' : 'then resume the schedule so it posts again.';
  switch (failure) {
    case 'creator_ineligible':
      return direct
        ? `Its owner can no longer use this Agent. Once they can, ${resume}`
        : `It runs as a member who left this channel or can no longer use Chickpea. Have a channel member take it over, or ask that member to rejoin, ${resume}`;
    case 'channel_ineligible':
      return direct
        ? 'This DM can no longer receive it. Ask me here to list your schedules and set it up again.'
        : `I can no longer post in this channel: it was archived, or I was removed. Add me back to the channel, ${resume}`;
    case 'access_denied':
      return direct
        ? `Your access to this Agent changed while the report was running. Once it is restored, ${resume}`
        : `This channel's sharing or settings changed while the report was running, so the schedule's access no longer matches. Review the change, ${resume}`;
    case 'assignment_missing':
      return `This Agent is no longer turned on ${direct ? 'for this DM' : 'in this channel'}. Turn it back on in Admin, ${resume}`;
    case 'credential_unavailable':
      return `${escapeSlackControlCharacters(publicError)} Reconnect it in Admin, ${resume}`;
    case 'channel_destination_unavailable':
      return `I couldn't post in this channel. Restore my access to it, ${resume}`;
    case 'direct_thread_unavailable':
      return 'The original thread can no longer receive replies. Ask me here to list your private schedules.';
    default:
      return undefined;
  }
}

/** Why the schedule is paused, as its pause recorded it. */
function pausedCopy(reason: string | null | undefined, here: string): string {
  switch (reason) {
    case 'consecutive_failures':
      return `After three failed runs in a row, I paused the schedule. Ask me ${here} to resume it once the cause is fixed.`;
    case 'unknown_external_outcome':
    case 'delivery_unknown':
      return `I paused the schedule because a change it made could not be confirmed. Check whether it went through, then ask me ${here} to resume it.`;
    case 'credential_unavailable':
    case 'creator_ineligible':
    case 'channel_ineligible':
    case 'assignment_missing':
    case 'access_denied':
    case 'channel_destination_unavailable':
    case 'direct_thread_unavailable':
      return `I paused the schedule until its access is restored. Reconnect or restore it, then ask me ${here} to resume it.`;
    default:
      return 'This schedule is paused.';
  }
}

function noticeLines(header: string, body: string): string {
  return [header, '', body.trim().replace(/\s+$/, '')].join('\n');
}
