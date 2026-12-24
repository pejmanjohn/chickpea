import * as v from 'valibot';
import type { z } from 'zod';

import { AuthorizationError } from '../../auth/permissions.ts';
import { EVENT_SCHEMES } from '../../events/schemes.ts';
import {
  boundAsSaved, checkSample, checkSchema, controlTrigger, createSchema, createTrigger, editSchema, editTrigger,
  findTrigger, Refusal, REFUSALS, refusalOf, shownChannel, triggerStatus, usableConnections,
  type Trigger, type TriggerAccess,
} from '../../events/trigger-management.ts';
import { hashRoutineValue, isEventTriggerId } from '../../routines/ids.ts';
import { TASK_LIMITS } from '../../routines/task-limit.ts';
import { hasCredentialLikeContent, redactCredentialLikeContent } from '../../security/content-validation.ts';
import { requireVersion } from './changes.ts';
import { fail, versionToken } from './conventions.ts';
import examples from './event-trigger-examples.json' with { type: 'json' };
import { eventTriggerExamples } from './event-trigger-schemas.ts';
import type * as schema from './event-trigger-schemas.ts';
import { agentLinks, type FiveZeroDeps } from './reads.ts';

type List = z.output<typeof schema.listEventTriggersOutput>;
type Row = List['triggers'][number];
type Save = z.output<typeof schema.saveEventTriggerInput>;
type Control = z.output<typeof schema.controlEventTriggerInput>;
type Change = z.output<typeof schema.eventTriggerChangeOutput>;
const choices = eventTriggerExamples.parse(examples);
const setupMaterial = /\bwhsec_[A-Za-z0-9+/_=-]{8,}|\/webhooks\/\S+|\btrigger_[0-9a-f]{32}\b/i;
const sensitive = (text: string) => setupMaterial.test(text) || hasCredentialLikeContent(text);
const displayName = (text: string) => setupMaterial.test(text) ? '[redacted]' : redactCredentialLikeContent(text);

async function withAgent<T>(deps: FiveZeroDeps, agentId: string, run: (access: TriggerAccess) => Promise<T>): Promise<T> {
  const access = await deps.service.triggerAccess(await deps.context(), agentId);
  if (!access) fail('temporarily_unavailable', 'Event triggers are unavailable here.');
  try {
    return await run(access);
  } catch (error) {
    if (error instanceof AuthorizationError) fail('not_allowed', 'You need access to this Channel.');
    const refusal = refusalOf(error);
    if (!refusal) throw error;
    if (refusal.code === 'sample_not_json') {
      fail('invalid_input', 'Use a valid invented JSON example. Leave out real deliveries and credentials.');
    }
    const message = REFUSALS[refusal.code] ?? 'Chickpea could not apply that trigger request.';
    if (refusal.code === 'routine_version_conflict') {
      fail('changed_since_read', message, { nextStep: 'Read list_event_triggers again before changing it.' });
    }
    if (refusal.code === 'slack_unavailable') fail('slack_unavailable', message);
    if (refusal.code === 'triggers_unavailable' || refusal.status === 503) fail('temporarily_unavailable', message);
    if (refusal.status === 404) fail('not_found', message);
    if (refusal.status === 403) fail('not_allowed', message);
    fail('invalid_input', message);
  }
}

// A store ID is also part of the webhook address. Only the setup page gives it out.
function handle(access: TriggerAccess, id: string) {
  return versionToken('trigger', id, 0, access.principal.organizationId);
}

async function references(access: TriggerAccess) {
  return (await access.config.listAgentScheduleReferences(access.agent.id))
    .filter(row => row.state !== 'archived' && isEventTriggerId(row.scheduleId))
    .map(row => ({ id: row.scheduleId, triggerId: handle(access, row.scheduleId) }))
    .sort((a, b) => a.triggerId.localeCompare(b.triggerId));
}

async function read(access: TriggerAccess, triggerId: string) {
  const row = (await references(access)).find(item => item.triggerId === triggerId);
  if (!row) throw new Refusal(404, 'not_found');
  return findTrigger(access, row.id);
}

function versionOf(access: TriggerAccess, { routine }: Trigger, revision = routine.version) {
  return versionToken('trigger', routine.id, revision, access.principal.organizationId);
}

function expectedVersion(access: TriggerAccess, trigger: Trigger, version: string) {
  const current = trigger.routine.version;
  // The store checks an exact retry before checking the version. Pass the original
  // version through so a retry can finish binding after an interrupted save.
  if (current > 1 && versionOf(access, trigger, current - 1) === version) return current - 1;
  requireVersion(versionOf(access, trigger), version, 'This trigger', 'list_event_triggers');
  return current;
}

async function lastAttempt(access: TriggerAccess, { routine }: Trigger): Promise<NonNullable<Row['lastRun']>> {
  // Events run serially. A newer event may already be running, and history can expire.
  const [run, previous] = await access.routines.listRuns({
    routineId: routine.id, statuses: ['succeeded', 'no_op', 'failed', 'skipped', 'cancelled', 'superseded'], limit: 2,
  });
  if (!run || run.triggerSource !== 'event' || run.finishedAt !== routine.lastFinishedAt ||
      previous?.finishedAt === run.finishedAt) return { outcome: 'uncertain' };

  const notice = run.noticeDeliveryStatus === 'delivered' && run.noticeDeliveryChannelId === routine.channelId
    ? { notice: 'posted' as const } : {};
  // Usage pauses settle as failures. Older builds put the pause notice in the result columns.
  if (run.status === 'failed' && run.failureClass === 'spend_limited') {
    const task = TASK_LIMITS.find(limit => limit.publicError === run.publicError);
    return {
      outcome: 'skipped', ...notice,
      reason: !task ? 'usage_limit_reached' : task.kind === 'own_key_no_plan' ? 'task_plan_required' : 'task_limit_reached',
    };
  }
  if (run.status === 'skipped' || run.status === 'cancelled' || run.status === 'superseded') return { outcome: 'skipped', ...notice };
  if (run.status === 'no_op') return { outcome: 'posted_nothing', ...notice };
  if (run.deliveryStatus === 'unknown' || run.deliveryStatus === 'leased' || run.failureClass === 'delivery_unknown') {
    return { outcome: 'uncertain', ...notice };
  }
  if (run.status === 'failed' || run.deliveryStatus === 'failed') return { outcome: 'failed', ...notice };
  if (run.status === 'succeeded' && run.deliveryStatus === 'delivered' && run.deliveryChannelId === routine.channelId && run.deliveryMessageTs) {
    return { outcome: 'posted', ...notice };
  }
  return { outcome: 'uncertain', ...notice };
}

async function project(access: TriggerAccess, trigger: Trigger, detail: boolean): Promise<Row> {
  const { routine, reference } = trigger;
  const channel = await shownChannel(access, routine);
  const source = await access.routines.getEventSource(routine.id);
  const { status, needs, actions } = triggerStatus(access, trigger, channel, source);
  const row: Row = {
    triggerId: handle(access, routine.id), version: versionOf(access, trigger),
    status, needs, paused: routine.state !== 'active' || reference.state === 'paused',
    lastRunAt: routine.lastFinishedAt === null ? null : new Date(routine.lastFinishedAt).toISOString(),
    canEdit: access.available && actions.edit, canPause: actions.pause, canResume: access.available && actions.resume,
    name: null,
  };
  if (!channel || !source) return row;
  const name = displayName(routine.name);
  const withheld = !boundAsSaved(routine, reference) ||
    sensitive(JSON.stringify([routine.name, routine.taskText, source.filter, source.correlationPath]));
  return {
    ...row, name, canEdit: row.canEdit && !withheld, channelId: channel.id, channelName: channel.name ?? null,
    sender: source.scheme, connected: source.heard === true,
    ...(detail && routine.lastFinishedAt !== null ? { lastRun: await lastAttempt(access, trigger) } : {}),
    ...(detail && !withheld ? { definition: {
      name, task: routine.taskText, sender: source.scheme,
      channelId: channel.id, timezone: routine.timezone,
      filter: source.filter,
      groupBy: source.correlationPath ?? null, connectionIds: reference.requiredConnectionAccountIds,
    } } : {}),
  };
}

function link(deps: FiveZeroDeps, agentId: string) {
  const adminUrl = agentLinks(deps.baseUrl, agentId, undefined)?.admin;
  return adminUrl ? { adminUrl } : {};
}

export async function listEventTriggers(deps: FiveZeroDeps, input: z.output<typeof schema.listEventTriggersInput>): Promise<List> {
  const { agentId, triggerId, after } = input;
  if (triggerId && after) fail('invalid_input', 'Ask for one trigger or the next page.');
  return withAgent(deps, agentId, async access => {
    const rows = await references(access);
    const selected = triggerId ?? after;
    const index = selected ? rows.findIndex(row => row.triggerId === selected) : -1;
    if (selected && index === -1) throw new Refusal(404, 'not_found');
    const start = triggerId ? index : index + 1;
    const page = rows.slice(start, start + (triggerId ? 1 : 20));
    const triggers = await Promise.all(page.map(async row => project(access, await findTrigger(access, row.id), !!triggerId)));
    const connections = (await usableConnections(access)).map(({ id, label, service, personal }) => ({
      connectionId: id, label: displayName(label), service: displayName(service), personal,
    }));
    return {
      agentId, available: access.available, senders: [...EVENT_SCHEMES], examples: choices, triggers, connections, ...link(deps, agentId),
      ...(!triggerId && start + page.length < rows.length ? { nextAfter: page.at(-1)!.triggerId } : {}),
      nextStep: !access.available ? REFUSALS.triggers_unavailable! :
        triggers.some(row => row.needs === 'edit') ?
        'Connection choices for an interrupted edit are unknown. Retry the identical request with its original key or have the owner choose the connections again in Admin.' :
        triggers[0]?.lastRun?.reason === 'task_plan_required' ?
        'The last task was skipped. An Owner can check the workspace plan in Billing. Resuming the trigger does not add tasks.' :
        triggers[0]?.lastRun?.reason === 'task_limit_reached' ?
        'The last task was skipped. Wait for tasks to reset or ask an Owner to check the plan in Billing.' :
        'Read one trigger by triggerId before editing it or reporting a result. To connect a sender, open the Agent in Admin, then Triggers and Set up. Never request a signing secret or webhook password in chat.',
    };
  });
}

function parse<S extends v.GenericSchema>(validator: S, input: unknown): v.InferOutput<S> {
  const parsed = v.safeParse(validator, input);
  if (!parsed.success) fail('invalid_input', 'Check the sender, event names, field paths and comparisons. Only exists takes no value.');
  return parsed.output;
}

export async function checkEventTrigger(deps: FiveZeroDeps, input: z.output<typeof schema.checkEventTriggerInput>) {
  const { agentId, eventName = '', ...sample } = input;
  if (sensitive(JSON.stringify(input))) fail('invalid_input', 'Use an invented example without credentials.');
  return withAgent(deps, agentId, async () => checkSample(parse(checkSchema, { ...sample, eventName })).answer);
}

function key(access: TriggerAccess, input: Save | Control) {
  return hashRoutineValue(JSON.stringify(['mcp', access.principal.membershipId, input]));
}

async function changed(deps: FiveZeroDeps, access: TriggerAccess, result: Trigger, summary: string): Promise<Change> {
  const agentId = access.agent.id;
  const trigger = await project(access, result, false);
  return {
    agentId, trigger, summary, ...link(deps, agentId),
    nextStep: trigger.needs === 'secret'
      ? 'It cannot receive events yet. The owner must open the Agent in Admin, choose Triggers, then Set up. Keep the signing secret or webhook password there. Recheck connected with list_event_triggers after a test delivery.'
      : 'Report the current status. An authenticated delivery alone does not prove the Agent ran or posted.',
  };
}

export async function saveEventTrigger(deps: FiveZeroDeps, input: Save): Promise<Change> {
  const { agentId, triggerId, version, idempotencyKey: _key, connectionIds, ...fields } = input;
  if (!!triggerId !== !!version) fail('invalid_input', 'Send both triggerId and version to edit, or neither to create.');
  if (sensitive(JSON.stringify(fields))) fail('invalid_input', 'Remove credentials and webhook addresses from the trigger.');
  return withAgent(deps, agentId, async access => {
    if (!access.available) throw new Refusal(409, 'triggers_unavailable');
    const body = parse(createSchema, { ...fields, connectionAccountIds: connectionIds });
    const retry = key(access, input);
    if (!triggerId || !version) {
      const { trigger } = await createTrigger(access, body, retry);
      return changed(deps, access, trigger, 'Event trigger saved.');
    }
    const trigger = await read(access, triggerId);
    const expected = expectedVersion(access, trigger, version);
    const { sender, channelId, timezone, ...editable } = body;
    const current = await project(access, trigger, false);
    const interrupted = !boundAsSaved(trigger.routine, trigger.reference);
    const completingSave = interrupted && expected < trigger.routine.version && current.sender !== undefined;
    if (!current.canEdit && !completingSave) fail('not_allowed', 'This trigger cannot be edited here. Its owner can review it in Admin.');
    if (sender !== current.sender || channelId !== current.channelId || timezone !== trigger.routine.timezone) {
      fail('invalid_input', 'Create a new trigger to change the sender, Channel or time zone.');
    }
    const { saved } = await editTrigger(access, trigger, parse(editSchema, { ...editable, expectedVersion: expected }), retry);
    return changed(deps, access, saved, 'Event trigger updated.');
  });
}

export async function controlEventTrigger(deps: FiveZeroDeps, input: Control): Promise<Change> {
  return withAgent(deps, input.agentId, async access => {
    const trigger = await read(access, input.triggerId);
    const expected = expectedVersion(access, trigger, input.version);
    if (input.action === 'resume' && !access.available) throw new Refusal(409, 'triggers_unavailable');
    const result = await controlTrigger(access, trigger, input.action, expected, 'mcp:trigger:' + key(access, input));
    return changed(deps, access, result, input.action === 'pause' ? 'Event trigger paused.' : 'Event trigger resumed.');
  });
}
