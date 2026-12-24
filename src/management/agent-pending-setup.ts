/**
 * Reading and changing the setup that waits on an Agent a recipe created, and
 * starting its schedules (docs/design/agent-recipes.md, "Setup that waits on
 * the Agent"). The stores hold each step's transaction and its fence; this
 * module makes the checks a start needs and runs the steps in order.
 *
 * Every read and every write first reconciles an unresolved start, so no
 * caller ever acts on a record whose start is half done. Reconcile acts for
 * the member the start froze, never for the caller.
 */
import { createHash, randomUUID } from 'node:crypto';

import { canEditAgent } from '../auth/permissions.ts';
import type {
  AgentPendingSetupActivation,
  AgentPendingSetupRead,
  StoredAgentPendingSetup,
} from '../config/agent-pending-setup.ts';
import { UnknownAgentError } from '../config/errors.ts';
import { resolveConnectorCatalogPreset } from '../config/presets.ts';
import type { ConfigStore } from '../config/store.ts';
import type { ConnectionAccount, CustomAgentConfig } from '../config/types.ts';
import { resolveEffectiveConnectionAccounts } from '../connections/runtime.ts';
import type { IdentityStore, OrganizationRole } from '../identity/types.ts';
import { requireActiveMembership, RoutineAuthorityError } from '../routines/agent-authority.ts';
import { recipeRoutineId } from '../routines/ids.ts';
import type { RoutineStore } from '../routines/types.ts';
import type { MemberChannelView } from '../slack/agent-access.ts';

export type AgentPendingSetupRefusal =
  /** The caller is not the Agent's creator, is no longer an active member, or may no longer edit the Agent. */
  | 'forbidden'
  /** The Agent changed while the request ran, or a start is still unresolved. The caller reads again. */
  | 'conflict'
  /** The Agent is archived or turned off. */
  | 'agent_unavailable'
  /** No Channel is chosen, the conversation is not a Channel a schedule may post to, or the caller may not post there. */
  | 'channel_unavailable'
  /** The Agent does not answer in the chosen Channel yet. */
  | 'agent_not_in_channel'
  /** Slack could not confirm the Channel, so nothing was started. */
  | 'slack_unavailable'
  | 'scheduling_unavailable'
  | 'not_found';

export class AgentPendingSetupError extends Error {
  readonly name = 'AgentPendingSetupError';

  constructor(readonly code: AgentPendingSetupRefusal) {
    super(`Agent pending setup: ${code}`);
  }
}

/** The person a request acts for. Their membership and role are read again from the identity store, never taken from here. */
export interface AgentPendingSetupActor {
  membershipId: string;
  /** A plugin confirmation may only change the checklist it previewed. */
  expectedRevision?: number;
  expectedAccess?: string;
}

export interface AgentPendingSetupDependencies {
  config: Pick<
    ConfigStore,
    | 'getAgent' | 'getAgentPendingSetup' | 'updateAgentPendingSetup' | 'getChannel'
    | 'listAgentChannelGrants' | 'listConnectionAccounts' | 'listAgentConnectionBindings'
  >;
  routines: Pick<RoutineStore, 'saveRecipeRoutineInactive' | 'activateRecipeRoutine' | 'releaseRecipeRoutines'>;
  identity: IdentityStore;
  /**
   * Whether one person may have a schedule of this Agent post to a
   * conversation, read from Slack now (slack/schedule-channel-view.ts): `shown` only
   * for a Channel of this workspace that is neither archived nor frozen, and
   * that the person is in unless they configure the workspace. A DM, a group
   * DM and any other conversation are `hidden`. `starting` is a start or its
   * reconcile, which also needs a bot of the Agent in the Channel; choosing a
   * Channel and showing it do not, because the Agent joins it afterwards.
   */
  channelView(input: {
    workspaceId: string;
    channelId: string;
    slackUserId: string;
    role: OrganizationRole;
    agent: CustomAgentConfig;
    starting: boolean;
  }): Promise<MemberChannelView>;
  schedulingAvailable(): boolean | Promise<boolean>;
  newActivationId?: () => string;
  /** Called between the steps of a start, so a test can stop a worker there. */
  betweenSteps?: (step: 'recorded' | 'saved', scheduleKey?: string) => void | Promise<void>;
}

type ServiceState = 'connected' | 'not_connected' | 'ambiguous';

/** The record with the state of each item, for the Agent's creator. It names no recipe, because the record holds none. */
export interface AgentPendingSetupView {
  agentRevision: number;
  channel?: {
    id: string;
    label?: string;
    /** The Agent answers there now. */
    agentAnswers: boolean;
    /** The creator may post schedules there now; undefined when Slack could not say. */
    creatorMayPost?: boolean;
  };
  services: Array<{ service: string; required: boolean; state: ServiceState }>;
  schedules: Array<{
    key: string;
    name: string;
    task: string;
    cron: string;
    timezone: string;
    post: 'always' | 'when_changed';
    /** The services this schedule still waits on: each is not connected, or more than one connection matches. */
    needs: Array<{ service: string; state: Exclude<ServiceState, 'connected'> }>;
  }>;
  /** A start is unresolved: Slack could not confirm its Channel just now. The next read finishes it. */
  starting: boolean;
}

export type AgentPendingSetupChange =
  | { kind: 'channel'; channelId: string }
  | { kind: 'remove_schedule'; key: string }
  /** Takes the listed accounts off the card. Waiting schedules stay until they start or are removed. */
  | { kind: 'dismiss' };

interface Member {
  membershipId: string;
  userId: string;
  slackUserId: string;
  role: OrganizationRole;
}

async function workspaceOf(deps: AgentPendingSetupDependencies): Promise<string> {
  const workspaceId = (await deps.identity.getOrganization())?.slackTeamId;
  if (!workspaceId) throw new AgentPendingSetupError('forbidden');
  return workspaceId;
}

async function activeMember(
  deps: AgentPendingSetupDependencies,
  membershipId: string,
  workspaceId: string,
): Promise<Member | undefined> {
  try {
    return { membershipId, ...await requireActiveMembership(deps.identity, membershipId, workspaceId) };
  } catch (error) {
    if (error instanceof RoutineAuthorityError) return undefined;
    throw error;
  }
}

/** The Agent's creator, while their membership is active and they may still edit the Agent. */
function isCreatorWhoMayEdit(member: Member | undefined, agent: CustomAgentConfig): member is Member {
  return member !== undefined && agent.kind === 'user' && Boolean(agent.creatorMembershipId) &&
    agent.creatorMembershipId === member.membershipId && canEditAgent(member, agent);
}

function matchesService(service: string, account: ConnectionAccount): boolean {
  const preset = resolveConnectorCatalogPreset(service);
  if (!preset || preset.id !== service) return false;
  const { policy } = account;
  if ('managedToolkit' in preset && policy.kind === 'managed') return policy.toolkit === preset.managedToolkit;
  return policy.kind !== 'managed' && policy.presetId === preset.id;
}

/** Each service's one usable connection on the Agent for this member, or why it has none. */
async function resolveServices(
  deps: AgentPendingSetupDependencies,
  agentId: string,
  workspaceId: string,
  membershipId: string,
  services: Iterable<string>,
): Promise<Map<string, { state: ServiceState; accountId?: string; access?: string }>> {
  const usable = (await resolveEffectiveConnectionAccounts({
    config: deps.config, workspaceId, agentId, actorMembershipId: membershipId,
  })).filter(({ account }) => account.lifecycle === 'ready');
  return new Map([...new Set(services)].map((service) => {
    const matches = usable.filter(({ account }) => matchesService(service, account));
    return [service, matches.length === 1
      ? {
        state: 'connected' as const, accountId: matches[0]!.account.id,
        access: createHash('sha256').update(JSON.stringify([matches[0]!.account.revision, matches[0]!.binding])).digest('hex'),
      }
      : { state: matches.length === 0 ? 'not_connected' as const : 'ambiguous' as const }];
  }));
}

async function agentAnswersIn(
  deps: AgentPendingSetupDependencies,
  agent: CustomAgentConfig,
  workspaceId: string,
  channelId: string,
): Promise<boolean> {
  if (!agent.enabled || agent.lifecycle === 'archived') return false;
  return (await deps.config.listAgentChannelGrants(workspaceId, channelId))
    .some((grant) => grant.agentId === agent.id && grant.status === 'active');
}

/**
 * The checks a start makes, for one member, now. Reconcile repeats them for
 * the member a start froze before it runs that start's steps again.
 */
async function startRefusal(
  deps: AgentPendingSetupDependencies,
  agent: CustomAgentConfig,
  member: Member | undefined,
  workspaceId: string,
  channelId: string | undefined,
): Promise<AgentPendingSetupRefusal | undefined> {
  if (!isCreatorWhoMayEdit(member, agent)) return 'forbidden';
  if (!agent.enabled || agent.lifecycle === 'archived') return 'agent_unavailable';
  if (!channelId || (await deps.config.getChannel(workspaceId, channelId))?.lifecycle === 'archived') return 'channel_unavailable';
  if (!await agentAnswersIn(deps, agent, workspaceId, channelId)) return 'agent_not_in_channel';
  const view = await deps.channelView({
    workspaceId, channelId, slackUserId: member.slackUserId, role: member.role, agent, starting: true,
  });
  if (view === 'unavailable') return 'slack_unavailable';
  return view === 'shown' ? undefined : 'channel_unavailable';
}

/**
 * Finishes or releases an unresolved start. Each schedule it still lists gets
 * the save and the activation again with the values the start froze; both are
 * safe to repeat. A schedule whose check now fails goes back to waiting, with
 * its inactive routine deleted. A step the store fenced means another request
 * resolved, cancelled or replaced the start, and this one stops.
 */
async function reconcile(
  deps: AgentPendingSetupDependencies,
  agentId: string,
  workspaceId: string,
  /** Collects each schedule this pass puts back to waiting, with why. */
  released?: AgentPendingSetupReleased[],
  preview?: AgentPendingSetupActor,
): Promise<AgentPendingSetupRead> {
  // A fenced pass means another request moved the start on: read again and help, a bounded number of times.
  for (let pass = 0; pass < RECONCILE_PASSES; pass += 1) {
    const read = await deps.config.getAgentPendingSetup(agentId);
    if (pass === 0 && preview) checkPreview(preview, read);
    const activation = read.pendingSetup?.activation;
    if (!activation || await runActivation(deps, agentId, workspaceId, activation, released) === 'blocked') return read;
  }
  return deps.config.getAgentPendingSetup(agentId);
}

const RECONCILE_PASSES = 8;

/** `blocked`: Slack could not confirm the Channel, so the start stays as it is. */
async function runActivation(
  deps: AgentPendingSetupDependencies,
  agentId: string,
  workspaceId: string,
  activation: AgentPendingSetupActivation,
  released?: AgentPendingSetupReleased[],
): Promise<'resolved' | 'fenced' | 'blocked'> {
  const fence = { agentId, activationId: activation.id };
  const agent = await deps.config.getAgent(agentId);
  const member = await activeMember(deps, activation.actorMembershipId, workspaceId);
  const refusal = await startRefusal(deps, agent, member, workspaceId, activation.channelId) ??
    (await deps.schedulingAvailable() ? undefined : 'scheduling_unavailable' as const);
  // Slack could not say: the start stays as it is, and the next read tries again.
  if (refusal === 'slack_unavailable') return 'blocked';
  // A start that names any routine but the ones derived for it is not one a start here records: no step
  // of it would ever run, so it is cancelled. The store removes only the routines it derives itself.
  const incarnation = agent.credentialIncarnation;
  const derived = incarnation !== undefined && activation.schedules.every(({ key, scheduleId }) =>
    scheduleId === recipeRoutineId(agentId, incarnation, activation.id, key));
  if (refusal || !member || !derived) {
    if ((await deps.routines.releaseRecipeRoutines(fence)).outcome === 'fenced') return 'fenced';
    const reason = releaseReason(refusal ?? 'forbidden');
    released?.push(...activation.schedules.map(({ key }) => ({ key, reason })));
    return 'resolved';
  }
  for (const { key, scheduleId } of activation.schedules) {
    const step = { ...fence, scheduleKey: key, routineId: scheduleId };
    const saved = await deps.routines.saveRecipeRoutineInactive({ ...step, workspaceId, actorUserId: member.userId });
    if (saved.outcome === 'fenced') return 'fenced';
    await deps.betweenSteps?.('saved', key);
    const activated = saved.outcome === 'refused' ? saved : await deps.routines.activateRecipeRoutine(step);
    if (activated.outcome === 'fenced') return 'fenced';
    if (activated.outcome === 'refused') {
      if ((await deps.routines.releaseRecipeRoutines({ ...fence, scheduleKeys: [key] })).outcome === 'fenced') return 'fenced';
      released?.push({ key, reason: releaseReason(activated.reason) });
    }
  }
  return 'resolved';
}

type Services = Awaited<ReturnType<typeof resolveServices>>;

function scheduleAccess(setup: StoredAgentPendingSetup, services: Services) {
  const assignments = setup.schedules.map(schedule => [schedule.key, schedule.services.map(key => services.get(key))]);
  return createHash('sha256').update(JSON.stringify(assignments)).digest('hex');
}

async function projectView(
  deps: AgentPendingSetupDependencies,
  agent: CustomAgentConfig,
  member: Member,
  workspaceId: string,
  read: AgentPendingSetupRead,
  resolved?: Services,
): Promise<AgentPendingSetupView | null> {
  const setup = read.pendingSetup;
  if (!setup) return null;
  const services = resolved ?? await resolveServices(deps, agent.id, workspaceId, member.membershipId, [
    ...setup.services.map(({ service }) => service),
    ...setup.schedules.flatMap((schedule) => schedule.services),
  ]);
  let channel: AgentPendingSetupView['channel'];
  if (setup.channelId) {
    const view = await deps.channelView({
      workspaceId, channelId: setup.channelId, slackUserId: member.slackUserId, role: member.role, agent, starting: false,
    });
    const label = view === 'shown' ? (await deps.config.getChannel(workspaceId, setup.channelId))?.label : undefined;
    channel = {
      id: setup.channelId,
      ...(label ? { label } : {}),
      agentAnswers: await agentAnswersIn(deps, agent, workspaceId, setup.channelId),
      ...(view === 'unavailable' ? {} : { creatorMayPost: view === 'shown' }),
    };
  }
  return {
    agentRevision: read.agentRevision,
    ...(channel ? { channel } : {}),
    services: setup.services.map(({ service, required }) => ({ service, required, state: services.get(service)!.state })),
    schedules: setup.schedules.map((schedule) => ({
      key: schedule.key,
      name: schedule.name,
      task: schedule.task,
      cron: schedule.cron,
      timezone: schedule.timezone,
      post: schedule.post,
      needs: schedule.services.flatMap((service) => {
        const { state } = services.get(service)!;
        return state === 'connected' ? [] : [{ service, state }];
      }),
    })),
    starting: setup.activation !== undefined,
  };
}

/** No schedule waits and every listed account is connected: nothing is left to do, so the record is cleared. */
async function clearWhenDone(
  deps: AgentPendingSetupDependencies,
  agentId: string,
  workspaceId: string,
  membershipId: string,
  read: AgentPendingSetupRead,
): Promise<AgentPendingSetupRead> {
  const setup = read.pendingSetup;
  if (!setup || setup.activation || setup.schedules.length > 0) return read;
  const services = await resolveServices(deps, agentId, workspaceId, membershipId, setup.services.map(({ service }) => service));
  if ([...services.values()].some(({ state }) => state !== 'connected')) return read;
  const cleared = await deps.config.updateAgentPendingSetup(agentId, null, read.agentRevision);
  return cleared.outcome === 'written' ? cleared : deps.config.getAgentPendingSetup(agentId);
}

async function creatorContext(deps: AgentPendingSetupDependencies, agentId: string, actor: AgentPendingSetupActor) {
  const workspaceId = await workspaceOf(deps);
  let agent: CustomAgentConfig;
  try {
    agent = await deps.config.getAgent(agentId);
  } catch (error) {
    if (error instanceof UnknownAgentError) throw new AgentPendingSetupError('not_found');
    throw error;
  }
  const member = await activeMember(deps, actor.membershipId, workspaceId);
  if (!isCreatorWhoMayEdit(member, agent)) throw new AgentPendingSetupError('forbidden');
  return { workspaceId, agent, member };
}

/** A preview cannot finish an earlier start or clear the checklist. */
export async function previewAgentPendingSetup(deps: AgentPendingSetupDependencies, agentId: string, actor: AgentPendingSetupActor) {
  const { workspaceId, member, agent } = await creatorContext(deps, agentId, actor);
  const read = await deps.config.getAgentPendingSetup(agentId);
  if (read.agentRevision !== agent.revision) throw new AgentPendingSetupError('conflict');
  const setup = read.pendingSetup;
  if (!setup) return null;
  const services = await resolveServices(deps, agentId, workspaceId, member.membershipId, [
    ...setup.services.map(({ service }) => service), ...setup.schedules.flatMap(schedule => schedule.services),
  ]);
  const view = await projectView(deps, agent, member, workspaceId, read, services);
  return view && { view, access: scheduleAccess(setup, services) };
}

function checkPreview(actor: AgentPendingSetupActor, read: AgentPendingSetupRead) {
  if (actor.expectedRevision !== undefined && actor.expectedRevision !== read.agentRevision) {
    throw new AgentPendingSetupError('conflict');
  }
}

/** The record and each item's state, for the creator only. Null when nothing waits. */
export async function readAgentPendingSetupView(
  deps: AgentPendingSetupDependencies,
  agentId: string,
  actor: AgentPendingSetupActor,
): Promise<AgentPendingSetupView | null> {
  const { workspaceId, member } = await creatorContext(deps, agentId, actor);
  const read = await clearWhenDone(deps, agentId, workspaceId, member.membershipId, await reconcile(deps, agentId, workspaceId, undefined, actor));
  return projectView(deps, await deps.config.getAgent(agentId), member, workspaceId, read);
}

export interface AgentPendingSetupStartResult {
  /** The schedules that waited when this request began and are live now. */
  started: string[];
  /** The schedules this request's start put back to waiting, and why; absent when none. */
  released?: AgentPendingSetupReleased[];
  pendingSetup: AgentPendingSetupView | null;
}

/**
 * Starts the waiting schedules whose accounts are connected, as the creator.
 * Joining a Channel never calls this: only the creator's own press does.
 */
export async function startAgentPendingSetup(
  deps: AgentPendingSetupDependencies,
  agentId: string,
  actor: AgentPendingSetupActor,
): Promise<AgentPendingSetupStartResult> {
  const { workspaceId, member } = await creatorContext(deps, agentId, actor);
  const initial = await deps.config.getAgentPendingSetup(agentId);
  checkPreview(actor, initial);
  const waitingBefore = new Set(initial.pendingSetup?.schedules.map(({ key }) => key));
  const released: AgentPendingSetupReleased[] = [];
  // A start that another request began is finished first: two presses make one set of routines.
  const read = await reconcile(deps, agentId, workspaceId, released, actor);
  checkPreview(actor, read);
  const finish = async (): Promise<AgentPendingSetupStartResult> => {
    const after = await clearWhenDone(deps, agentId, workspaceId, member.membershipId, await reconcile(deps, agentId, workspaceId, released));
    const waiting = new Set(after.pendingSetup?.schedules.map(({ key }) => key));
    // Only a schedule still waiting is reported, each once with its latest reason: one released and then started is live.
    const stillWaiting = [...new Map(released.map((entry) => [entry.key, entry])).values()].filter(({ key }) => waiting.has(key));
    return {
      started: [...waitingBefore].filter((key) => !waiting.has(key)),
      ...(stillWaiting.length ? { released: stillWaiting } : {}),
      pendingSetup: await projectView(deps, await deps.config.getAgent(agentId), member, workspaceId, after),
    };
  };
  const setup = read.pendingSetup;
  if (!setup || setup.activation || setup.schedules.length === 0) return finish();
  const agent = await deps.config.getAgent(agentId);
  if (agent.revision !== read.agentRevision) throw new AgentPendingSetupError('conflict');
  const refusal = await startRefusal(deps, agent, member, workspaceId, setup.channelId);
  if (refusal) throw new AgentPendingSetupError(refusal);
  if (!await deps.schedulingAvailable()) throw new AgentPendingSetupError('scheduling_unavailable');
  const services = await resolveServices(
    deps, agentId, workspaceId, member.membershipId, setup.schedules.flatMap((schedule) => schedule.services),
  );
  const activationId = (deps.newActivationId ?? (() => `activation_${randomUUID().replaceAll('-', '')}`))();
  // A routine's ID names this start, so no two starts can share a routine and one start makes each schedule once.
  // The stores derive the same ID and refuse any other.
  const incarnation = agent.credentialIncarnation;
  if (!incarnation) throw new AgentPendingSetupError('agent_unavailable');
  const schedules = setup.schedules.flatMap((schedule) => {
    const accounts = schedule.services.map((service) => services.get(service)!.accountId);
    return accounts.every((id): id is string => id !== undefined)
      ? [{ key: schedule.key, scheduleId: recipeRoutineId(agentId, incarnation, activationId, schedule.key), requiredConnectionAccountIds: [...new Set(accounts)].sort() }]
      : [];
  });
  // A schedule whose account is not connected stays waiting. It never starts without it, and never in a DM.
  if (actor.expectedAccess && actor.expectedAccess !== scheduleAccess(setup, services)) throw new AgentPendingSetupError('conflict');
  if (schedules.length === 0) return finish();
  const recorded = await deps.config.updateAgentPendingSetup(agentId, {
    ...setup,
    activation: { id: activationId, channelId: setup.channelId!, actorMembershipId: member.membershipId, schedules },
  }, read.agentRevision);
  // Another start, or a change, won the write. Its start is finished by the reconcile below.
  if (recorded.outcome === 'refused' && recorded.reason !== 'revision_conflict' && recorded.reason !== 'activation_unresolved') {
    throw new AgentPendingSetupError('conflict');
  }
  await deps.betweenSteps?.('recorded');
  const result = await finish();
  // The write lost to something that started nothing, such as an edit of the Agent: this press did not start either, so it says so.
  if (recorded.outcome === 'refused' && result.started.length === 0) throw new AgentPendingSetupError('conflict');
  return result;
}

/**
 * Why a schedule a start held went back to waiting, said in terms the creator
 * can act on. `interrupted` covers a waiting routine that changed under the
 * start, such as one turned off or deleted, and anything else: start again.
 */
export type AgentPendingSetupReleaseReason =
  | 'capacity'
  | 'schedule_invalid'
  | 'connection_unavailable'
  | 'channel_unavailable'
  | 'agent_unavailable'
  | 'interrupted';

/** A schedule this request's start put back to waiting, and why. */
export interface AgentPendingSetupReleased {
  key: string;
  reason: AgentPendingSetupReleaseReason;
}

const CAPACITY_REFUSALS = new Set(['routine_active_limit', 'routine_channel_limit', 'routine_scheduled_capacity', 'routine_cluster_capacity']);
const SCHEDULE_REFUSALS = new Set([
  'routine_invalid_schedule', 'routine_invalid_timezone', 'routine_nonexistent_local_time', 'routine_schedule_exhausted',
  'routine_schedule_out_of_range', 'routine_schedule_too_frequent',
]);

/** A store refusal of one schedule, or a refusal of the whole start, as the reason the creator reads. */
function releaseReason(refusal: string): AgentPendingSetupReleaseReason {
  if (CAPACITY_REFUSALS.has(refusal)) return 'capacity';
  if (SCHEDULE_REFUSALS.has(refusal)) return 'schedule_invalid';
  if (refusal === 'routine_recipe_connection_unavailable') return 'connection_unavailable';
  if (refusal === 'routine_recipe_channel_unavailable' || refusal === 'channel_unavailable' ||
      refusal === 'agent_not_in_channel') return 'channel_unavailable';
  if (refusal === 'routine_recipe_agent_unavailable' || refusal === 'agent_unavailable') return 'agent_unavailable';
  return 'interrupted';
}

export interface AgentPendingSetupChangeResult {
  /** Schedules an unresolved start made live before this change applied; they keep where they post. */
  startedBeforeChange: string[];
  pendingSetup: AgentPendingSetupView | null;
}

/** Chooses another Channel, removes a waiting schedule, or dismisses the listed accounts. Refused while a start is unresolved. */
export async function changeAgentPendingSetup(
  deps: AgentPendingSetupDependencies,
  agentId: string,
  actor: AgentPendingSetupActor,
  change: AgentPendingSetupChange,
): Promise<AgentPendingSetupChangeResult> {
  const { workspaceId, member, agent } = await creatorContext(deps, agentId, actor);
  const before = await deps.config.getAgentPendingSetup(agentId);
  checkPreview(actor, before);
  const read = await reconcile(deps, agentId, workspaceId, undefined, actor);
  checkPreview(actor, read);
  const setup = read.pendingSetup;
  if (!setup) throw new AgentPendingSetupError('not_found');
  if (setup.activation) throw new AgentPendingSetupError('conflict');
  const waiting = new Set(setup.schedules.map(({ key }) => key));
  const startedBeforeChange = before.pendingSetup?.activation
    ? before.pendingSetup.schedules.map(({ key }) => key).filter((key) => !waiting.has(key))
    : [];
  let next: StoredAgentPendingSetup;
  if (change.kind === 'channel') {
    if ((await deps.config.getChannel(workspaceId, change.channelId))?.lifecycle === 'archived') {
      throw new AgentPendingSetupError('channel_unavailable');
    }
    const view = await deps.channelView({
      workspaceId, channelId: change.channelId, slackUserId: member.slackUserId, role: member.role, agent, starting: false,
    });
    if (view === 'unavailable') throw new AgentPendingSetupError('slack_unavailable');
    if (view !== 'shown') throw new AgentPendingSetupError('channel_unavailable');
    next = { ...setup, channelId: change.channelId };
  } else if (change.kind === 'remove_schedule') {
    // Only a waiting schedule is removed here. Once it started it is an ordinary schedule, deleted as one.
    if (!waiting.has(change.key)) throw new AgentPendingSetupError('not_found');
    next = { ...setup, schedules: setup.schedules.filter(({ key }) => key !== change.key) };
  } else {
    next = { ...setup, services: [] };
  }
  const written = await deps.config.updateAgentPendingSetup(agentId, next, read.agentRevision);
  if (written.outcome === 'refused') throw new AgentPendingSetupError('conflict');
  const after = await clearWhenDone(deps, agentId, workspaceId, member.membershipId, written);
  return {
    startedBeforeChange,
    pendingSetup: await projectView(deps, await deps.config.getAgent(agentId), member, workspaceId, after),
  };
}

/**
 * The creator cancels a start that stays unresolved, as one does while Slack
 * cannot confirm its Channel: its inactive routines are deleted, and its
 * schedules wait again. A schedule the start already made live stays live. A
 * start already resolved leaves nothing to cancel, and the record is returned
 * as it is.
 */
export async function cancelAgentPendingSetupStartAsCreator(
  deps: AgentPendingSetupDependencies,
  agentId: string,
  actor: AgentPendingSetupActor,
): Promise<{ pendingSetup: AgentPendingSetupView | null }> {
  const { workspaceId, member } = await creatorContext(deps, agentId, actor);
  const read = await cancelAgentPendingSetupStart(deps, agentId, actor);
  // A fenced release means another request resolved or replaced the start: the next read says what it holds.
  if (read.pendingSetup?.activation) throw new AgentPendingSetupError('conflict');
  return { pendingSetup: await projectView(deps, await deps.config.getAgent(agentId), member, workspaceId, read) };
}

/** Cancels an unresolved start: its inactive routines are deleted, and its schedules wait again. */
export async function cancelAgentPendingSetupStart(
  deps: Pick<AgentPendingSetupDependencies, 'config' | 'routines'>,
  agentId: string,
  actor?: AgentPendingSetupActor,
): Promise<AgentPendingSetupRead> {
  const read = await deps.config.getAgentPendingSetup(agentId);
  if (actor) checkPreview(actor, read);
  const activation = read.pendingSetup?.activation;
  if (!activation) return read;
  const released = await deps.routines.releaseRecipeRoutines({ agentId, activationId: activation.id });
  return released.outcome === 'released' ? released.setup : deps.config.getAgentPendingSetup(agentId);
}
