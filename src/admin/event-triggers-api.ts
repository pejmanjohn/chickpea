/**
 * Admin's routes for an Agent's event triggers, under
 * `/admin/api/agents/:id/triggers` (docs/design/event-triggers.md). They load
 * with the first such request, as the chat routes do.
 *
 * Whoever may edit the Agent may always stop or delete a trigger. Reading what
 * it says also needs its Channel. Changing what it does, or who can send to
 * it, is for the member it runs as alone, because its runs use their access.
 */
import { randomBytes } from 'node:crypto';

import type { Context } from 'hono';
import * as v from 'valibot';

import { AuthorizationError, requireAgentEdit } from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { eventSourceSecretKey } from '../config/connection-secret-keys.ts';
import { ConnectionSecretSettingsStore } from '../config/connection-secret-store.ts';
import { UnknownAgentError } from '../config/errors.ts';
import { hostedEventAddress } from '../config/hosted-event-ingress.ts';
import { requireInstallationScope } from '../config/installation-scope.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { AgentScheduleReference, CustomAgentConfig } from '../config/types.ts';
import { MAX_EVENT_REQUEST_BYTES } from '../events/answers.ts';
import { type EventScheme, usableSecret } from '../events/schemes.ts';
import type { TestRunStore } from '../management/test-run-types.ts';
import {
  checkSample, checkSchema, controlTrigger, createSchema, createTrigger, editSchema, editTrigger, findTrigger,
  joinedChannel, Refusal, REFUSALS, refusalOf, requireOwner, shownChannel, triggerAvailability, triggerFieldId as id,
  triggerStatus, usableConnections, type Trigger, type TriggerAccess, type TriggerStores,
} from '../events/trigger-management.ts';
import { isActiveUserAgent } from '../routines/agent-authority.ts';
import type { KeptEventSource } from '../routines/event-types.ts';
import { createConfirmationId, createConfirmationToken, hashRoutineValue, isEventTriggerId } from '../routines/ids.ts';
import { type RoutineCapability, requireRoutineScheduling } from '../routines/scheduler-adapter.ts';
import { type RoutineDefinition, RoutineStateError } from '../routines/types.ts';
import type { SlackChannel } from '../slack/transport/types.ts';
import { readIdempotencyKey, readJson, safeMutationRequest } from './api-support.ts';
import type { EventPreviewSeams } from './event-preview.ts';

export type EventTriggerRoute = 'list' | 'create' | 'check' | 'preview' | 'previewed' | 'connected' | 'edit' | 'control' | 'secret';

const READS: ReadonlySet<EventTriggerRoute> = new Set(['list', 'previewed', 'connected']);

export interface EventTriggerRouteHost extends TriggerStores {
  principal: AuthPrincipal | undefined;
  settings: SettingsStore;
  capability: RoutineCapability;
  /** Who the signed-in person is in Slack. */
  person(): Promise<{ slackTeamId: string; slackUserId: string }>;
  /** Where senders reach this installation. */
  origin(): Promise<string>;
  /** Where practice runs are kept, on a deployment that has them. Without it there is no preview. */
  testRuns?: TestRunStore | undefined;
  previewSeams?: EventPreviewSeams | undefined;
}

type Request = TriggerAccess & EventTriggerRouteHost;

const MAX_REQUEST_BYTES = 64 * 1024;
/** Chickpea makes these senders' secrets. The others make their own once they have the address, and the owner pastes it. */
const ISSUED_SECRETS: Partial<Record<EventScheme, () => string>> = {
  standard_webhooks: () => `whsec_${randomBytes(32).toString('base64')}`,
  github: () => randomBytes(32).toString('hex'),
  jira: () => randomBytes(32).toString('hex'),
  posthog: () => `whsec_${randomBytes(32).toString('base64')}`,
  klaviyo: () => randomBytes(32).toString('hex'),
  // These three send it as it is, so nobody may choose a weak one.
  datadog: () => randomBytes(32).toString('hex'),
  amplitude: () => randomBytes(32).toString('hex'),
  salesforce: () => randomBytes(32).toString('hex'),
};

const secret = v.pipe(v.string(), v.trim(), v.regex(/^[\x21-\x7e]{16,500}$/));
const savedVersion = v.pipe(v.number(), v.integer(), v.minValue(1));
const controlSchema = v.strictObject({ action: v.picklist(['pause', 'resume', 'delete']), expectedVersion: savedVersion });
const secretSchema = v.strictObject({ secret: v.optional(secret), expectedSecretVersion: v.nullable(id) });
/** The rest of the form, and the saved trigger it edits. */
const previewSchema = v.strictObject({
  ...checkSchema.entries, name: editSchema.entries.name, task: editSchema.entries.task, connectionAccountIds: editSchema.entries.connectionAccountIds,
  channelId: id, timezone: v.pipe(v.string(), v.maxLength(128)), triggerId: v.nullable(id),
});
/** An event as text inside JSON, where a quote or a line break takes two bytes. */
const MAX_CHECK_BYTES = 2 * MAX_EVENT_REQUEST_BYTES + MAX_REQUEST_BYTES;

export async function handleEventTriggerRoute(c: Context, host: EventTriggerRouteHost, route: EventTriggerRoute): Promise<Response> {
  if (!READS.has(route) && !safeMutationRequest(c)) return c.json({ error: 'cross_origin_denied' }, 403);
  try {
    const { principal } = host;
    if (!principal) throw new AuthorizationError('principal_required');
    const agent = await host.config.getAgent(c.req.param('id')!);
    requireAgentEdit(principal, agent);
    if (route === 'connected') return await connected(c, host, principal, agent);
    // Where many installations are served, an address reaches one of them only through the host.
    const available = triggerAvailability(host.env, host.capability.available);
    if ((route === 'create' || route === 'secret') && !available) throw new Refusal(409, 'triggers_unavailable');
    const request: Request = { ...host, surface: 'admin', available, principal, agent, who: await host.person() };
    switch (route) {
      case 'list': return c.json({
        available, preview: available && host.testRuns !== undefined, triggers: await list(request), connections: await usableConnections(request) });
      case 'create': return await create(c, request);
      case 'check': return c.json(checkSample(await readBody(c, checkSchema, MAX_CHECK_BYTES)).answer);
      case 'preview': return await preview(c, request);
      case 'previewed': return await previewed(c, request);
      case 'edit': return await edit(c, request, await find(c, request));
      case 'control': return await control(c, request, await find(c, request));
      case 'secret': return await replaceSecret(c, request, await find(c, request));
    }
  } catch (error) {
    if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
    if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
    const refusal = refusalOf(error);
    if (!refusal) throw error;
    const message = REFUSALS[refusal.code];
    return c.json({ error: refusal.code, ...(message ? { message } : {}) }, refusal.status);
  }
}

async function list(request: Request): Promise<object[]> {
  const references = (await request.config.listAgentScheduleReferences(request.agent.id))
    .filter(({ scheduleId, state }) => state !== 'archived' && isEventTriggerId(scheduleId));
  const channels = new Map<string, Promise<SlackChannel | undefined>>();
  const views = await Promise.all(references.map(async (reference) => {
    const routine = await request.routines.getRoutineOrTrigger(reference.scheduleId);
    if (!routine || routine.deletedAt !== null) return undefined;
    const channel = channels.get(routine.channelId) ?? shownChannel(request, routine);
    channels.set(routine.channelId, channel);
    return view(request, { routine, reference }, await channel);
  }));
  return views.filter((shown) => shown !== undefined);
}

async function create(c: Context, request: Request): Promise<Response> {
  const { idempotencyKey, body } = await mutation(c, createSchema);
  const { trigger, channel } = await createTrigger(request, body, idempotencyKey);
  const routineId = trigger.routine.id;
  const issued = ISSUED_SECRETS[body.sender]?.();
  // A repeat leaves the first request's secret, which may be in use by now.
  const kept = issued && await keepSecret(request, routineId, issued, null).catch((error: unknown) => {
    if (error instanceof RoutineStateError) throw error;
    // The trigger is saved, and says that it needs a secret.
    console.error('[chickpea] A trigger\'s signing secret could not be saved', error instanceof Error ? error.name : typeof error);
    return false;
  });
  return c.json({ trigger: await view(request, trigger, channel), ...(kept ? { secret: issued } : {}) }, 201);
}

/**
 * Asked every few seconds by the page of whoever is setting the trigger up, so it reads two rows and asks Slack
 * nothing. It says less than the list says to an editor outside the Channel, who sees when the trigger last ran.
 */
async function connected(c: Context, { config, routines }: EventTriggerRouteHost, principal: AuthPrincipal, agent: CustomAgentConfig): Promise<Response> {
  const triggerId = c.req.param('triggerId')!;
  const [reference, source] = isEventTriggerId(triggerId)
    ? await Promise.all([config.getAgentScheduleReference(triggerId), routines.getEventSource(triggerId)]) : [];
  if (!source || !reference || reference.agentId !== agent.id) throw new Refusal(404, 'not_found');
  if (reference.runsAsMembershipId !== principal.membershipId) throw new Refusal(403, 'not_the_owner');
  return c.json({ connected: source.heard === true });
}

/**
 * Runs the Agent on the event as the form stands, and posts nothing. An event
 * that the filter leaves out is told so and starts no run. A saved trigger is
 * previewed by the member it runs as alone: another's connections would show
 * something else.
 */
async function preview(c: Context, request: Request): Promise<Response> {
  const { agent, config, env, identity, principal, settings, testRuns, who } = request;
  if (!request.available || !testRuns) throw new Refusal(409, 'triggers_unavailable');
  const { idempotencyKey, body } = await mutation(c, previewSchema, MAX_CHECK_BYTES);
  if (!isActiveUserAgent(agent)) throw new Refusal(409, 'agent_unavailable');
  const { sender, filter, groupBy, eventName, event, triggerId, channelId, name, task, connectionAccountIds } = body;
  let { timezone } = body;
  if (triggerId !== null) {
    const saved = await findTrigger(request, triggerId);
    await requireOwner(request, saved);
    // An edit changes neither of these, nor the time zone its runs tell the time in.
    const source = await request.routines.getEventSource(triggerId);
    if (saved.routine.channelId !== channelId || source?.scheme !== sender) throw new Refusal(400, 'invalid_request');
    ({ timezone } = saved.routine);
  } else await joinedChannel(request, who.slackTeamId, channelId);
  const { answer, read } = checkSample({ sender, filter, groupBy, eventName, event });
  if (!answer.starts || !read) return c.json({ check: answer });
  const { eventPreviewAnswer, startEventPreview } = await import('./event-preview.ts');
  const started = await startEventPreview({ env, config, identity, settings, testRuns },
    { agent, principal, who, channelId, name, task, timezone, connectionAccountIds, event: read, idempotencyKey }, request.previewSeams);
  if (!('run' in started)) throw new Refusal(409, 'preview_running');
  return c.json({ check: answer, preview: { token: started.run.runToken, ...eventPreviewAnswer(started.run) } });
}

/** A preview as it stands, for the person who asked for it. */
async function previewed(c: Context, { agent, principal, testRuns }: Request): Promise<Response> {
  const runToken = c.req.param('token')!;
  const { isEventPreview } = await import('../management/test-runs.ts');
  const run = await testRuns?.observe({ organizationId: principal.organizationId, actorMembershipId: principal.membershipId, runToken });
  if (!run || run.agentId !== agent.id || !isEventPreview(run.practiceId)) throw new Refusal(404, 'not_found');
  return c.json({ preview: { token: runToken, ...(await import('./event-preview.ts')).eventPreviewAnswer(run) } });
}

async function edit(c: Context, request: Request, trigger: Trigger): Promise<Response> {
  const { idempotencyKey, body } = await mutation(c, editSchema);
  const { saved, channel } = await editTrigger(request, trigger, body, idempotencyKey);
  return c.json({ trigger: await view(request, saved, channel) });
}

async function control(c: Context, request: Request, { routine, reference }: Trigger): Promise<Response> {
  const { idempotencyKey, body } = await mutation(c, controlSchema);
  const { principal, routines } = request;
  const by = { actorId: principal.membershipId, actorClass: 'operator' as const };
  const key = `admin:trigger:${routine.id}:${body.action}:${idempotencyKey}`;
  if (body.action === 'delete') {
    const token = createConfirmationToken();
    const draft = { action: 'delete' as const, routineId: routine.id, expectedVersion: body.expectedVersion };
    const confirmation = {
      actorId: by.actorId, workspaceId: routine.workspaceId, channelId: routine.channelId,
      tokenHash: hashRoutineValue(token), previewHash: hashRoutineValue(JSON.stringify(draft)),
    };
    await routines.putConfirmation({ ...confirmation, actorClass: by.actorClass, confirmationId: createConfirmationId(), draft });
    await routines.confirm({ ...confirmation, idempotencyKey: key });
    return c.json({ deleted: routine.id });
  }
  if (body.action === 'resume') requireRoutineScheduling(request.capability);
  const updated = await controlTrigger(request, { routine, reference }, body.action, body.expectedVersion, key);
  return c.json({ trigger: await view(request, updated, await shownChannel(request, updated.routine)) });
}

async function replaceSecret(c: Context, request: Request, trigger: Trigger): Promise<Response> {
  const body = await readBody(c, secretSchema);
  const channel = await requireOwner(request, trigger);
  const source = await request.routines.getEventSource(trigger.routine.id);
  if (!source) throw new Refusal(404, 'not_found');
  const issued = ISSUED_SECRETS[source.scheme]?.();
  if (issued && body.secret) throw new Refusal(400, 'invalid_request');
  const next = issued ?? body.secret;
  if (!next || !usableSecret(source.scheme, next)) throw new Refusal(400, 'secret_not_usable');
  // It names the secret it replaces, so a repeat of the request replaces nothing.
  if (!await keepSecret(request, trigger.routine.id, next, body.expectedSecretVersion)) throw new Refusal(409, 'secret_changed');
  return c.json({ trigger: await view(request, trigger, channel), ...(issued ? { secret: issued } : {}) });
}

/** False when the secret is no longer the one it replaces. */
async function keepSecret({ settings, routines }: Request, routineId: string, value: string, replaces: string | null): Promise<boolean> {
  if (!(settings instanceof ConnectionSecretSettingsStore)) throw new Error('This settings store keeps no secrets.');
  return routines.saveEventSecret({ routineId, replaces, secret: await settings.seal(eventSourceSecretKey(routineId), value) });
}

/** A request is a repeat of another only when its content is the same too, so none is answered with what another asked for. */
async function mutation<S extends v.GenericSchema>(c: Context, schema: S, maxBytes?: number): Promise<{ idempotencyKey: string; body: v.InferOutput<S> }> {
  const given = readIdempotencyKey(c);
  if (!given) throw new Refusal(400, 'idempotency_key_required');
  const body = await readBody(c, schema, maxBytes);
  return { idempotencyKey: hashRoutineValue(`${given}\0${JSON.stringify(body)}`), body };
}

async function readBody<S extends v.GenericSchema>(c: Context, schema: S, maxBytes = MAX_REQUEST_BYTES): Promise<v.InferOutput<S>> {
  const parsed = v.safeParse(schema, await readJson(c, maxBytes));
  if (!parsed.success) throw new Refusal(400, 'invalid_request');
  return parsed.output;
}

const find = (c: Context, request: Request) => findTrigger(request, c.req.param('triggerId')!);

async function view(request: Request, trigger: Trigger, channel: SlackChannel | undefined): Promise<object> {
  const { routine, reference } = trigger;
  const source = await request.routines.getEventSource(routine.id);
  return {
    ...triggerStatus(request, trigger, channel, source),
    ...(channel && source ? await contents(request, routine, reference, source) : { name: null }),
  };
}

/** Where one host serves many installations, it writes their addresses. */
function addressPath(env: PlatformEnv | undefined, triggerId: string): string {
  const scope = requireInstallationScope(env);
  return scope ? hostedEventAddress(env, { installationId: scope.installationId, triggerId }) : `/webhooks/${triggerId}`;
}

async function contents(request: Request, routine: RoutineDefinition, reference: AgentScheduleReference, source: KeptEventSource): Promise<object> {
  return {
    name: routine.name,
    task: routine.taskText,
    sender: source.scheme,
    filter: source.filter,
    groupBy: source.correlationPath ?? null,
    connectionAccountIds: reference.requiredConnectionAccountIds,
    secretVersion: source.secretRevision,
    /** Its sender has got through with the secret it has now. */
    connected: source.heard === true,
    // One that nothing serves is not given out, even for a trigger made while a host served it.
    address: request.available ? `${await request.origin()}${addressPath(request.env, routine.id)}` : null,
  };
}
