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
import { UnknownAgentError } from '../config/errors.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { AgentScheduleReference, CustomAgentConfig } from '../config/types.ts';
import { resolveEffectiveConnectionAccounts } from '../connections/runtime.ts';
import { eventFilterSchema, eventPathSchema } from '../events/filter.ts';
import { EVENT_SCHEMES, type EventScheme, usableSecret } from '../events/schemes.ts';
import type { IdentityStore } from '../identity/types.ts';
import {
  bindRoutineAgentAuthority,
  checkRoutineAgentAuthority,
  isActiveUserAgent,
  RoutineAuthorityError,
  selectScheduleConnectionAccounts,
} from '../routines/agent-authority.ts';
import type { RoutineEventSource } from '../routines/event-types.ts';
import { createConfirmationId, createConfirmationToken, EVENT_TRIGGER_ID, hashRoutineValue, isEventTriggerId } from '../routines/ids.ts';
import { ROUTINE_LIMITS } from '../routines/limits.ts';
import { EVENT_TRIGGER_SCHEDULE } from '../routines/schedule-signal.ts';
import { type RoutineCapability, requireRoutineScheduling } from '../routines/scheduler-adapter.ts';
import { type RoutineConfirmationDraft, type RoutineDefinition, RoutineStateError, type RoutineStore } from '../routines/types.ts';
import type { SlackChannel, SlackTransport } from '../slack/transport/types.ts';
import { readIdempotencyKey, readJson, safeMutationRequest } from './api-support.ts';

export type EventTriggerRoute = 'list' | 'create' | 'edit' | 'control' | 'secret';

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
}

/** Everything a request is decided by. */
interface Request extends EventTriggerRouteHost {
  principal: AuthPrincipal;
  agent: CustomAgentConfig;
  who: { slackTeamId: string; slackUserId: string };
}

interface Trigger {
  routine: RoutineDefinition;
  reference: AgentScheduleReference;
}

const MAX_REQUEST_BYTES = 64 * 1024;
/** Chickpea makes these senders' secrets. The others make their own, and the owner pastes it. */
const ISSUED_SECRETS: Partial<Record<EventScheme, () => string>> = {
  standard_webhooks: () => `whsec_${randomBytes(32).toString('base64')}`,
  github: () => randomBytes(32).toString('hex'),
};

const id = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,200}$/));
const secret = v.pipe(v.string(), v.trim(), v.regex(/^[\x21-\x7e]{16,500}$/));
const version = v.pipe(v.number(), v.integer(), v.minValue(1));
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
  ...editable, channelId: id, sender: v.picklist(EVENT_SCHEMES), secret: v.optional(secret),
  /** The browser's. Its runs tell the time in it. */
  timezone: v.pipe(v.string(), v.maxLength(128)),
});
const editSchema = v.strictObject({ ...editable, expectedVersion: version });
const controlSchema = v.strictObject({ action: v.picklist(['pause', 'resume', 'delete']), expectedVersion: version });
const secretSchema = v.strictObject({ secret: v.optional(secret) });

/** What a refusal says to the person who asked. */
const REFUSALS: Readonly<Record<string, string>> = {
  triggers_unavailable: 'Triggers aren\'t available in this workspace yet.',
  agent_unavailable: 'Turn this Agent on before adding a trigger.',
  channel_unavailable: 'Choose an open Channel that you and this Agent are both in.',
  slack_unavailable: 'Chickpea couldn\'t check the Channel in Slack. Try again.',
  destination_unavailable: 'Add this Agent to the Channel first.',
  connection_unavailable: 'A chosen connection isn\'t ready. Reconnect it, or choose another.',
  secret_not_usable: 'That isn\'t a signing secret this sender uses. Copy it again from the sender.',
  not_the_owner: 'Only the person this trigger runs as can change it.',
  trigger_needs_attention: 'Fix what this trigger needs before resuming it.',
  routine_version_conflict: 'This trigger changed since you opened it. Reload and try again.',
  routine_credential_rejected: 'Take the key or password out of the task, and choose a connection instead.',
  routine_content_too_large: 'The name or the task is too long.',
  routine_active_limit: 'This installation has as many active triggers as it can hold. Pause one first.',
  routine_channel_limit: 'This Channel has as many active triggers as it can hold. Pause one first.',
  routine_invalid_timezone: 'Your browser\'s time zone isn\'t one Chickpea knows.',
  routines_unavailable_on_target: 'This installation can\'t run triggers.',
};

class Refusal extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, readonly code: string) {
    super(code);
  }
}

export async function handleEventTriggerRoute(c: Context, host: EventTriggerRouteHost, route: EventTriggerRoute): Promise<Response> {
  if (route !== 'list' && !safeMutationRequest(c)) return c.json({ error: 'cross_origin_denied' }, 403);
  try {
    const { principal } = host;
    if (!principal) throw new AuthorizationError('principal_required');
    const agent = await host.config.getAgent(c.req.param('id')!);
    requireAgentEdit(principal, agent);
    // On a host that serves many installations, no address reaches one of them yet.
    const available = !deploymentServesManyInstallations(host.env) && host.capability.available;
    if (route === 'create' && !available) throw new Refusal(409, 'triggers_unavailable');
    const request: Request = { ...host, principal, agent, who: await host.person() };
    switch (route) {
      case 'list': return c.json({ available, triggers: await list(request), connections: await usableConnections(request) });
      case 'create': return await create(c, request);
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

function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof Refusal) return error;
  if (error instanceof RoutineAuthorityError) return new Refusal(409, error.reason);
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
  return accounts.map(({ account, scope }) => ({ id: account.id, label: account.label, personal: scope === 'personal' }));
}

async function create(c: Context, request: Request): Promise<Response> {
  const { principal, agent, who, settings } = request;
  const { idempotencyKey, body } = await mutation(c, createSchema);
  if (!isActiveUserAgent(agent)) throw new Refusal(409, 'agent_unavailable');
  const given = secretFor(body.sender, body.secret);
  const channel = await visibleChannel(request, who.slackTeamId, body.channelId)
    .catch(() => { throw new Refusal(503, 'slack_unavailable'); });
  if (!channel || channel.archived || channel.frozen || channel.mpim) throw new Refusal(409, 'channel_unavailable');
  // One per request to make it, so a repeated request makes no second.
  const routineId = EVENT_TRIGGER_ID + hashRoutineValue(`event-trigger\0${principal.membershipId}\0${agent.id}\0${idempotencyKey}`).slice(0, 32);
  const place = { id: routineId, workspaceId: who.slackTeamId, channelId: channel.id, destination: { kind: 'channel' as const, channelId: channel.id } };
  const trigger = await saveAndBind(request, place, { action: 'create', routineId }, body, body, `admin:trigger-create:${routineId}`);
  // A repeat finds the first request's secret, which may be in use by now, and leaves it.
  let issued: string | undefined;
  if (!await savedSecret(settings, routineId)) {
    try {
      await settings.setSetting(eventSourceSecretKey(routineId), given.secret);
      issued = given.issued;
    } catch (error) {
      // The trigger is saved and says that it needs a secret.
      console.error('[chickpea] A trigger\'s signing secret could not be saved', error instanceof Error ? error.name : typeof error);
    }
  }
  return c.json({ trigger: await view(request, trigger, channel), ...(issued ? { secret: issued } : {}) }, 201);
}

async function edit(c: Context, request: Request, trigger: Trigger): Promise<Response> {
  const { idempotencyKey, body } = await mutation(c, editSchema);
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
    if (reference.state !== 'active') throw new Refusal(409, 'trigger_needs_attention');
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
  const given = secretFor(source.scheme, body.secret);
  await request.settings.setSetting(eventSourceSecretKey(trigger.routine.id), given.secret);
  return c.json({ trigger: await view(request, trigger, channel), ...(given.issued ? { secret: given.issued } : {}) });
}

async function mutation<S extends v.GenericSchema>(c: Context, schema: S): Promise<{ idempotencyKey: string; body: v.InferOutput<S> }> {
  const idempotencyKey = readIdempotencyKey(c);
  if (!idempotencyKey) throw new Refusal(400, 'idempotency_key_required');
  return { idempotencyKey, body: await readBody(c, schema) };
}

async function readBody<S extends v.GenericSchema>(c: Context, schema: S): Promise<v.InferOutput<S>> {
  const parsed = v.safeParse(schema, await readJson(c, MAX_REQUEST_BYTES));
  if (!parsed.success) throw new Refusal(400, 'invalid_request');
  return parsed.output;
}

async function find(c: Context, { config, routines, agent }: Request): Promise<Trigger> {
  const triggerId = c.req.param('triggerId')!;
  const reference = isEventTriggerId(triggerId) ? await config.getAgentScheduleReference(triggerId) : undefined;
  if (!reference || reference.agentId !== agent.id) throw new Refusal(404, 'not_found');
  return { reference, routine: await current(routines, triggerId) };
}

async function current(routines: RoutineStore, triggerId: string): Promise<RoutineDefinition> {
  const routine = await routines.getRoutineOrTrigger(triggerId);
  if (!routine || routine.deletedAt !== null) throw new Refusal(404, 'not_found');
  return routine;
}

/** The member it runs as, who can still see its Channel. */
async function requireOwner(request: Request, { routine, reference }: Trigger): Promise<SlackChannel> {
  if (reference.runsAsMembershipId !== request.principal.membershipId) throw new Refusal(403, 'not_the_owner');
  const channel = await shownChannel(request, routine);
  if (!channel) throw new AuthorizationError();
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

function secretFor(sender: EventScheme, pasted: string | undefined): { secret: string; issued?: string } {
  const issued = ISSUED_SECRETS[sender]?.();
  if (issued) {
    if (pasted) throw new Refusal(400, 'invalid_request');
    return { secret: issued, issued };
  }
  if (!pasted || !usableSecret(sender, pasted)) throw new Refusal(400, 'secret_not_usable');
  return { secret: pasted };
}

/** Whether there is one that opens. One that does not is as good as none, and is replaced the same way. */
const savedSecret = (settings: SettingsStore, triggerId: string) =>
  settings.getSetting(eventSourceSecretKey(triggerId)).then(Boolean, () => false);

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
  // Both are checked again as the binding is made. Here they stop a save that could not be bound.
  selectScheduleConnectionAccounts(body.connectionAccountIds, undefined, await resolveEffectiveConnectionAccounts({
    config, workspaceId: place.workspaceId, agentId: agent.id, actorMembershipId: principal.membershipId }));
  await checkRoutineAgentAuthority(
    { ...authority, routine: place, bindingVersion: change.action === 'create' ? 1 : change.expectedVersion + 1 }, stores);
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
  try {
    const reference = await bindRoutineAgentAuthority({ ...authority, routine, requiredConnectionAccountIds: body.connectionAccountIds }, stores);
    return { routine, reference };
  } catch (error) {
    // Nothing starts for a definition that is not bound, and a repeat of the request binds it. Pausing says so.
    await routines.control({ routineId: routine.id, expectedVersion: routine.version, action: 'pause', actorId: principal.membershipId,
      actorClass: 'operator', reasonCode: 'schedule_authority_missing', idempotencyKey: `${idempotencyKey}:unbound` }).catch(() => undefined);
    throw error;
  }
}

async function view(request: Request, { routine, reference }: Trigger, channel: SlackChannel | undefined): Promise<object> {
  const owner = reference.runsAsMembershipId === request.principal.membershipId;
  const [source, hasSecret] = await Promise.all([
    request.routines.getEventSource(routine.id), savedSecret(request.settings, routine.id)]);
  const paused = routine.state !== 'active' || reference.state === 'paused';
  /** What keeps it from running that someone can fix. */
  const needs = reference.state === 'needs_attention'
    ? reference.connectionPauseAccountIds?.length ? 'connection' : 'access'
    : hasSecret ? null : 'secret';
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
      replaceSecret: Boolean(owner && channel),
      pause: routine.state === 'active',
      resume: Boolean(channel) && routine.state === 'paused' && reference.state === 'active',
      delete: true,
    },
  };
}

async function contents(request: Request, routine: RoutineDefinition, reference: AgentScheduleReference, source: RoutineEventSource): Promise<object> {
  return {
    name: routine.name,
    task: routine.taskText,
    sender: source.scheme,
    filter: source.filter,
    groupBy: source.correlationPath ?? null,
    connectionAccountIds: reference.requiredConnectionAccountIds,
    address: `${await request.origin()}/webhooks/${routine.id}`,
  };
}
