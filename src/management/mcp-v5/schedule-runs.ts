import type { z } from 'zod';

import type { RoutineReportDateDelivery } from '../../routines/day-post-types.ts';
import { routineReportDate, routineReportDay } from '../../routines/report-date.ts';
import type { RoutineDefinition, RoutineRun } from '../../routines/types.ts';
import type { RunHistorySources } from '../run-history-sources.ts';
import { fail } from './conventions.ts';
import { scheduleWhere, type FiveZeroDeps } from './reads.ts';
import { runHandles, slackUrl } from './run-history.ts';
import {
  SCHEDULE_RUNS_PAGE,
  type listScheduleRunsInput,
  type listScheduleRunsOutput,
} from './schedule-runs-schemas.ts';
import { readSchedule } from './writes.ts';

/**
 * list_schedule_runs: what one schedule's own runs did, newest first. It
 * reads only a schedule list_schedules shows the caller, so another
 * person's direct-message schedule is not_found, as an unknown one is.
 */

type Input = z.output<typeof listScheduleRunsInput>;
type Output = z.output<typeof listScheduleRunsOutput>;
type Receipt = Output['runs'][number];
type Day = ReturnType<typeof routineReportDay>;

/** One report date's posts. */
interface DayPosts {
  /** Its results as routines/day-post-store.ts lists them, in run order. */
  results: readonly RoutineReportDateDelivery[];
  /** The post each delivered result replied under; undefined for a top-level post. */
  threads: ReadonlyMap<string, string | undefined>;
}

const HOUR_MS = 60 * 60 * 1_000;

export async function listScheduleRuns(deps: FiveZeroDeps, input: Input): Promise<Output> {
  const context = await deps.context();
  const { snapshot, schedule } = await readSchedule(deps, context, input.scheduleId);
  const history = await deps.service.runHistory(context);
  if (!history) fail('temporarily_unavailable', 'Chickpea can\'t read schedule runs on this deployment right now.');
  const store = history.sources.schedules;
  const routine = await store.getRoutine(schedule.id);
  if (!routine || routine.triggerKind === 'event') fail('not_found', 'That schedule is gone, or you can\'t see it.', { nextStep: 'Call list_schedules for the current scheduleIds.' });
  const day = input.reportDate === undefined ? undefined : reportDay(schedule.timezone, input.reportDate);
  const runs = (await store.listRuns({
    routineId: routine.id,
    limit: input.limit ?? SCHEDULE_RUNS_PAGE.default,
    ...(day ? { before: day.to } : {}),
  })).filter((run): run is ScheduleRun => run.triggerSource !== 'event' &&
    (!day || (run.scheduledFor >= day.from && run.scheduledFor < day.to)));
  const [posts, handles] = await Promise.all([
    dayPosts(store, routine, schedule.timezone, runs),
    // A schedule run's usage operation is its own id. Only a run get_agent_run opens for this caller gets a handle.
    runHandles(deps, runs.map(({ id }) => id)).catch(() => undefined),
  ]);
  const label = snapshot.channels.find(({ channelId }) => channelId === schedule.channelId)?.label;
  return {
    schedule: { scheduleId: schedule.id, timezone: schedule.timezone, where: scheduleWhere(schedule, label) },
    runs: runs.map((run) => {
      const reportDate = routineReportDate(schedule.timezone, run.scheduledFor);
      const agentRunId = handles?.get(run.id);
      return { ...receipt(run, reportDate, routine, posts.get(reportDate)), ...(agentRunId ? { agentRunId } : {}) };
    }),
  };
}

/** The local day of `reportDate` in `timezone`. */
function reportDay(timezone: string, reportDate: string): Day {
  const [year, month, date] = reportDate.split('-').map(Number);
  // Noon UTC is on the date from UTC-12 to UTC+12, and on the next date further east.
  let at = Date.UTC(year!, month! - 1, date!, 12);
  if (routineReportDate(timezone, at) > reportDate) at -= 12 * HOUR_MS;
  return routineReportDay(timezone, at);
}

/** The posts of each report date on which a listed run posted or may have. */
async function dayPosts(
  store: RunHistorySources['schedules'],
  routine: RoutineDefinition,
  timezone: string,
  runs: readonly RoutineRun[],
): Promise<ReadonlyMap<string, DayPosts>> {
  const days = new Map<string, Day>();
  for (const run of runs) {
    if (run.deliveryStatus !== 'delivered' && run.deliveryStatus !== 'unknown') continue;
    if (!days.has(routineReportDate(timezone, run.scheduledFor))) {
      const day = routineReportDay(timezone, run.scheduledFor);
      days.set(day.reportDate, day);
    }
  }
  return new Map(await Promise.all([...days.values()].map(async ({ reportDate, from, to }) => {
    const results = await store.listReportDateDeliveries({ routineId: routine.id, channelId: routine.channelId, day: { from, to } });
    return [reportDate, { results, threads: threadsOf(results) }] as const;
  })));
}

/** A schedule's own run. An event trigger's runs are not a schedule's. */
type ScheduleRun = RoutineRun & { triggerSource: Exclude<RoutineRun['triggerSource'], 'event'> };

function receipt(
  run: ScheduleRun,
  reportDate: string,
  routine: RoutineDefinition,
  day: DayPosts | undefined,
): Receipt {
  const result = day?.results.find(({ runId }) => runId === run.id);
  const base = {
    runId: run.id,
    trigger: run.triggerSource,
    scheduledFor: new Date(run.scheduledFor).toISOString(),
    reportDate,
  };
  switch (run.status) {
    case 'queued':
    case 'admitting':
    case 'running':
      return { ...base, outcome: 'running' };
    case 'skipped':
    case 'cancelled':
    case 'superseded':
      return { ...base, outcome: 'skipped', ...problem(run) };
    case 'no_op':
      return { ...base, outcome: 'posted_nothing', why: whyNothing(run) };
  }
  if (result?.deliveryStatus === 'unknown') return { ...base, outcome: 'uncertain', ...problem(run) };
  // A failed run's own post is its notice, never its result.
  if (!result && run.status === 'failed') return { ...base, outcome: 'failed', ...problem(run) };
  const { deliveryChannelId: channelId, deliveryMessageTs: messageTs } = run;
  const dayThread = routine.destination.threadTs ? undefined : day?.threads.get(run.id);
  const threadTs = routine.destination.threadTs ?? dayThread;
  const link = slackUrl(channelId, messageTs, threadTs ?? null);
  return {
    ...base,
    outcome: dayThread ? 'replied_in_thread' : 'posted',
    ...(channelId && messageTs ? {
      post: { channelId, messageTs, ...(threadTs ? { threadTs } : {}), ...(link ? { link } : {}) },
    } : {}),
  };
}

/**
 * Why a run posted nothing. A result that would have replied under the
 * report date's post with what that post already said settled as a result
 * and was recorded no_op (routines/execution.ts); a result the schedule's
 * own change rule held back keeps its change key; the Agent's own no_op
 * has none.
 */
function whyNothing(run: RoutineRun): Receipt['why'] {
  const settled = run.flueAgentSettlement;
  if (settled?.outcome === 'completed' && settled.result.status === 'succeeded') return 'same_as_todays_post';
  return run.changeKeyHash ? 'unchanged' : 'no_op';
}

function problem(run: RoutineRun): { problem?: string } {
  return run.publicError ? { problem: run.publicError } : {};
}

/**
 * The report date's post each of its results replied under, as delivery
 * chose it (routines/day-post.ts): the first in run order of the results
 * posted before it that it may follow, which is any for a run now and its
 * own slot's otherwise. The day's delivery claim lets one post at a time,
 * so Slack's ts says which were posted before it.
 */
function threadsOf(results: readonly RoutineReportDateDelivery[]): ReadonlyMap<string, string | undefined> {
  const posted = results.filter((entry) => entry.deliveryStatus === 'delivered' && entry.deliveryMessageTs);
  return new Map(posted.map((entry) => [entry.runId, posted.find((earlier) =>
    Number(earlier.deliveryMessageTs) < Number(entry.deliveryMessageTs) &&
    (entry.triggerSource === 'run_now' || earlier.scheduledFor === entry.scheduledFor))?.deliveryMessageTs ?? undefined]));
}
