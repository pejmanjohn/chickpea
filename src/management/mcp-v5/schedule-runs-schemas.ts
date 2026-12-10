import { z } from 'zod';

import { listSchedulesOutput } from './schemas.ts';

/**
 * Input and output of list_schedule_runs. Unlike run history, a
 * post's Channel and Slack timestamps ride along: they are what a caller
 * checks a scheduled post against in Slack.
 */

export const SCHEDULE_RUNS_PAGE = { default: 10, most: 50 } as const;

export const listScheduleRunsInput = z.strictObject({
  scheduleId: z.string().min(1).max(128).describe('A scheduleId from list_schedules.'),
  reportDate: z.iso.date().optional()
    .describe('Only the runs that reported on this date, YYYY-MM-DD in the schedule\'s time zone.'),
  limit: z.number().int().min(1).max(SCHEDULE_RUNS_PAGE.most).optional()
    .describe(`Runs to return, newest first, ${SCHEDULE_RUNS_PAGE.default} by default.`),
});

export const listScheduleRunsOutput = z.strictObject({
  schedule: z.strictObject({
    scheduleId: z.string(),
    timezone: z.string(),
    where: listSchedulesOutput.shape.schedules.element.shape.where,
  }),
  runs: z.array(z.strictObject({
    runId: z.string(),
    agentRunId: z.string().optional()
      .describe('Send it to get_agent_run as runId: how the run ended, what it cost, and the cards and buttons it posted with each press and outcome.'),
    trigger: z.enum(['schedule', 'run_now', 'once'])
      .describe('schedule: on its timing; run_now: run_schedule_now; once: a schedule that runs one time.'),
    scheduledFor: z.string().describe('When it was due, ISO UTC; for a run now, when it was asked for.'),
    reportDate: z.string().describe('The date it reported on: scheduledFor\'s date in the schedule\'s time zone.'),
    outcome: z.enum(['posted', 'replied_in_thread', 'posted_nothing', 'uncertain', 'failed', 'skipped', 'running'])
      .describe('posted: at the top level, or in the schedule\'s own thread. replied_in_thread: in the thread of that ' +
        'report date\'s post. posted_nothing: see why. uncertain: it may have posted, and Slack never confirmed it. ' +
        'failed: it did not post its result. skipped: it never ran. running: not finished yet.'),
    why: z.enum(['no_op', 'unchanged', 'same_as_todays_post']).optional()
      .describe('With posted_nothing. no_op: the Agent found nothing to post. unchanged: the result matched the last ' +
        'post, and the schedule posts only when it changes. same_as_todays_post: a rerun whose result matched that ' +
        'report date\'s latest post.'),
    problem: z.string().optional().describe('What went wrong, in plain words, when it did not post.'),
    post: z.strictObject({
      channelId: z.string(),
      messageTs: z.string(),
      threadTs: z.string().optional()
        .describe('For a reply: the post it replied under, that report date\'s post or the schedule\'s own thread.'),
      link: z.string().optional().describe('Opens the post in Slack.'),
    }).optional().describe('Where it posted, with posted and replied_in_thread.'),
  })).describe('Only the schedule\'s own runs, newest first. A preview or practice run never appears here.'),
});
