import { NamedError } from '../core-error.ts';
import { createHash, randomUUID } from 'node:crypto';

import { canEditAgent } from '../auth/permissions.ts';
import { ModelResolutionError } from '../config/errors.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { getConfigStore, getIdentityStore, getSettingsStore, type PlatformEnv } from '../config/state-backend.ts';
import { assignmentModelReader, resolveModelPolicyForAssignment } from '../config/model-policy.ts';
import { type ConfigStore } from '../config/store.ts';
import type {
  AgentChannelGrant,
  AgentScheduleReference,
  CustomAgentConfig,
  ResolvedAssignment,
} from '../config/types.ts';
import {
  projectEffectiveConnectionAccounts,
  projectRecoverableConnectionAccounts,
  resolveEffectiveConnectionAccounts,
} from '../connections/runtime.ts';
import type { EffectiveConnectionAccount } from '../connections/types.ts';
import type { IdentityStore, OrganizationRole } from '../identity/types.ts';
import { admitWorkspaceTurn } from '../slack/workspace-turn-host.ts';
import { isEventTriggerId, routineDestinationBindingDigest } from './ids.ts';
import type { RoutineDefinition } from './types.ts';

type RoutineAuthorityFailure =
  | 'schedule_authority_missing'
  | 'agent_unavailable'
  | 'destination_unavailable'
  | 'creator_ineligible'
  | 'connection_unavailable';

export class RoutineAuthorityError extends NamedError {
  constructor(
    readonly reason: RoutineAuthorityFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface ResolvedRoutineAuthority {
  engine?: { resolvedModel: ReturnType<typeof import('../agents/engine-route.ts').engineRuntimeModel> };
  reference: AgentScheduleReference;
  agent: CustomAgentConfig;
  /** The Agent's Channel grants in the schedule's workspace, which decide who may DM it. */
  agentGrants: AgentChannelGrant[];
  assignment: ResolvedAssignment & { model: string; modelAttribution: NonNullable<ResolvedAssignment['modelAttribution']> };
  actorSlackUserId: string;
  actorRole: OrganizationRole;
  /** The runs-as member's Chickpea user, whom a save's revision names. */
  actorUserId?: string;
  effectiveConnections: EffectiveConnectionAccount[];
}

/** Omission preserves a saved set; it never means all currently mounted accounts. */
export function selectScheduleConnectionAccounts(
  requested: readonly string[] | undefined,
  previous: readonly string[] | undefined,
  eligible: readonly EffectiveConnectionAccount[],
  requirePreservedEligibility = false,
): string[] {
  if (requested === undefined && previous === undefined) {
    throw new RoutineAuthorityError('connection_unavailable',
      'Declare the accounts required by this schedule, including an empty list for work without connections.');
  }
  const ids = [...new Set(requested ?? previous!)].sort();
  if (requested !== undefined || requirePreservedEligibility) {
    const available = new Set(eligible.filter(({ account }) => requested === undefined || account.lifecycle === 'ready')
      .map(({ account }) => account.id));
    if (ids.some((id) => !available.has(id))) {
      throw new RoutineAuthorityError('connection_unavailable',
        'A required account is unavailable. Select an eligible account explicitly; accounts are never substituted.');
    }
  }
  return ids;
}

interface RoutineAuthorityCheckInput {
  routine: Pick<RoutineDefinition, 'id' | 'workspaceId' | 'channelId' | 'destination'>;
  assignment: ResolvedAssignment;
  actorMembershipId: string;
  env: PlatformEnv | undefined;
  /** The routine version the save binds: 1 for a creation, the next version for an edit. */
  bindingVersion: number;
}

/** Bind a saved schedule to the Agent and canonical member that created it. */
export async function bindRoutineAgentAuthority(input: Omit<RoutineAuthorityCheckInput, 'bindingVersion'> & {
  routine: RoutineDefinition;
  authorityReceiptId?: string;
  requiredConnectionAccountIds?: string[];
}, dependencies: { config?: ConfigStore; identity?: IdentityStore } = {}): Promise<AgentScheduleReference> {
  const config = dependencies.config ?? getConfigStore(input.env);
  const bindingVersion = input.routine.authorityBindingVersion ?? input.routine.version;
  const { current, destinationBindingDigest } = await checkRoutineAgentAuthority(
    { ...input, bindingVersion },
    dependencies,
  );
  // A save retry must not replace a later save's requirements or re-resolve
  // account choices after its own binding completed.
  if (current?.boundRoutineVersion !== undefined && current.boundRoutineVersion >= bindingVersion) return current;
  const runsAsMembershipId = current?.runsAsMembershipId ?? input.actorMembershipId;
  const [accounts, bindings] = await Promise.all([
    config.listConnectionAccounts(input.routine.workspaceId),
    config.listAgentConnectionBindings(input.assignment.agentId),
  ]);
  const effectiveConnections = projectEffectiveConnectionAccounts(
    accounts,
    bindings,
    runsAsMembershipId,
  );
  const requiredConnectionAccountIds = selectScheduleConnectionAccounts(
    input.requiredConnectionAccountIds, current?.requiredConnectionAccountIds, effectiveConnections,
  );
  const available = new Set(effectiveConnections.map(({ account }) => account.id));
  const connectionPauseAccountIds = requiredConnectionAccountIds.filter((id) => !available.has(id));
  return config.putAgentScheduleReference({
    scheduleId: input.routine.id,
    agentId: input.assignment.agentId,
    workspaceId: input.routine.workspaceId,
    channelId: input.routine.channelId,
    destinationKind: input.routine.destination.kind,
    destinationBindingDigest,
    createdByMembershipId: current?.createdByMembershipId ?? input.actorMembershipId,
    runsAsMembershipId,
    authorityReceiptId: current?.authorityReceiptId ?? input.authorityReceiptId ?? authorityReceiptId(
      input.routine.id,
      input.actorMembershipId,
    ),
    requiredConnectionAccountIds,
    boundRoutineVersion: bindingVersion,
    ...(connectionPauseAccountIds.length > 0 ? { connectionPauseAccountIds } : {}),
    ...(connectionPauseAccountIds.length > 0 && current?.connectionPausePreservesState
      ? { connectionPausePreservesState: true }
      : {}),
    state: current?.state === 'archived'
      ? 'archived'
      : connectionPauseAccountIds.length > 0 || current?.connectionPausePreservesState ||
        // A trigger cannot be handed over, so its owner's edit, checked anew above, is what mends it.
        (current?.state === 'needs_attention' && !current.connectionPauseAccountIds?.length && !isEventTriggerId(input.routine.id))
        ? 'needs_attention' : 'active',
  }, current?.revision ?? 0);
}

export async function checkRoutineAgentAuthority(
  input: RoutineAuthorityCheckInput,
  dependencies: { config?: ConfigStore; identity?: IdentityStore } = {},
): Promise<{ current: AgentScheduleReference | undefined; destinationBindingDigest: string | null }> {
  if (
    input.routine.workspaceId !== input.assignment.workspaceId ||
    input.routine.channelId !== input.assignment.channelId
  ) {
    throw new RoutineAuthorityError('destination_unavailable', 'Schedule destination does not match the admitted Agent.');
  }
  const config = dependencies.config ?? getConfigStore(input.env);
  const identity = dependencies.identity ?? getIdentityStore(input.env);
  const directDestination = input.routine.destination.kind === 'direct_thread'
    ? input.routine.destination
    : undefined;
  const direct = directDestination !== undefined;
  if (
    directDestination && (
      input.routine.channelId !== directDestination.conversationId ||
      input.actorMembershipId !== directDestination.ownerMembershipId
    )
  ) {
    throw new RoutineAuthorityError(
      'creator_ineligible',
      'A direct schedule stays bound to the member who owns its destination.',
    );
  }
  await requireActiveMembership(identity, input.actorMembershipId, input.routine.workspaceId);
  if (direct) {
    const agent = await config.getAgent(input.assignment.agentId).catch(() => undefined);
    if (
      !agent || !isActiveUserAgent(agent) ||
      !isActiveUserAgent(input.assignment.agent) ||
      agent.id !== input.assignment.agent.id
    ) {
      throw new RoutineAuthorityError(
        'agent_unavailable',
        'Direct schedules require an active user Agent.',
      );
    }
  } else {
    const grants = await config.listAgentChannelGrants(input.routine.workspaceId, input.routine.channelId);
    if (!grants.some((grant) =>
      grant.agentId === input.assignment.agentId && grant.status === 'active'
    )) {
      throw new RoutineAuthorityError(
        'destination_unavailable',
        'The Agent no longer has access to the schedule destination.',
      );
    }
  }
  const current = await config.getAgentScheduleReference(input.routine.id);
  // Only a creation binds a routine that has no reference yet. A saved routine
  // without one belongs to no Agent, and nobody's edit may claim it.
  if (!current && input.bindingVersion > 1) {
    throw new RoutineAuthorityError('schedule_authority_missing', 'This schedule needs an active Runs as assignment.');
  }
  if (current && current.agentId !== input.assignment.agentId) {
    throw new RoutineAuthorityError('agent_unavailable', 'A schedule cannot silently move to another Agent.');
  }
  if (current && current.runsAsMembershipId !== input.actorMembershipId) {
    throw new RoutineAuthorityError(
      'creator_ineligible',
      'Only the Runs as member can edit this schedule until its authority is explicitly reassigned.',
    );
  }
  const destinationBindingDigest = direct
    ? routineDestinationBindingDigest(
        input.routine.id,
        input.routine.workspaceId,
        directDestination!,
      )
    : null;
  if (current && (
    current.destinationKind !== input.routine.destination.kind ||
    current.destinationBindingDigest !== destinationBindingDigest ||
    (directDestination && (
      current.createdByMembershipId !== directDestination.ownerMembershipId ||
      current.runsAsMembershipId !== directDestination.ownerMembershipId
    ))
  )) {
    throw new RoutineAuthorityError(
      'destination_unavailable',
      'The saved schedule authority no longer matches its destination.',
    );
  }
  return { current, destinationBindingDigest };
}

/** Pauses a Runs as repair resumes: the schedule stopped because its authority broke. */
export const AUTHORITY_PAUSE_REASONS: ReadonlySet<string> = new Set([
  'schedule_authority_missing',
  'assignment_missing',
  'creator_ineligible',
  'credential_unavailable',
]);

/** Reassignment is the only operation allowed to change a schedule's Runs as actor. */
export async function reassignRoutineAgentAuthority(input: {
  scheduleId: string;
  runsAsMembershipId: string;
  receiptId?: string;
  requiredConnectionAccountIds?: string[];
  config: ConfigStore;
  identity: IdentityStore;
}): Promise<AgentScheduleReference> {
  const current = await input.config.getAgentScheduleReference(input.scheduleId);
  if (!current) {
    throw new RoutineAuthorityError('schedule_authority_missing', 'Schedule authority is unavailable.');
  }
  if (current.destinationKind === 'direct_thread') {
    throw new RoutineAuthorityError(
      'creator_ineligible',
      'A direct schedule cannot move to another Runs as member.',
    );
  }
  const agent = await input.config.getAgent(current.agentId);
  if (agent.lifecycle === 'archived') {
    throw new RoutineAuthorityError(
      'agent_unavailable',
      'Restore the Agent before changing its Runs as authority.',
    );
  }
  await requireActiveMembership(input.identity, input.runsAsMembershipId, current.workspaceId);
  const [accounts, bindings] = await Promise.all([
    input.config.listConnectionAccounts(current.workspaceId),
    input.config.listAgentConnectionBindings(current.agentId),
  ]);
  const recoverableConnections = projectRecoverableConnectionAccounts(
    accounts,
    bindings,
    input.runsAsMembershipId,
  );
  const requiredConnectionAccountIds = selectScheduleConnectionAccounts(
    input.requiredConnectionAccountIds, current.requiredConnectionAccountIds, recoverableConnections,
    true,
  );
  const requiredConnections = recoverableConnections.filter(({ account }) =>
    requiredConnectionAccountIds.includes(account.id));
  const connectionPauseAccountIds = requiredConnections
    .filter(({ account }) => account.lifecycle !== 'ready')
    .map(({ account }) => account.id);
  const connectionPausePreservesState = connectionPauseAccountIds.length > 0 && (
    current.connectionPausePreservesState === true ||
    (current.connectionPauseAccountIds?.length ?? 0) === 0 && current.state !== 'active'
  );
  const {
    connectionPauseAccountIds: _connectionPauseAccountIds,
    connectionPausePreservesState: _connectionPausePreservesState,
    ...currentWithoutPause
  } = current;
  return input.config.putAgentScheduleReference({
    ...currentWithoutPause,
    runsAsMembershipId: input.runsAsMembershipId,
    authorityReceiptId: input.receiptId ?? `schedule_authority_${randomUUID().replaceAll('-', '')}`,
    requiredConnectionAccountIds: requiredConnections.map(({ account }) => account.id),
    ...(connectionPauseAccountIds.length > 0 ? { connectionPauseAccountIds } : {}),
    ...(connectionPausePreservesState ? { connectionPausePreservesState: true } : {}),
    state: current.state === 'archived'
      ? 'archived'
      : connectionPauseAccountIds.length > 0 ? 'needs_attention' : 'active',
  }, current.revision);
}

/** Chickpea-only ownership change for a direct schedule; the private destination stays immutable. */
export async function reassignDirectRoutineAgent(input: {
  scheduleId: string;
  agentId: string;
  ownerMembershipId: string;
  receiptId?: string;
  requiredConnectionAccountIds?: string[];
  config: ConfigStore;
  identity: IdentityStore;
}): Promise<AgentScheduleReference> {
  const current = await input.config.getAgentScheduleReference(input.scheduleId);
  if (!current || current.destinationKind !== 'direct_thread' ||
      current.createdByMembershipId !== input.ownerMembershipId ||
      current.runsAsMembershipId !== input.ownerMembershipId) {
    throw new RoutineAuthorityError('schedule_authority_missing', 'Direct schedule authority is unavailable.');
  }
  await requireActiveMembership(input.identity, input.ownerMembershipId, current.workspaceId);
  const agent = await input.config.getAgent(input.agentId).catch(() => undefined);
  if (!agent || !isActiveUserAgent(agent)) {
    throw new RoutineAuthorityError('agent_unavailable', 'The replacement user Agent is unavailable.');
  }
  const [accounts, bindings] = await Promise.all([
    input.config.listConnectionAccounts(current.workspaceId),
    input.config.listAgentConnectionBindings(agent.id),
  ]);
  const recoverable = projectRecoverableConnectionAccounts(
    accounts,
    bindings,
    input.ownerMembershipId,
  );
  const requiredConnectionAccountIds = selectScheduleConnectionAccounts(
    input.requiredConnectionAccountIds, current.requiredConnectionAccountIds, recoverable, true,
  );
  const connectionPauseAccountIds = recoverable
    .filter(({ account }) => requiredConnectionAccountIds.includes(account.id) && account.lifecycle !== 'ready')
    .map(({ account }) => account.id);
  const {
    connectionPauseAccountIds: _connectionPauseAccountIds,
    connectionPausePreservesState: _connectionPausePreservesState,
    ...stable
  } = current;
  return input.config.putAgentScheduleReference({
    ...stable,
    agentId: agent.id,
    authorityReceiptId: input.receiptId ?? `schedule_authority_${randomUUID().replaceAll('-', '')}`,
    requiredConnectionAccountIds,
    ...(connectionPauseAccountIds.length > 0 ? { connectionPauseAccountIds } : {}),
    state: current.state === 'archived'
      ? 'archived'
      : connectionPauseAccountIds.length > 0 ? 'needs_attention' : 'active',
  }, current.revision);
}

/** Re-read every authority input immediately before an unattended run. */
export async function resolveRoutineAgentAuthority(
  routine: RoutineDefinition,
  env: PlatformEnv | undefined,
  dependencies: { config?: ConfigStore; identity?: IdentityStore; settings?: SettingsStore; initialData?: unknown; notice?: boolean } = {},
): Promise<ResolvedRoutineAuthority> {
  const config = dependencies.config ?? getConfigStore(env);
  const identity = dependencies.identity ?? getIdentityStore(env);
  const settings = dependencies.settings ?? (env ? getSettingsStore(env) : undefined);
  const reference = await config.getAgentScheduleReference(routine.id);
  if (!reference || reference.state !== 'active' ||
      (routine.authorityBindingVersion !== undefined &&
        reference.boundRoutineVersion !== routine.authorityBindingVersion) ||
      (routine.authorityBindingVersion === undefined && reference?.boundRoutineVersion !== undefined &&
        reference.boundRoutineVersion > routine.version)) {
    throw new RoutineAuthorityError('schedule_authority_missing', 'This schedule needs an active Runs as assignment.');
  }
  if (
    reference.workspaceId !== routine.workspaceId ||
    reference.channelId !== routine.channelId
  ) {
    throw new RoutineAuthorityError('destination_unavailable', 'The schedule destination changed.');
  }
  const directDestination = routine.destination.kind === 'direct_thread'
    ? routine.destination
    : undefined;
  const direct = directDestination !== undefined;
  const destinationBindingDigest = direct
    ? routineDestinationBindingDigest(routine.id, routine.workspaceId, directDestination!)
    : null;
  if (
    reference.destinationKind !== routine.destination.kind ||
    reference.destinationBindingDigest !== destinationBindingDigest ||
    (directDestination && (
      routine.channelId !== directDestination.conversationId ||
      reference.createdByMembershipId !== directDestination.ownerMembershipId ||
      reference.runsAsMembershipId !== directDestination.ownerMembershipId
    ))
  ) {
    throw new RoutineAuthorityError('destination_unavailable', 'The schedule destination changed.');
  }
  return resolveReferenceAuthority(reference, env, { ...dependencies, config, identity, settings, purpose: dependencies.notice ? 'notice' : 'occurrence', event: isEventTriggerId(routine.id) });
}

/**
 * What a run may use, from whom it runs as, its Agent and its place. A
 * preview of a trigger nobody saved asks with the reference it would be saved
 * with, so it is refused wherever its real run would be.
 */
export async function resolveReferenceAuthority(
  reference: AgentScheduleReference,
  env: PlatformEnv | undefined,
  { config, identity, settings, initialData, event, purpose }: {
    config: ConfigStore; identity: IdentityStore; settings: SettingsStore | undefined; initialData?: unknown;
    purpose?: 'occurrence' | 'notice';
    /** Started by an event, not by a time. */
    event: boolean;
  },
): Promise<ResolvedRoutineAuthority> {
  const direct = reference.destinationKind === 'direct_thread';
  const agent = await config.getAgent(reference.agentId).catch(() => undefined);
  if (!agent || !agent.enabled || agent.lifecycle === 'archived' || (direct && !isActiveUserAgent(agent))) {
    throw new RoutineAuthorityError('agent_unavailable', 'The schedule Agent is unavailable.');
  }
  const agentGrants = (await config.listAgentChannelGrants(reference.workspaceId))
    .filter((grant) => grant.agentId === reference.agentId);
  if (!direct && !agentGrants.some((grant) =>
    grant.channelId === reference.channelId && grant.status === 'active')) {
    throw new RoutineAuthorityError('destination_unavailable', 'The Agent no longer has access to the destination Channel.');
  }
  const { slackUserId: actorSlackUserId, userId: actorUserId, role: actorRole } = await requireActiveMembership(
    identity,
    reference.runsAsMembershipId,
    reference.workspaceId,
  );
  // Stopping a trigger takes the right to edit its Agent, so none acts for a member who has lost that right.
  if (event && !canEditAgent({ role: actorRole, membershipId: reference.runsAsMembershipId }, agent)) {
    throw new RoutineAuthorityError('creator_ineligible', 'The member this trigger runs as may no longer edit its Agent.');
  }
  const effectiveConnections = await resolveEffectiveConnectionAccounts({
    config,
    workspaceId: reference.workspaceId,
    agentId: reference.agentId,
    actorMembershipId: reference.runsAsMembershipId,
  });
  const available = new Set(effectiveConnections.map(({ account }) => account.id));
  if (reference.requiredConnectionAccountIds.some((id) => !available.has(id))) {
    throw new RoutineAuthorityError('connection_unavailable', 'A required connection is no longer available to the Runs as member.');
  }
  const base = { workspaceId: reference.workspaceId, channelId: reference.channelId, agentId: agent.id, agent };
  const frozen = initialData as import('../agents/routine-execution-data.ts').RoutineExecutionInitialData | undefined;
  let selection: Pick<ResolvedRoutineAuthority, 'assignment' | 'engine'>;
  if (frozen?.runtimePlan?.modelRoute || frozen?.runtimePlan?.runtimeModelRoute?.source === 'native_engine') {
    selection = { assignment: (await import('./engine-dispatch.ts')).frozenAssignment(base, frozen) };
  } else {
    const reader = assignmentModelReader(config);
    const installation = await reader.getWorkspaceInstallation(base.workspaceId);
    if (!installation) throw new ModelResolutionError('Workspace model policy is unavailable. Repair Slack setup.');
    const policy = await resolveModelPolicyForAssignment(base, reader, settings, process.env, installation, env);
    // A notice needs the live destination and speaker, never a model credential.
    if (purpose === 'notice') return { reference, agent, agentGrants, assignment: policy,
      actorSlackUserId, actorRole, actorUserId, effectiveConnections: [] };
    // An old envelope without a frozen model route is still a dispatched
    // run. Only a new occurrence or preview may choose the workspace host.
    const workspace = initialData === undefined ? await admitWorkspaceTurn(policy, env) : undefined;
    if (workspace) {
      if (!workspace.workspaceTurnKey || installation.runtimeContract !== 'chickpea-v1' ||
          installation.health === 'revoked' || installation.workspaceId !== reference.workspaceId) {
        throw (await import('../config/installation-model-access.ts')).providerSetupRequired('google', true);
      }
      selection = { assignment: { ...policy, runtimeContract: installation.runtimeContract,
        modelUnavailable: true, workspaceTurnKey: workspace.workspaceTurnKey } };
    } else {
      // Only an explicit ordinary choice (or no applicable host) reaches
      // ordinary routing. A failed lookup must never elect the API payer.
      const { routeAssignment } = await import('../config/model-routing.ts');
      const assignment = await routeAssignment(policy, reader, env, purpose);
      const route = assignment.modelRoute;
      if (assignment.modelUnavailable || !route) {
        throw (await import('../config/installation-model-access.ts')).providerSetupRequired(policy.model.split('/')[0]!, true);
      }
      selection = { assignment: { ...assignment, model: policy.model },
        ...(route.harness === 'standard' ? {} : { engine: {
          resolvedModel: (await import('../agents/engine-route.ts')).engineRuntimeModel({ engine: route.harness }, policy.model),
        } }) };
    }
  }
  return { reference, agent, agentGrants, ...selection, actorSlackUserId, actorRole, actorUserId,
    effectiveConnections: effectiveConnections.filter(({ account }) => reference.requiredConnectionAccountIds.includes(account.id)) };
}

export async function markRoutineAuthorityNeedsAttention(
  routineId: string,
  env: PlatformEnv | undefined,
): Promise<void> {
  const config = getConfigStore(env);
  const current = await config.getAgentScheduleReference(routineId);
  if (!current || current.state !== 'active') return;
  await config.putAgentScheduleReference({ ...current, state: 'needs_attention' }, current.revision);
}

/** Revalidate the exact Slack-bound product member before Routine control. */
export async function isActiveRoutineActor(input: {
  actorMembershipId: string;
  workspaceId: string;
  slackUserId: string;
  env: PlatformEnv | undefined;
}, dependencies: { identity?: IdentityStore } = {}): Promise<boolean> {
  try {
    return (await requireActiveMembership(
      dependencies.identity ?? getIdentityStore(input.env),
      input.actorMembershipId,
      input.workspaceId,
    )).slackUserId === input.slackUserId;
  } catch {
    return false;
  }
}

export async function requireActiveMembership(
  identity: IdentityStore,
  membershipId: string,
  workspaceId: string,
): Promise<{ userId: string; slackUserId: string; role: OrganizationRole }> {
  const [organization, membership, overlay] = await Promise.all([
    identity.getOrganization(),
    identity.getMembership(membershipId),
    identity.getMembershipAccessOverlay(membershipId),
  ]);
  if (
    !organization || organization.slackTeamId !== workspaceId ||
    !membership || membership.organizationId !== organization.id || membership.status !== 'active' ||
    (overlay && (
      overlay.organizationId !== organization.id || overlay.accessStatus !== 'active'
    ))
  ) {
    throw new RoutineAuthorityError('creator_ineligible', 'The schedule Runs as member is no longer active.');
  }
  const user = await identity.getUser(membership.userId);
  if (!user || user.slackTeamId !== workspaceId) {
    throw new RoutineAuthorityError('creator_ineligible', 'The schedule Runs as member is no longer active.');
  }
  const resolution = await identity.resolveSlackIdentity(
    workspaceId,
    user.slackUserId,
    organization.id,
  );
  if (
    !resolution ||
    resolution.user.id !== membership.userId ||
    resolution.membership.id !== membershipId ||
    resolution.binding.membershipId !== membershipId
  ) {
    throw new RoutineAuthorityError('creator_ineligible', 'The schedule Runs as member is no longer active.');
  }
  return { userId: user.id, slackUserId: user.slackUserId, role: membership.role };
}

function authorityReceiptId(scheduleId: string, membershipId: string): string {
  return `schedule_authority_${createHash('sha256')
    .update(`${scheduleId}\0${membershipId}`)
    .digest('hex')
    .slice(0, 32)}`;
}

export function isActiveUserAgent(agent: CustomAgentConfig): boolean {
  return agent.kind === 'user' && agent.enabled && agent.lifecycle !== 'draft' && agent.lifecycle !== 'archived';
}
