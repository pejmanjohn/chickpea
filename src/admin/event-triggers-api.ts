/**
 * Admin's routes for an Agent's event triggers, under
 * `/admin/api/agents/:id/triggers` (docs/design/event-triggers.md). They load
 * with the first such request, as the chat routes do.
 *
 * Whoever may edit the Agent may always stop or delete a trigger. Reading what
 * it says also needs its Channel. Changing what it does, or who can send to
 * it, is for the member it runs as alone, because its runs use their access.
 */
import { CoreError } from '../core-error.ts';
import { errorKind } from '../observability/error-facts.ts';
import { randomBytes } from 'node:crypto';

import type { Context } from 'hono';
import * as v from 'valibot';

import { AuthorizationError, requireAgentEdit } from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { eventSourceOfferKey, eventSourceSecretKey } from '../config/connection-secret-keys.ts';
import { ConnectionSecretSettingsStore } from '../config/connection-secret-store.ts';
import { ModelResolutionError, UnknownAgentError } from '../config/errors.ts';
import { RuntimeModelReadinessError } from '../config/installation-model-access.ts';
import { hostedEventAddress, hostedEventIngressConfigured } from '../config/hosted-event-ingress.ts';
import { deploymentServesManyInstallations, requireInstallationScope } from '../config/installation-scope.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { AgentScheduleReference, CustomAgentConfig } from '../config/types.ts';
import { resolveEffectiveConnectionAccounts } from '../connections/runtime.ts';
import { MAX_EVENT_REQUEST_BYTES } from '../events/answers.ts';
import { correlationHash, eventFilterSchema, eventPathSchema, explainEventFilter } from '../events/filter.ts';
import { EVENT_SCHEMES, type EventScheme, namesEventsInHeader, offersSecret, readSampleEvent, usableSecret } from '../events/schemes.ts';
import type { IdentityStore } from '../identity/types.ts';
import type { TestRunStore } from '../management/test-run-types.ts';
import {
  bindRoutineAgentAuthority,
  checkRoutineAgentAuthority,
  isActiveUserAgent,
  RoutineAuthorityError,
  selectScheduleConnectionAccounts,
} from '../routines/agent-authority.ts';
import type { KeptEventSource } from '../routines/event-types.ts';
import { createConfirmationId, createConfirmationToken, EVENT_TRIGGER_ID, hashRoutineValue, isEventTriggerId } from '../routines/ids.ts';
import { ROUTINE_LIMITS } from '../routines/limits.ts';
import { EVENT_TRIGGER_SCHEDULE } from '../routines/schedule-signal.ts';
import { type RoutineCapability, requireRoutineScheduling } from '../routines/scheduler-adapter.ts';
import { RoutineRuntimeError } from '../routines/runtime.ts';
import { type RoutineConfirmationDraft, type RoutineDefinition, RoutineStateError, type RoutineStore } from '../routines/types.ts';
import type { SlackChannel, SlackTransport } from '../slack/transport/types.ts';
import { readIdempotencyKey, readJson, safeMutationRequest } from './api-support.ts';
import type { EventPreviewSeams } from './event-preview.ts';

export type EventTriggerRoute = 'list' | 'create' | 'check' | 'preview' | 'previewed' | 'connected' | 'edit' | 'control' | 'secret' | 'refuse';

const READS: ReadonlySet<EventTriggerRoute> = new Set(['list', 'previewed', 'connected']);

export interface EventTriggerRouteHost {
  principal: AuthPrincipal | undefined;
  env: PlatformEnv | undefined;
  config: ConfigStore;
  identity: IdentityStore;
  routines: RoutineStore;
  settings: SettingsStore;
  capability: RoutineCapability;
  /** Who the signed-in person is in Slack. */
  person(): Promise<{ slackTeamId: string; slackUserId: string }>;
  transport(workspaceId: string): Promise<Pick<SlackTransport, 'lookupChannel' | 'channelHasMember'>>;
  /** Where senders reach this installation. */
  origin(): Promise<string>;
  /** Where practice runs are kept, on a deployment that has them. Without it there is no preview. */
  testRuns?: TestRunStore | undefined;
  previewSeams?: EventPreviewSeams | undefined;
}

/** Everything a request is decided by. */
interface Request extends EventTriggerRouteHost {
  /** Whether a sender can reach a trigger here now. */
  available: boolean;
  principal: AuthPrincipal;
  agent: CustomAgentConfig;
  who: { slackTeamId: string; slackUserId: string };
}

interface Trigger {
  routine: RoutineDefinition;
  reference: AgentScheduleReference;
}

const MAX_REQUEST_BYTES = 64 * 1024;
/** Chickpea makes these senders' secrets. The others make their own once they have the address, and the owner pastes it. */
const ISSUED_SECRETS: Partial<Record<EventScheme, () => string>> = {
  standard_webhooks: () => `whsec_${randomBytes(32).toString('base64')}`,
  github: () => randomBytes(32).toString('hex'),
  jira: () => randomBytes(32).toString('hex'),
  posthog: () => `whsec_${randomBytes(32).toString('base64')}`,
  klaviyo: () => randomBytes(32).toString('hex'),
  // These send it as it is, so nobody may choose a weak one.
  datadog: () => randomBytes(32).toString('hex'),
  amplitude: () => randomBytes(32).toString('hex'),
  salesforce: () => randomBytes(32).toString('hex'),
  hubspot: () => randomBytes(32).toString('hex'),
};

const id = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,200}$/));
const secret = v.pipe(v.string(), v.trim(), v.regex(/^[\x21-\x7e]{16,500}$/));
const savedVersion = v.pipe(v.number(), v.integer(), v.minValue(1));
const editable = {
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(ROUTINE_LIMITS.maxNameCodePoints)),
  task: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(ROUTINE_LIMITS.maxTaskBytes)),
  filter: eventFilterSchema,
  /** Waiting events with one value here are handled in one run. */
  groupBy: v.nullable(eventPathSchema),
  /** The connections its runs may use, and no others. */
  connectionAccountIds: v.pipe(v.array(id), v.maxLength(100)),
};
const createSchema = v.strictObject({
  ...editable, channelId: id, sender: v.picklist(EVENT_SCHEMES),
  /** The browser's. Its runs tell the time in it. */
  timezone: v.pipe(v.string(), v.maxLength(128)),
});
const editSchema = v.strictObject({ ...editable, expectedVersion: savedVersion });
const controlSchema = v.strictObject({ action: v.picklist(['pause', 'resume', 'delete']), expectedVersion: savedVersion });
const secretSchema = v.strictObject({ secret: v.optional(secret), expectedSecretVersion: v.nullable(id) });
const refuseSchema = v.strictObject({ offer: secret });
/** A filter as it stands in the form, saved or not, and an event to hold against it. */
const checked = {
  sender: v.picklist(EVENT_SCHEMES), filter: editable.filter, groupBy: editable.groupBy,
  eventName: v.pipe(v.string(), v.trim(), v.maxLength(100)), event: v.string(),
};
const checkSchema = v.strictObject(checked);
/** The rest of the form, and the saved trigger it edits. */
const previewSchema = v.strictObject({
  ...checked, name: editable.name, task: editable.task, connectionAccountIds: editable.connectionAccountIds,
  channelId: id, timezone: v.pipe(v.string(), v.maxLength(128)), triggerId: v.nullable(id),
});
/** An event as text inside JSON, where a quote or a line break takes two bytes. */
const MAX_CHECK_BYTES = 2 * MAX_EVENT_REQUEST_BYTES + MAX_REQUEST_BYTES;

/** What a refusal says to the person who asked. */
const REFUSALS: Readonly<Record<string, string>> = {
  triggers_unavailable: 'Triggers aren\'t available in this workspace yet.',
  agent_unavailable: 'Turn this Agent on first.',
  channel_unavailable: 'Choose an open Channel that you and this Agent are both in.',
  slack_unavailable: 'Chickpea couldn\'t check the Channel in Slack. Try again.',
  destination_unavailable: 'Add this Agent to the Channel first.',
  connection_unavailable: 'A chosen connection isn\'t ready. Reconnect it, or choose another.',
  secret_not_usable: 'That isn\'t a signing secret this sender uses. Copy it again from the sender.',
  sample_name_missing: 'Say what the event is called.',
  sample_not_json: 'That isn\'t JSON. Paste the whole body of the event.',
  sample_empty: 'There\'s no event in that which could start a trigger.',
  sample_time_missing: 'Linear puts a webhookTimestamp in every event. Without one, Chickpea would refuse it.',
  sample_too_large: 'That event is over 256 KB, so Chickpea would refuse it.',
  already_verified: 'This address is verified already. For another subscription, make another trigger.',
  offer_changed: 'This page showed an old token. Make sure the sender took the one shown now.',
  secret_changed: 'The secret was replaced since you opened this. If you don\'t have the new one, make another.',
  not_the_owner: 'Only the person this trigger runs as can change it.',
  trigger_needs_attention: 'Fix what this trigger needs before resuming it.',
  routine_version_conflict: 'This trigger changed since you opened it. Reload and try again.',
  routine_credential_rejected: 'Take the key or password out of the task, and choose a connection instead.',
  routine_content_too_large: 'The name or the task is too long.',
  routine_invalid_control_character: 'The name or the task has a character that can\'t be shown. Type it again.',
  routine_active_limit: 'This installation has as many active triggers as it can hold. Pause one first.',
  routine_channel_limit: 'This Channel has as many active triggers as it can hold. Pause one first.',
  routine_invalid_timezone: 'Your browser\'s time zone isn\'t one Chickpea knows.',
  routines_unavailable_on_target: 'This installation can\'t run triggers.',
  model_unavailable: 'This Agent\'s model isn\'t ready, so it can\'t run now. Check it under Model.',
  preview_running: 'A preview is already running. Wait for it to finish.',
  not_found: 'This trigger is gone, or you can no longer change it.',
  invalid_request: 'Something in the form isn\'t valid. Check it, and try again.',
  routine_invalid_definition: 'Something in the form isn\'t valid. Check it, and try again.',
};

/** Why a preview could not run as the person asking, in the words that a save would use. */
const RUN_REFUSALS: Partial<Record<RoutineRuntimeError['failureClass'], string>> = {
  creator_ineligible: 'channel_unavailable', channel_ineligible: 'channel_unavailable',
  assignment_missing: 'agent_unavailable', credential_unavailable: 'connection_unavailable',
};

class Refusal extends CoreError {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, readonly code: string) {
    super(code);
  }
}

export async function handleEventTriggerRoute(c: Context, host: EventTriggerRouteHost, route: EventTriggerRoute): Promise<Response> {
  if (!READS.has(route) && !safeMutationRequest(c)) return c.json({ error: 'cross_origin_denied' }, 403);
  try {
    const { principal } = host;
    if (!principal) throw new AuthorizationError('principal_required');
    const agent = await host.config.getAgent(c.req.param('id')!);
    requireAgentEdit(principal, agent);
    if (route === 'connected') return await connected(c, host, principal, agent);
    // Where many installations are served, an address reaches one of them only through the host.
    const available = host.capability.available && (!deploymentServesManyInstallations(host.env) || hostedEventIngressConfigured());
    if ((route === 'create' || route === 'secret') && !available) throw new Refusal(409, 'triggers_unavailable');
    const request: Request = { ...host, available, principal, agent, who: await host.person() };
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
      case 'refuse': return await refuseOffer(c, request, await find(c, request));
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

function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof Refusal) return error;
  if (error instanceof RoutineAuthorityError) return new Refusal(409, error.reason);
  if (error instanceof RoutineRuntimeError) {
    const code = RUN_REFUSALS[error.failureClass];
    return code ? new Refusal(409, code) : new Refusal(503, 'slack_unavailable');
  }
  if (error instanceof RuntimeModelReadinessError || error instanceof ModelResolutionError) return new Refusal(409, 'model_unavailable');
  if (!(error instanceof RoutineStateError)) return undefined;
  if (error.code === 'routine_not_found') return new Refusal(404, 'not_found');
  return new Refusal(['routine_version_conflict', 'routine_active_limit', 'routine_channel_limit', 'routines_unavailable_on_target']
    .includes(error.code) ? 409 : 400, error.code);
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

/** What the runs may be given: the accounts of this Agent that the person asking could use themselves. */
async function usableConnections({ config, agent, principal, who }: Request): Promise<object[]> {
  const accounts = await resolveEffectiveConnectionAccounts({
    config, workspaceId: who.slackTeamId, agentId: agent.id, actorMembershipId: principal.membershipId });
  return accounts.map(({ account, scope }) => ({
    id: account.id, label: account.label, personal: scope === 'personal', service: account.providerId }));
}

async function create(c: Context, request: Request): Promise<Response> {
  const { principal, agent, who } = request;
  const { idempotencyKey, body } = await mutation(c, createSchema);
  if (!isActiveUserAgent(agent)) throw new Refusal(409, 'agent_unavailable');
  const channel = await joinedChannel(request, who.slackTeamId, body.channelId);
  const routineId = EVENT_TRIGGER_ID + hashRoutineValue(`event-trigger\0${principal.membershipId}\0${agent.id}\0${idempotencyKey}`).slice(0, 32);
  const place = { id: routineId, workspaceId: who.slackTeamId, channelId: channel.id, destination: { kind: 'channel' as const, channelId: channel.id } };
  const trigger = await saveAndBind(request, place, { action: 'create', routineId }, body, body, `admin:trigger-create:${routineId}`);
  const issued = ISSUED_SECRETS[body.sender]?.();
  // A repeat leaves the first request's secret, which may be in use by now.
  const kept = issued && await keepSecret(request, routineId, issued, null).catch((error: unknown) => {
    if (error instanceof RoutineStateError) throw error;
    // The trigger is saved, and says that it needs a secret.
    console.error('[chickpea] A trigger\'s signing secret could not be saved', errorKind(error));
    return false;
  });
  return c.json({ trigger: await view(request, trigger, channel), ...(kept ? { secret: issued } : {}) }, 201);
}

/**
 * Asked every few seconds by the page of whoever is setting the trigger up, so it reads two rows and asks Slack
 * nothing. It says less than the list says to an editor outside the Channel, who sees when the trigger last ran.
 * `offer` is what the sender wants its events checked with, for the owner to take there. It is only for their eyes.
 */
async function connected(c: Context, { config, routines, settings }: EventTriggerRouteHost, principal: AuthPrincipal, agent: CustomAgentConfig): Promise<Response> {
  const triggerId = c.req.param('triggerId')!;
  const [reference, source] = isEventTriggerId(triggerId)
    ? await Promise.all([config.getAgentScheduleReference(triggerId), routines.getEventSource(triggerId)]) : [];
  if (!source || !reference || reference.agentId !== agent.id) throw new Refusal(404, 'not_found');
  if (reference.runsAsMembershipId !== principal.membershipId) throw new Refusal(403, 'not_the_owner');
  const offer = source.secretRevision || !offersSecret(source.scheme) ? undefined
    : await settings.getSetting(eventSourceOfferKey(triggerId)) ?? null;
  c.header('Cache-Control', 'no-store');
  return c.json({ connected: source.heard === true, ...(offer === undefined ? {} : { offer }) });
}

/** What the endpoint would make of an event. It keeps nothing and starts nothing. */
function checkSample({ sender, filter, groupBy, eventName, event }: v.InferOutput<typeof checkSchema>): { answer: { starts: boolean }; read?: { type: string; payload: unknown } } {
  if (new TextEncoder().encode(event).byteLength > MAX_EVENT_REQUEST_BYTES) throw new Refusal(400, 'sample_too_large');
  if (namesEventsInHeader(sender) && !eventName) throw new Refusal(400, 'sample_name_missing');
  const read = readSampleEvent(sender, eventName, event);
  if (read.kind === 'unreadable') throw new Refusal(400, 'sample_not_json');
  if (read.kind === 'untimed') throw new Refusal(400, 'sample_time_missing');
  if (read.kind === 'empty') throw new Refusal(400, 'sample_empty');
  if (read.kind === 'ping') return { answer: { starts: false, ping: true } as { starts: boolean } };
  const told = explainEventFilter(filter, read.type, read.payload);
  const answer = {
    starts: told.type && told.conditions.every(({ holds }) => holds),
    type: { name: read.type, wanted: told.type },
    conditions: told.conditions,
    grouped: groupBy ? correlationHash(groupBy, read.payload) !== undefined : null,
  };
  return { answer, read };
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
  if (!isActiveUserAgent(request.agent)) throw new Refusal(409, 'agent_unavailable');
  const channel = await requireOwner(request, trigger);
  const source = await request.routines.getEventSource(trigger.routine.id);
  if (!source) throw new Refusal(404, 'not_found');
  const saved = await saveAndBind(request, trigger.routine,
    { action: 'edit', routineId: trigger.routine.id, expectedVersion: body.expectedVersion }, body,
    { sender: source.scheme, timezone: trigger.routine.timezone },
    `admin:trigger-edit:${trigger.routine.id}:${idempotencyKey}`);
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
  if (body.action === 'resume') {
    requireRoutineScheduling(request.capability);
    if (!await shownChannel(request, routine)) throw new AuthorizationError();
    if (reference.state !== 'active' || !boundAsSaved(routine, reference)) throw new Refusal(409, 'trigger_needs_attention');
  }
  const updated = await routines.control({
    ...by, routineId: routine.id, expectedVersion: body.expectedVersion, action: body.action, reasonCode: 'admin_control', idempotencyKey: key });
  return c.json({ trigger: await view(request, { routine: updated, reference }, await shownChannel(request, updated)) });
}

async function replaceSecret(c: Context, request: Request, trigger: Trigger): Promise<Response> {
  const body = await readBody(c, secretSchema);
  const channel = await requireOwner(request, trigger);
  const source = await request.routines.getEventSource(trigger.routine.id);
  if (!source) throw new Refusal(404, 'not_found');
  // Its sender verifies an address once. The store keeps the first secret only, whoever else asks meanwhile.
  if (offersSecret(source.scheme) && (source.secretRevision || body.expectedSecretVersion !== null)) throw new Refusal(409, 'already_verified');
  const issued = ISSUED_SECRETS[source.scheme]?.();
  if (issued && body.secret) throw new Refusal(400, 'invalid_request');
  const next = issued ?? body.secret;
  if (!next || !usableSecret(source.scheme, next)) throw new Refusal(400, 'secret_not_usable');
  // A page that stopped looking may still show one that was refused since, which somebody else had sent.
  if (offersSecret(source.scheme) && next !== await request.settings.getSetting(eventSourceOfferKey(trigger.routine.id))) throw new Refusal(409, 'offer_changed');
  // It names the secret it replaces, so a repeat of the request replaces nothing.
  if (!await keepSecret(request, trigger.routine.id, next, body.expectedSecretVersion)) throw new Refusal(409, 'secret_changed');
  return c.json({ trigger: await view(request, trigger, channel), ...(issued ? { secret: issued } : {}) });
}

/**
 * The sender did not take back what was offered, so somebody else had sent it. The next one offered is kept. It names
 * the one it is about, so a repeat of the request throws no other away.
 */
async function refuseOffer(c: Context, request: Request, trigger: Trigger): Promise<Response> {
  const { offer } = await readBody(c, refuseSchema);
  await requireOwner(request, trigger);
  const key = eventSourceOfferKey(trigger.routine.id);
  if (await request.settings.getSetting(key) === offer) await request.settings.deleteSetting(key);
  return c.json({ refused: true });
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

async function findTrigger({ config, routines, agent }: Request, triggerId: string): Promise<Trigger> {
  const reference = isEventTriggerId(triggerId) ? await config.getAgentScheduleReference(triggerId) : undefined;
  if (!reference || reference.agentId !== agent.id) throw new Refusal(404, 'not_found');
  return { reference, routine: await current(routines, triggerId) };
}

async function current(routines: RoutineStore, triggerId: string): Promise<RoutineDefinition> {
  const routine = await routines.getRoutineOrTrigger(triggerId);
  if (!routine || routine.deletedAt !== null) throw new Refusal(404, 'not_found');
  return routine;
}

/** The member it runs as, who is still in its Channel. */
async function requireOwner(request: Request, { routine, reference }: Trigger): Promise<SlackChannel> {
  if (reference.runsAsMembershipId !== request.principal.membershipId) throw new Refusal(403, 'not_the_owner');
  return joinedChannel(request, routine.workspaceId, routine.channelId);
}

/** A Channel its runs could post in. A run needs the member it runs as in the Channel, a public one too. */
async function joinedChannel({ transport, who }: Request, workspaceId: string, channelId: string): Promise<SlackChannel> {
  let channel: SlackChannel | undefined;
  try {
    const slack = await transport(who.slackTeamId);
    if (workspaceId === who.slackTeamId && await slack.channelHasMember(channelId, who.slackUserId)) channel = await slack.lookupChannel(channelId);
  } catch {
    throw new Refusal(503, 'slack_unavailable');
  }
  if (!channel || channel.archived || channel.frozen || channel.mpim) throw new Refusal(409, 'channel_unavailable');
  return channel;
}

/** A Channel the person asking may read: a public one, or one they are in. */
async function visibleChannel({ transport, who }: Request, workspaceId: string, channelId: string): Promise<SlackChannel | undefined> {
  if (workspaceId !== who.slackTeamId) return undefined;
  const slack = await transport(workspaceId);
  const channel = await slack.lookupChannel(channelId);
  return !channel.private || await slack.channelHasMember(channelId, who.slackUserId) ? channel : undefined;
}

/** The same, and nothing when Slack does not say. */
const shownChannel = (request: Request, { workspaceId, channelId }: RoutineDefinition) =>
  visibleChannel(request, workspaceId, channelId).catch(() => undefined);

async function saveAndBind(
  { config, identity, routines, env, agent, principal, who }: Request,
  place: Pick<RoutineDefinition, 'id' | 'workspaceId' | 'channelId' | 'destination'>,
  change: Pick<Extract<RoutineConfirmationDraft, { action: 'create' }>, 'action' | 'routineId'> |
    Pick<Extract<RoutineConfirmationDraft, { action: 'edit' }>, 'action' | 'routineId' | 'expectedVersion'>,
  body: v.InferOutput<v.ObjectSchema<typeof editable, undefined>>,
  fixed: { sender: EventScheme; timezone: string },
  idempotencyKey: string,
): Promise<Trigger> {
  const assignment = { workspaceId: place.workspaceId, channelId: place.channelId, agentId: agent.id, agent };
  const stores = { config, identity };
  const authority = { assignment, actorMembershipId: principal.membershipId, env };
  /** The version this request makes. */
  const version = change.action === 'create' ? 1 : change.expectedVersion + 1;
  // Both are checked again as the binding is made. Here they stop a save that could not be bound.
  selectScheduleConnectionAccounts(body.connectionAccountIds, undefined, await resolveEffectiveConnectionAccounts({
    config, workspaceId: place.workspaceId, agentId: agent.id, actorMembershipId: principal.membershipId }));
  await checkRoutineAgentAuthority(
    { ...authority, routine: place, bindingVersion: version }, stores);
  const routine = await routines.saveEventTrigger({
    actorId: who.slackUserId, actorClass: 'operator', workspaceId: place.workspaceId, channelId: place.channelId,
    saveSurface: 'admin', sourceVisibility: 'unknown', idempotencyKey,
    draft: {
      ...change, nextRunAt: null, projectedDailyStarts: 0, reservations: [],
      definition: {
        name: body.name, description: '', taskText: body.task, triggerKind: 'event', ...EVENT_TRIGGER_SCHEDULE,
        timezone: fixed.timezone, outputPolicy: 'post', authorityMode: 'live_channel_v1',
      },
    },
  }, { scheme: fixed.sender, filter: body.filter, ...(body.groupBy ? { correlationPath: body.groupBy } : {}) });
  if (routine.deletedAt !== null) throw new Refusal(404, 'not_found');
  const bound = async (): Promise<Trigger | undefined> => {
    const reference = await config.getAgentScheduleReference(routine.id);
    return reference && (reference.boundRoutineVersion ?? 0) >= version ? { routine, reference } : undefined;
  };
  // Nothing starts for a definition that is not bound. A repeat finishes what its own request saved and
  // nothing else: a later edit chose its own connections.
  const done = await bound();
  if (done) return done;
  if ((routine.authorityBindingVersion ?? routine.version) !== version) throw new Refusal(409, 'routine_version_conflict');
  try {
    return { routine, reference: await bindRoutineAgentAuthority({ ...authority, routine, requiredConnectionAccountIds: body.connectionAccountIds }, stores) };
  } catch (error) {
    // A repeat may have bound it meanwhile.
    const other = await bound().catch(() => undefined);
    if (other) return other;
    throw error;
  }
}

/** Not so after an edit that was cut off before its connections were saved. */
const boundAsSaved = (routine: RoutineDefinition, reference: AgentScheduleReference) =>
  reference.boundRoutineVersion === (routine.authorityBindingVersion ?? routine.version);

async function view(request: Request, { routine, reference }: Trigger, channel: SlackChannel | undefined): Promise<object> {
  const owner = reference.runsAsMembershipId === request.principal.membershipId;
  const source = await request.routines.getEventSource(routine.id);
  const paused = routine.state !== 'active' || reference.state === 'paused';
  /** What keeps it from running that someone can fix. */
  const needs = reference.state === 'needs_attention'
    ? reference.connectionPauseAccountIds?.length ? 'connection' : 'access'
    : !boundAsSaved(routine, reference) ? 'edit'
    : source?.secretRevision ? null : 'secret';
  return {
    id: routine.id,
    version: routine.version,
    status: needs ? 'needs_attention' : paused ? 'paused' : 'active',
    needs,
    lastRunAt: routine.lastFinishedAt,
    channel: channel ? { id: channel.id, name: channel.name ?? null } : null,
    ...(channel && source ? await contents(request, routine, reference, source) : { name: null }),
    actions: {
      edit: Boolean(owner && channel),
      replaceSecret: Boolean(owner && channel) && request.available,
      pause: routine.state === 'active',
      // A run that was refused leaves it turned off, not paused.
      resume: Boolean(channel) && routine.state !== 'active' && reference.state === 'active' && boundAsSaved(routine, reference),
      delete: true,
    },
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
