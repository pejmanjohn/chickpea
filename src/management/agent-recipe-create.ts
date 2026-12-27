/**
 * What Core's two recipe routes do for the member a host handed over
 * (docs/design/agent-recipes.md, "Review, then Create"): read the context the
 * review step shows, and create the Agent the member reviewed. Nothing here
 * trusts the request for who is asking: the member comes from the handoff,
 * and their membership, role and Channel are read again on every call, and
 * the membership and role once more just before Create writes.
 */
import { randomUUID } from 'node:crypto';

import { permissionForRole } from '../auth/permissions.ts';
import { reservedAgentIdentityField } from '../config/agent-id.ts';
import { ModelResolutionError } from '../config/errors.ts';
import { resolveAgentModelPolicy } from '../config/model-policy.ts';
import type { ModelReadiness } from '../config/model-readiness.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { AgentCreateInput } from '../config/types.ts';
import type { IdentityStore, OrganizationRole } from '../identity/types.ts';
import { requireActiveMembership, RoutineAuthorityError } from '../routines/agent-authority.ts';
import { defaultAgentAvatarFileNamed, defaultAgentAvatarSeedFor } from '../slack/agent-presence/default-avatar-pool.ts';
import type { SlackChannel, SlackTransport } from '../slack/transport/types.ts';
import type { AgentRecipeHandoff } from './agent-recipe-handoff.ts';
import {
  agentRecipeContextRequestSchema,
  agentRecipeCreateSchema,
  type AgentRecipeContext,
  type AgentRecipeCreated,
  type AgentRecipeRefused,
} from './agent-recipe-host.ts';
import {
  agentRecipeCreatePayloadDigest,
  compileAgentRecipe,
  enforcedConnectionFacts,
  resolveRecipeTimeZone,
} from './agent-recipe.ts';

/** A request's expiry may lie at most this far ahead; a receipt lives far less. */
export const AGENT_RECIPE_MAX_EXPIRY_AHEAD_MS = 60 * 60 * 1_000;

export type RecipeSlack = Pick<SlackTransport, 'lookupChannel' | 'listChannels' | 'listMemberChannels' | 'lookupMember'>;

export interface AgentRecipeDependencies {
  config: Pick<
    ConfigStore,
    'getWorkspaceInstallation' | 'getChannel' | 'getAgentRecipeCreate' | 'createAgentFromRecipe'
  >;
  identity: IdentityStore;
  /** Chickpea's own bot in the workspace, for Slack's view of its Channels and of the member. */
  slack(workspaceId: string): Promise<RecipeSlack>;
  /** The workspace's name as compile substitutes it. The context call and Create read it the same way. */
  workspaceName(workspaceId: string): Promise<string>;
  /** `recipeAgentReady` over the installation's live model sources. */
  ready(workspaceId: string): Promise<boolean>;
  now?: () => number;
  newAgentId?: (handle: string) => string;
  /** Called after Create's last check and before its store transaction, so a test can act in that gap. */
  beforeInsert?: () => void | Promise<void>;
}

/** Who a recipe route is asked to act for, and the installation the env it was called with is scoped to. */
export interface AgentRecipeCaller {
  handoff: AgentRecipeHandoff;
  /** `installationScopeOf(env)`, read by the route from the env that carried the handoff. */
  installationId: string | undefined;
}

/**
 * The one refusal for a handoff Core will not act on: another installation's
 * or workspace's, a person who is not an active member, a role that may not
 * create Agents, or an installation that no longer serves Slack.
 */
export const AGENT_RECIPE_FORBIDDEN = { error: 'forbidden' } as const;
export type AgentRecipeForbidden = typeof AGENT_RECIPE_FORBIDDEN;

/**
 * Whether a new Agent in this workspace would resolve a usable model now, by
 * the resolution a turn uses: a user Agent with no model of its own follows
 * the workspace default, and that model must be one its provider can serve.
 * The context call and Create both ask this, and Create asks it last.
 */
export async function recipeAgentReady(input: {
  config: Pick<ConfigStore, 'getWorkspaceInstallation' | 'getWorkspaceModelDefault'> & Partial<Pick<ConfigStore, 'getModelConnections'>>;
  workspaceId: string;
  /** `resolveModelReadiness` for the installation. It loads the active catalog, as a turn does before it resolves. */
  modelReadiness: () => Promise<ModelReadiness>;
  env?: NodeJS.ProcessEnv;
  platformEnv?: PlatformEnv;
}): Promise<boolean> {
  const installation = await input.config.getWorkspaceInstallation(input.workspaceId);
  if (!installation) return false;
  const workspaceDefault = installation.runtimeContract === 'chickpea-v1'
    ? await input.config.getWorkspaceModelDefault(input.workspaceId)
    : undefined;
  const readiness = await input.modelReadiness();
  let model: string;
  try {
    const vendor = workspaceDefault?.modelId?.split('/')[0];
    const subscription = (vendor === 'anthropic' || vendor === 'openai') &&
      (await input.config.getModelConnections?.(input.platformEnv))?.[vendor]?.method === 'subscription';
    ({ model } = resolveAgentModelPolicy({
      subscription,
      agent: { id: 'agent_from_recipe', kind: 'user' },
      runtimeContract: installation.runtimeContract,
      ...(workspaceDefault ? { workspaceDefault } : {}),
      ...(input.env ? { env: input.env } : {}),
      ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
    }));
  } catch (error) {
    // No default is chosen, or the active catalog no longer serves the one that is.
    if (error instanceof ModelResolutionError) return false;
    throw error;
  }
  return await readiness(model) === undefined;
}

interface RecipeMember {
  workspaceId: string;
  membershipId: string;
  slackUserId: string;
  role: OrganizationRole;
}

/**
 * The handoff's member, while the handoff is for this env's installation and
 * that installation's workspace, the installation serves Slack, the membership
 * is active, and the role may create Agents. The host named a Slack user in a
 * workspace and an installation; everything else is read here.
 */
async function recipeMember(deps: AgentRecipeDependencies, caller: AgentRecipeCaller): Promise<RecipeMember | undefined> {
  const { handoff } = caller;
  // A session of one installation never acts through another's env, whoever its Slack user also is there.
  if (!caller.installationId || handoff.installationId !== caller.installationId) return undefined;
  const organization = await deps.identity.getOrganization();
  const workspaceId = organization?.slackTeamId;
  if (!organization || !workspaceId || handoff.slackTeamId !== workspaceId) return undefined;
  const installation = await deps.config.getWorkspaceInstallation(workspaceId);
  if (!installation || installation.health === 'revoked') return undefined;
  const resolution = await deps.identity.resolveSlackIdentity(workspaceId, handoff.slackUserId, organization.id);
  if (!resolution) return undefined;
  let member: Awaited<ReturnType<typeof requireActiveMembership>>;
  try {
    member = await requireActiveMembership(deps.identity, resolution.membership.id, workspaceId);
  } catch (error) {
    if (error instanceof RoutineAuthorityError) return undefined;
    throw error;
  }
  if (member.slackUserId !== handoff.slackUserId || !permissionForRole(member.role).has('agent.create')) return undefined;
  return { workspaceId, membershipId: resolution.membership.id, slackUserId: member.slackUserId, role: member.role };
}

const channelName = (channel: SlackChannel): string => channel.name?.trim() || channel.id;

type MemberChannels = Pick<AgentRecipeContext, 'channels' | 'channelsTruncated'>;

/** No Channel to choose, and the list is not known to be whole: Slack could not be read. */
const NO_CHANNELS: MemberChannels = { channels: [], channelsTruncated: true };

/**
 * The Channels a member may choose: every public Channel, and a private one
 * that both Chickpea and the member are in. When Slack cannot say which
 * private Channels the member is in, none is offered. The list is marked
 * truncated when it may lack a Channel the member could choose: the transport
 * stopped paging Slack's directory at its bound, or Slack did not say which
 * private Channels the member is in.
 */
async function memberChannels(slack: RecipeSlack, slackUserId: string): Promise<MemberChannels> {
  const [directory, joined] = await Promise.all([
    slack.listChannels(),
    slack.listMemberChannels(slackUserId).catch(() => undefined),
  ]);
  return {
    channels: directory.channels
      .filter((channel) => !channel.archived && !channel.mpim &&
        (!channel.private || (channel.member && joined?.has(channel.id) === true)))
      .map((channel) => ({ id: channel.id, name: channelName(channel) }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    channelsTruncated: directory.truncated || !joined,
  };
}

/** The context the review step shows. Slack being unreachable empties the Channel list and marks it truncated; it never fails the read. */
export async function readAgentRecipeContext(
  deps: AgentRecipeDependencies,
  caller: AgentRecipeCaller,
  body: unknown,
): Promise<AgentRecipeContext | AgentRecipeForbidden | { error: 'invalid_request' }> {
  const member = await recipeMember(deps, caller);
  if (!member) return AGENT_RECIPE_FORBIDDEN;
  const parsed = agentRecipeContextRequestSchema.safeParse(body);
  if (!parsed.success) return { error: 'invalid_request' };
  const slack = await deps.slack(member.workspaceId).catch(() => undefined);
  const [workspaceName, ready, chooseable, profile] = await Promise.all([
    deps.workspaceName(member.workspaceId),
    deps.ready(member.workspaceId),
    slack ? memberChannels(slack, member.slackUserId).catch(() => NO_CHANNELS) : NO_CHANNELS,
    slack?.lookupMember(member.slackUserId).catch(() => undefined),
  ]);
  const timeZone = resolveRecipeTimeZone(profile?.timezone);
  return {
    workspaceName,
    channels: chooseable.channels,
    channelsTruncated: chooseable.channelsTruncated,
    ...(timeZone === undefined ? {} : { timeZone }),
    ready,
    services: [...new Set(parsed.data.services)].map((service) => ({
      service,
      available: enforcedConnectionFacts(service)?.service === service,
    })),
  };
}

/**
 * The name of a Channel the member may choose, by Slack's view now: a public
 * Channel, or a private one both Chickpea and the member are in. Undefined
 * for every other Channel, whatever the reason.
 *
 * Both Slack reads are made for every Channel ID, whatever either answers, so
 * a Channel the member cannot see costs what a missing one does. Neither
 * failure is logged: a log line here would say which read failed, and so
 * whether the ID names a Channel.
 */
async function chosenChannelName(slack: RecipeSlack, channelId: string, slackUserId: string): Promise<string | undefined> {
  const [channel, joined] = await Promise.all([
    slack.lookupChannel(channelId).catch(() => undefined),
    slack.listMemberChannels(slackUserId).catch(() => undefined),
  ]);
  if (!channel || channel.id !== channelId || channel.archived || channel.mpim) return undefined;
  if (channel.private && !(channel.member && joined?.has(channelId) === true)) return undefined;
  return channelName(channel);
}

const refused = (reason: AgentRecipeRefused['refused']): AgentRecipeRefused => ({ refused: reason });

function newAgentId(handle: string): string {
  const slug = handle.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  return `agent_${slug || 'new'}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

/**
 * Creates the Agent the member reviewed, in the order the design note gives.
 * A repeat of a request returns the Agent it made. Every refusal writes
 * nothing.
 */
export async function createAgentFromRecipeRequest(
  deps: AgentRecipeDependencies,
  caller: AgentRecipeCaller,
  body: unknown,
): Promise<AgentRecipeCreated | AgentRecipeRefused | AgentRecipeForbidden> {
  // 1. The member, from the handoff alone.
  const member = await recipeMember(deps, caller);
  if (!member) return AGENT_RECIPE_FORBIDDEN;

  // 2. The request, and its own expiry.
  const parsed = agentRecipeCreateSchema.safeParse(body);
  if (!parsed.success) return refused('invalid');
  const { requestId, ...payload } = parsed.data;
  const now = (deps.now ?? Date.now)();
  if (payload.expiresAt <= now || payload.expiresAt > now + AGENT_RECIPE_MAX_EXPIRY_AHEAD_MS) return refused('expired');

  // 3. A repeat answers from its record and checks nothing further.
  const key = { workspaceId: member.workspaceId, membershipId: member.membershipId, requestId };
  const payloadDigest = agentRecipeCreatePayloadDigest(payload);
  const answerFrom = (record: { payloadDigest: string; agentId: string; exists: boolean }) =>
    record.payloadDigest === payloadDigest
      ? { agentId: record.agentId, created: false, exists: record.exists }
      : refused('request_conflict');
  const recorded = await deps.config.getAgentRecipeCreate(key);
  if (recorded) return answerFrom(recorded);

  // 4. Compile again, and refuse anything but what the member reviewed. The
  // request names a Channel by ID, and compile substitutes its name, so the
  // name is Slack's, read now.
  let channel: { id: string; name: string } | undefined;
  if (payload.channelId !== undefined) {
    const name = await deps.slack(member.workspaceId)
      .then((slack) => chosenChannelName(slack, payload.channelId!, member.slackUserId))
      .catch(() => undefined);
    // A Channel this member may not choose is refused here, before the compile
    // that reads its name: the digest check never answers about a name they cannot see.
    if (name === undefined) return refused('channel_unavailable');
    channel = { id: payload.channelId, name };
  }
  const compiled = compileAgentRecipe({
    document: payload.document,
    answers: payload.answers,
    name: payload.name,
    avatar: payload.avatar,
    workspaceName: await deps.workspaceName(member.workspaceId),
    ...(channel ? { channel } : {}),
    timeZone: payload.timeZone,
  });
  if (!compiled.ok) return refused('invalid');
  if (compiled.compiledDigest !== payload.compiledDigest) return refused('digest_mismatch');
  const { agent, pendingSetup } = compiled.compiled;
  const avatarFile = defaultAgentAvatarFileNamed(agent.avatar);
  const agentId = (deps.newAgentId ?? newAgentId)(agent.handle);
  if (!avatarFile || reservedAgentIdentityField({ id: agentId, name: agent.name, handle: agent.handle })) {
    return refused('invalid');
  }

  // 5. The member may choose the Channel, now. Slack's view was read with its
  // name above; Chickpea's own record of the Channel is read here.
  if (channel && (await deps.config.getChannel(member.workspaceId, channel.id))?.lifecycle === 'archived') {
    return refused('channel_unavailable');
  }

  // 6. A new Agent would resolve a usable model, now.
  if (!await deps.ready(member.workspaceId)) return refused('not_ready');

  // 7. The member again, the last check before the write. Steps 4 to 6 waited
  // on Slack and on the model provider, and a member suspended, demoted or
  // rebound in that time, or an installation revoked in it, creates nothing.
  const current = await recipeMember(deps, caller);
  if (current?.membershipId !== member.membershipId || current.workspaceId !== member.workspaceId) {
    return AGENT_RECIPE_FORBIDDEN;
  }
  await deps.beforeInsert?.();

  // 8. The Agent, its waiting setup and the replay record, in one transaction.
  // No fallback: a store without the method rejects, and nothing is created.
  const input: AgentCreateInput = {
    id: agentId,
    name: agent.name,
    ...(agent.description === undefined ? {} : { description: agent.description }),
    instructions: agent.instructions,
    enabled: agent.enabled,
    lifecycle: 'active',
    creatorMembershipId: member.membershipId,
    editPolicy: agent.editPolicy,
    unplacedDmAccess: agent.unplacedDmAccess,
    configurationGeneration: 1,
    slackPresence: {
      requestedHandle: agent.handle,
      normalizedHandle: agent.handle,
      desiredState: 'unpublished',
      health: 'unpublished',
      avatar: { kind: 'generated', revision: 1, seed: defaultAgentAvatarSeedFor(avatarFile, randomUUID()) },
    },
    skills: agent.skills.map((skill) => ({ ...skill, enabled: true })),
    mcpServers: [],
    apiConnections: [],
    repositories: [],
    websiteLogins: [],
  };
  const result = await deps.config.createAgentFromRecipe({
    ...key,
    payloadDigest,
    expiresAt: payload.expiresAt,
    agent: input,
    pendingSetup,
  });
  if (result.outcome === 'expired') return refused('expired');
  // Two requests with one key raced: the second answers from the first one's record.
  if (result.outcome === 'replayed') return answerFrom(result.record);
  return { agentId: result.record.agentId, created: true, exists: true };
}
