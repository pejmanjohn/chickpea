import * as v from 'valibot';

import { AuthorizationError } from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { ModelResolutionError } from '../config/errors.ts';
import { RuntimeModelReadinessError } from '../config/installation-model-access.ts';
import { hostedEventIngressConfigured } from '../config/hosted-event-ingress.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { AgentScheduleReference, CustomAgentConfig } from '../config/types.ts';
import { resolveEffectiveConnectionAccounts } from '../connections/runtime.ts';
import { MAX_EVENT_REQUEST_BYTES } from './answers.ts';
import { correlationHash, eventFilterSchema, eventPathSchema, explainEventFilter } from './filter.ts';
import { EVENT_SCHEMES, type EventScheme, namesEventsInHeader, readSampleEvent } from './schemes.ts';
import type { IdentityStore } from '../identity/types.ts';
import {
  bindRoutineAgentAuthority,
  checkRoutineAgentAuthority,
  isActiveUserAgent,
  RoutineAuthorityError,
  selectScheduleConnectionAccounts,
} from '../routines/agent-authority.ts';
import type { KeptEventSource } from '../routines/event-types.ts';
import { EVENT_TRIGGER_ID, hashRoutineValue, isEventTriggerId } from '../routines/ids.ts';
import { ROUTINE_LIMITS } from '../routines/limits.ts';
import { EVENT_TRIGGER_SCHEDULE } from '../routines/schedule-signal.ts';
import { RoutineRuntimeError } from '../routines/runtime.ts';
import { type RoutineConfirmationDraft, type RoutineDefinition, RoutineStateError, type RoutineStore } from '../routines/types.ts';
import type { SlackChannel, SlackTransport } from '../slack/transport/types.ts';

export interface TriggerStores {
  env: PlatformEnv | undefined;
  config: ConfigStore;
  identity: IdentityStore;
  routines: RoutineStore;
  transport(workspaceId: string): Promise<Pick<SlackTransport, 'lookupChannel' | 'channelHasMember'>>;
}

/** Everything a request is decided by. */
export interface TriggerAccess extends TriggerStores {
  surface: 'admin' | 'mcp';
  /** Whether a sender can reach a trigger here now. */
  available: boolean;
  principal: AuthPrincipal;
  agent: CustomAgentConfig;
  who: { slackTeamId: string; slackUserId: string };
}

export interface Trigger {
  routine: RoutineDefinition;
  reference: AgentScheduleReference;
}

export const triggerFieldId = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,200}$/));
const savedVersion = v.pipe(v.number(), v.integer(), v.minValue(1));
const editable = {
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(ROUTINE_LIMITS.maxNameCodePoints)),
  task: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(ROUTINE_LIMITS.maxTaskBytes)),
  filter: eventFilterSchema,
  /** Waiting events with one value here are handled in one run. */
  groupBy: v.nullable(eventPathSchema),
  /** The connections its runs may use, and no others. */
  connectionAccountIds: v.pipe(v.array(triggerFieldId), v.maxLength(100)),
};
export const createSchema = v.strictObject({
  ...editable, channelId: triggerFieldId, sender: v.picklist(EVENT_SCHEMES),
  /** The browser's. Its runs tell the time in it. */
  timezone: v.pipe(v.string(), v.maxLength(128)),
});
export const editSchema = v.strictObject({ ...editable, expectedVersion: savedVersion });
/** A filter as it stands in the form, saved or not, and an event to hold against it. */
const checked = {
  sender: v.picklist(EVENT_SCHEMES), filter: editable.filter, groupBy: editable.groupBy,
  eventName: v.pipe(v.string(), v.trim(), v.maxLength(100)), event: v.string(),
};
export const checkSchema = v.strictObject(checked);

/** What a refusal says to the person who asked. */
export const REFUSALS: Readonly<Record<string, string>> = {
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

export class Refusal extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, readonly code: string) {
    super(code);
  }
}

export function triggerAvailability(env: PlatformEnv | undefined, scheduling: boolean): boolean {
  return scheduling && (!deploymentServesManyInstallations(env) || hostedEventIngressConfigured());
}

export function refusalOf(error: unknown): Refusal | undefined {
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

/** What the runs may be given: the accounts of this Agent that the person asking could use themselves. */
export async function usableConnections({ config, agent, principal, who }: TriggerAccess) {
  const accounts = await resolveEffectiveConnectionAccounts({
    config, workspaceId: who.slackTeamId, agentId: agent.id, actorMembershipId: principal.membershipId });
  return accounts.map(({ account, scope }) => ({
    id: account.id, label: account.label, personal: scope === 'personal', service: account.providerId }));
}

/** Only the browser issues a signing secret. Until setup there, the endpoint cannot take an event. */
export async function createTrigger(request: TriggerAccess, body: v.InferOutput<typeof createSchema>, idempotencyKey: string) {
  const { principal, agent, who } = request;
  if (!request.available) throw new Refusal(409, 'triggers_unavailable');
  if (!isActiveUserAgent(agent)) throw new Refusal(409, 'agent_unavailable');
  const channel = await joinedChannel(request, who.slackTeamId, body.channelId);
  const routineId = EVENT_TRIGGER_ID + hashRoutineValue(`event-trigger\0${principal.membershipId}\0${agent.id}\0${idempotencyKey}`).slice(0, 32);
  const place = { id: routineId, workspaceId: who.slackTeamId, channelId: channel.id, destination: { kind: 'channel' as const, channelId: channel.id } };
  const trigger = await saveAndBind(request, place, { action: 'create', routineId }, body, body, `${request.surface}:trigger-create:${routineId}`);
  return { trigger, channel };
}

/** What the endpoint would make of an event. It keeps nothing and starts nothing. */
export function checkSample({ sender, filter, groupBy, eventName, event }: v.InferOutput<typeof checkSchema>) {
  if (new TextEncoder().encode(event).byteLength > MAX_EVENT_REQUEST_BYTES) throw new Refusal(400, 'sample_too_large');
  if (namesEventsInHeader(sender) && !eventName) throw new Refusal(400, 'sample_name_missing');
  const read = readSampleEvent(sender, eventName, event);
  if (read.kind === 'unreadable') throw new Refusal(400, 'sample_not_json');
  if (read.kind === 'untimed') throw new Refusal(400, 'sample_time_missing');
  if (read.kind === 'empty') throw new Refusal(400, 'sample_empty');
  if (read.kind === 'ping') return { answer: { starts: false, ping: true }, read: undefined };
  const told = explainEventFilter(filter, read.type, read.payload);
  const answer = {
    starts: told.type && told.conditions.every(({ holds }) => holds),
    type: { name: read.type, wanted: told.type },
    conditions: told.conditions,
    grouped: groupBy ? correlationHash(groupBy, read.payload) !== undefined : null,
  };
  return { answer, read };
}

export async function editTrigger(request: TriggerAccess, trigger: Trigger, body: v.InferOutput<typeof editSchema>, idempotencyKey: string) {
  if (!isActiveUserAgent(request.agent)) throw new Refusal(409, 'agent_unavailable');
  const channel = await requireOwner(request, trigger);
  const source = await request.routines.getEventSource(trigger.routine.id);
  if (!source) throw new Refusal(404, 'not_found');
  const saved = await saveAndBind(request, trigger.routine,
    { action: 'edit', routineId: trigger.routine.id, expectedVersion: body.expectedVersion }, body,
    { sender: source.scheme, timezone: trigger.routine.timezone },
    `${request.surface}:trigger-edit:${trigger.routine.id}:${idempotencyKey}`);
  return { saved, channel };
}

export async function controlTrigger(request: TriggerAccess, { routine, reference }: Trigger,
  action: 'pause' | 'resume', expectedVersion: number, idempotencyKey: string): Promise<Trigger> {
  if (action === 'resume') {
    if (!await shownChannel(request, routine)) throw new AuthorizationError();
    if (reference.state !== 'active' || !boundAsSaved(routine, reference)) throw new Refusal(409, 'trigger_needs_attention');
  }
  const updated = await request.routines.control({
    actorId: request.principal.membershipId, actorClass: 'operator', routineId: routine.id,
    expectedVersion, action, reasonCode: `${request.surface}_control`, idempotencyKey });
  return { routine: updated, reference };
}

export async function findTrigger({ config, routines, agent }: TriggerAccess, triggerId: string): Promise<Trigger> {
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
export async function requireOwner(request: TriggerAccess, { routine, reference }: Trigger): Promise<SlackChannel> {
  if (reference.runsAsMembershipId !== request.principal.membershipId) throw new Refusal(403, 'not_the_owner');
  return joinedChannel(request, routine.workspaceId, routine.channelId);
}

/** A Channel its runs could post in. A run needs the member it runs as in the Channel, a public one too. */
export async function joinedChannel({ transport, who }: TriggerAccess, workspaceId: string, channelId: string): Promise<SlackChannel> {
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
async function visibleChannel({ transport, who }: TriggerAccess, workspaceId: string, channelId: string): Promise<SlackChannel | undefined> {
  if (workspaceId !== who.slackTeamId) return undefined;
  const slack = await transport(workspaceId);
  const channel = await slack.lookupChannel(channelId);
  return !channel.private || await slack.channelHasMember(channelId, who.slackUserId) ? channel : undefined;
}

/** The same, and nothing when Slack does not say. */
export const shownChannel = (request: TriggerAccess, { workspaceId, channelId }: RoutineDefinition) =>
  visibleChannel(request, workspaceId, channelId).catch(() => undefined);

async function saveAndBind(
  { config, identity, routines, env, agent, principal, who, surface }: TriggerAccess,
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
    saveSurface: surface, sourceVisibility: 'unknown', idempotencyKey,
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
export const boundAsSaved = (routine: RoutineDefinition, reference: AgentScheduleReference) =>
  reference.boundRoutineVersion === (routine.authorityBindingVersion ?? routine.version);

export function triggerStatus(request: TriggerAccess, { routine, reference }: Trigger, channel: SlackChannel | undefined, source: KeptEventSource | undefined) {
  const owner = reference.runsAsMembershipId === request.principal.membershipId;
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
    actions: {
      edit: Boolean(owner && channel),
      replaceSecret: Boolean(owner && channel) && request.available,
      pause: routine.state === 'active',
      // A run that was refused leaves it turned off, not paused.
      resume: Boolean(channel) && routine.state !== 'active' && reference.state === 'active' && boundAsSaved(routine, reference),
      delete: true,
    },
  } as const;
}
