import { z } from 'zod';
import { USAGE_OPERATION_STATUSES, type UsageRollupValues } from '../../usage/types.ts';
import { fail } from './conventions.ts';
import { slackDirectory, type FiveZeroDeps } from './reads.ts';
import { zAgentId } from './schemas.ts';

const day = 86_400_000;
const group = z.enum(['agent', 'model', 'provider', 'status', 'work_kind']);
export const usageInput = z.strictObject({
  from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional(),
  groupBy: group.optional(), agentId: zAgentId.optional(),
  provider: z.string().trim().min(1).max(80).optional(), model: z.string().trim().min(1).max(256).optional(),
  status: z.enum(USAGE_OPERATION_STATUSES).optional(), offset: z.number().int().nonnegative().optional(),
});
const counts = z.strictObject({
  operations: z.number(), completed: z.number(), failed: z.number(), incomplete: z.number(),
  tokens: z.number().nullable(), pricedOperations: z.number(), estimatedCost: z.number().nullable(),
});
export const usageOutput = z.strictObject({
  from: z.string(), to: z.string(), groupBy: group, currency: z.string().nullable(), mixedCurrency: z.boolean(),
  totals: counts, groups: z.array(counts.extend({ key: z.string() })), nextOffset: z.number().optional(),
  groupLimitReached: z.boolean(),
});

export async function usage(deps: FiveZeroDeps, input: z.output<typeof usageInput>) {
  const context = await deps.context();
  const { stores } = await deps.service.settingsReader(context);
  const workspace = (await stores.identity.getOrganization())?.slackTeamId;
  const history = await deps.service.runHistory(context);
  if (!workspace || !history) fail('temporarily_unavailable', 'Workspace usage is unavailable.');
  const to = input.to ? Date.parse(input.to) : Date.now();
  const from = input.from ? Date.parse(input.from) : to - 30 * day;
  if (from < 0 || from >= to || to - from > 366 * day) fail('invalid_input', 'Choose a positive interval of at most 366 days.');
  const groupBy = input.groupBy ?? 'agent';
  const report = await history.sources.usage.summarize({
    from, to, groupBy, excludePrivateRoutines: true,
    filters: {
      workspace: [workspace], workKind: ['interactive_turn', 'routine_run', 'test_turn'],
      ...(input.agentId ? { agent: [input.agentId] } : {}), ...(input.status ? { status: [input.status] } : {}),
      ...(input.model ? { model: [input.model] } : {}), ...(input.provider ? { provider: [input.provider] } : {}),
    },
  });
  const project = (row: UsageRollupValues) => ({
    operations: row.operationCount, completed: row.completedOperationCount, failed: row.failedOperationCount,
    incomplete: row.incompleteOperationCount, tokens: row.totalTokens, pricedOperations: row.pricedOperationCount,
    estimatedCost: report.currency && row.estimateAmountMicros !== null ? row.estimateAmountMicros / 1_000_000 : null,
  });
  const start = input.offset ?? 0;
  const groups = report.groups.slice(start, start + 20).map(row => ({ key: row.key, ...project(row) }));
  return {
    from: new Date(from).toISOString(), to: new Date(to).toISOString(), groupBy, totals: project(report.totals),
    currency: report.currency, mixedCurrency: report.mixedCurrency, groups, groupLimitReached: report.groups.length === 100,
    ...(start + groups.length < report.groups.length ? { nextOffset: start + groups.length } : {}),
  };
}

const filterId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
export const eventsInput = z.strictObject({
  channelId: filterId.optional(), scheduleId: filterId.optional(), limit: z.number().int().min(1).max(30).optional(),
});
export const eventsOutput = z.strictObject({
  events: z.array(z.strictObject({
    at: z.string(), event: z.string(), outcome: z.string(), scheduleId: z.string(), channelId: z.string(),
  })),
  limited: z.boolean(),
});

export async function scheduleActivity(deps: FiveZeroDeps, input: z.output<typeof eventsInput>) {
  const context = await deps.context();
  const { stores } = await deps.service.settingsReader(context);
  const workspace = (await stores.identity.getOrganization())?.slackTeamId;
  const routines = stores.routines;
  if (!workspace || !routines) fail('temporarily_unavailable', 'Scheduled activity is unavailable.');
  const directory = await slackDirectory(deps, context);
  if (!directory) fail('slack_unavailable', 'Slack could not confirm your Channels. Try again later.');
  const allowed = new Set(directory.channels.map(channel => channel.id));
  if (input.channelId && !allowed.has(input.channelId)) return { events: [], limited: directory.truncated };
  const schedules = new Map((await routines.listRoutines(workspace, input.channelId))
    .filter(row => row.destination.kind !== 'direct_thread' && allowed.has(row.channelId) &&
      (!input.scheduleId || row.id === input.scheduleId)).map(row => [row.id, row.channelId]));
  if (!schedules.size) return { events: [], limited: directory.truncated };
  const rows = await routines.listAuditEvents({ limit: 100, ...(input.channelId ? { channelId: input.channelId } : {}) });
  const events = [];
  for (const row of rows) {
    if (row.workspaceId !== workspace || !row.subjectId || !row.channelId || !allowed.has(row.channelId)) continue;
    // appendRunAudit records the parent schedule. Never fetch or return the run itself.
    let scheduleId = row.subjectId;
    if (!schedules.has(scheduleId)) {
      try {
        const parent = JSON.parse(row.metadataJson ?? '{}')?.routineId;
        if (typeof parent !== 'string') continue;
        scheduleId = parent;
      } catch {
        continue;
      }
    }
    if (!scheduleId || schedules.get(scheduleId) !== row.channelId) continue;
    events.push({
      at: new Date(row.createdAt).toISOString(), event: row.eventType, outcome: row.outcome, scheduleId, channelId: row.channelId,
    });
    if (events.length > (input.limit ?? 20)) break;
  }
  return { events: events.slice(0, input.limit ?? 20), limited: directory.truncated || events.length > (input.limit ?? 20) };
}
