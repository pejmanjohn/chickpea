/**
 * One installation's stores over one in-memory database, as the state store
 * holds them, with an Agent a recipe created: for the tests of the setup that
 * waits on an Agent (docs/design/agent-recipes.md).
 */
import { createHash } from 'node:crypto';

import type { StoredAgentPendingSetup } from '../../src/config/agent-pending-setup.ts';
import { SettingsStoreLogic } from '../../src/config/settings-store.ts';
import { ConfigStoreLogic, type ConfigStore } from '../../src/config/store.ts';
import type { AgentCreateInput } from '../../src/config/types.ts';
import type { IdentityStore, OrganizationRole } from '../../src/identity/types.ts';
import type { AgentPendingSetupDependencies } from '../../src/management/agent-pending-setup.ts';
import { recipeRoutineId } from '../../src/routines/ids.ts';
import { agentRoutineDeletion, RoutineStoreLogic } from '../../src/routines/store.ts';
import type { RoutineStore } from '../../src/routines/types.ts';
import type { MemberChannelView } from '../../src/slack/agent-access.ts';
import { promisify } from '../../src/state/async-facade.ts';
import { openStateDb } from '../../src/state/node-state-db.ts';

export const WORKSPACE = 'T0RECIPE';
export const CHANNEL = 'C0RECIPE1';
export const OTHER_CHANNEL = 'C0RECIPE2';
export const CREATOR = 'membership_recipe_creator';
export const ADMIN = 'membership_recipe_admin';
export const BYSTANDER = 'membership_recipe_bystander';
export const AGENT = 'agent_recipe_reporter';
export const SERVICE = 'linear';
export const START = Date.UTC(2026, 10, 2, 12);
export const HOUR = 3_600_000;

interface Person {
  userId: string;
  slackUserId: string;
  role: OrganizationRole;
  status: 'active' | 'suspended' | 'removed';
}

export const digestOf = (value: string) => createHash('sha256').update(value).digest('hex');

export function recipeAgent(overrides: Partial<AgentCreateInput> = {}): AgentCreateInput {
  return {
    id: AGENT,
    name: 'Reporter',
    instructions: 'Report the three largest changes each week.',
    enabled: true,
    lifecycle: 'active',
    creatorMembershipId: CREATOR,
    editPolicy: 'creator_and_admins',
    unplacedDmAccess: 'creator_only',
    slackPresence: {
      requestedHandle: 'reporter',
      normalizedHandle: 'reporter',
      desiredState: 'active',
      health: 'pending',
      avatar: { kind: 'generated', revision: 1, seed: 'chickpea-avatar-v1:02:agent_recipe_reporter' },
    },
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
    ...overrides,
  };
}

/** Two schedules: `weekly` needs the service's account, `changes` needs none. */
export function waitingSetup(overrides: Partial<StoredAgentPendingSetup> = {}): StoredAgentPendingSetup {
  return {
    version: 1,
    channelId: CHANNEL,
    services: [{ service: SERVICE, required: true }],
    schedules: [
      { key: 'weekly', name: 'Weekly report', task: 'Post the weekly report.', cron: '0 9 * * 1', timezone: 'UTC', post: 'always', services: [SERVICE] },
      { key: 'changes', name: 'Change watch', task: 'Post when the totals change.', cron: '30 14 * * *', timezone: 'UTC', post: 'when_changed', services: [] },
    ],
    ...overrides,
  };
}

export function recipeKit() {
  const db = openStateDb(':memory:');
  let now = START;
  // Funding checks the owner's credential inventory on this same connection.
  new SettingsStoreLogic(db);
  const configLogic = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  const routineLogic = new RoutineStoreLogic(db, () => now);
  const config: ConfigStore = promisify(configLogic, { close: () => undefined });
  const routines: RoutineStore = promisify(routineLogic, { close: () => undefined });
  const people = new Map<string, Person>([
    [CREATOR, { userId: 'user_recipe_creator', slackUserId: 'U0CREATOR', role: 'member', status: 'active' }],
    [ADMIN, { userId: 'user_recipe_admin', slackUserId: 'U0ADMIN', role: 'admin', status: 'active' }],
    [BYSTANDER, { userId: 'user_recipe_bystander', slackUserId: 'U0BYSTANDER', role: 'member', status: 'active' }],
  ]);
  const byUser = (userId: string) => [...people].find(([, person]) => person.userId === userId);
  const identity = {
    getOrganization: async () => ({ id: 'org_recipe', slackTeamId: WORKSPACE }),
    getMembership: async (id: string) => {
      const person = people.get(id);
      return person ? { id, organizationId: 'org_recipe', userId: person.userId, role: person.role, status: person.status } : undefined;
    },
    getMembershipAccessOverlay: async () => undefined,
    getUser: async (userId: string) => {
      const found = byUser(userId);
      return found ? { id: userId, slackTeamId: WORKSPACE, slackUserId: found[1].slackUserId } : undefined;
    },
    resolveSlackIdentity: async (_teamId: string, slackUserId: string) => {
      const found = [...people].find(([, person]) => person.slackUserId === slackUserId);
      return found
        ? { user: { id: found[1].userId }, membership: { id: found[0] }, binding: { membershipId: found[0] } }
        : undefined;
    },
  } as unknown as IdentityStore;
  /** Slack's view of each Channel, per Slack user; a Channel nobody set is shown to everyone. */
  const views = new Map<string, MemberChannelView>();
  /** What the Channel check was asked, in order: the person's role and the Agent each time. */
  const slack = {
    reads: 0,
    asked: [] as Array<{ channelId: string; slackUserId: string; role: OrganizationRole; agentId: string; starting: boolean }>,
  };
  let activations = 0;
  const dependencies: AgentPendingSetupDependencies = {
    config,
    routines,
    identity,
    channelView: async ({ channelId, slackUserId, role, agent, starting }) => {
      slack.reads += 1;
      slack.asked.push({ channelId, slackUserId, role, agentId: agent.id, starting });
      return views.get(`${channelId}:${slackUserId}`) ?? views.get(channelId) ?? 'shown';
    },
    schedulingAvailable: () => true,
    newActivationId: () => `activation_test_${activations += 1}`,
  };

  return {
    db,
    config,
    routines,
    configLogic,
    routineLogic,
    dependencies,
    people,
    views,
    slack,
    at: (time: number) => { now = time; },
    /** A recipe's Agent with its pending setup, created as Create makes it, by a request that expires in an hour. */
    async create(setup: StoredAgentPendingSetup = waitingSetup(), agent: AgentCreateInput = recipeAgent(), requestId = 'request_one') {
      const result = await config.createAgentFromRecipe({
        workspaceId: WORKSPACE,
        membershipId: agent.creatorMembershipId!,
        requestId,
        payloadDigest: digestOf(`payload:${requestId}`),
        expiresAt: Date.now() + HOUR,
        agent,
        pendingSetup: setup,
      });
      if (result.outcome === 'expired') throw new Error('The test request had expired');
      return result;
    },
    /** The Agent joins a Channel, by whatever path: this alone starts nothing. */
    async join(channelId: string = CHANNEL, agentId: string = AGENT) {
      await config.putChannel({ workspaceId: WORKSPACE, channelId, label: channelId.toLowerCase(), lifecycle: 'active' });
      await config.putAgentChannelGrant({
        workspaceId: WORKSPACE, channelId, agentId, status: 'active', createdByMembershipId: ADMIN,
      }, undefined, 'system');
    },
    /** One ready team connection of the catalog service on the Agent. */
    async connect(accountId = 'connection_recipe_linear', agentId: string = AGENT) {
      await config.createAgentOwnedConnection({
        account: {
          id: accountId,
          workspaceId: WORKSPACE,
          ownerKind: 'team',
          createdByMembershipId: CREATOR,
          providerId: `provider_${accountId}`,
          label: 'Linear',
          policy: {
            kind: 'api',
            allowedHosts: ['api.linear.example.com'],
            pathPrefixes: ['/'],
            headerName: 'Authorization',
            allowedMethods: ['GET'],
            authMode: 'credential',
            presetId: SERVICE,
          },
          secretRefId: `secret_${accountId}`,
          lifecycle: 'ready',
        },
        binding: { agentId, connectionAccountId: accountId, providerId: `provider_${accountId}`, allowedCapabilities: ['GET'], enabled: true },
      }, 'system');
      return accountId;
    },
    stored(agentId: string = AGENT): string | null {
      const value = db.get('SELECT pending_setup_json FROM config_agents WHERE id = ?', agentId)?.pending_setup_json;
      return typeof value === 'string' ? value : null;
    },
    /** The routine the stores derive for one schedule of one start of an Agent. */
    startRoutineId(activationId: string, scheduleKey: string, agentId: string = AGENT): string {
      const incarnation = db.get('SELECT credential_incarnation FROM config_agents WHERE id = ?', agentId)?.credential_incarnation;
      return recipeRoutineId(agentId, String(incarnation), activationId, scheduleKey);
    },
    /** Every routine row of the workspace, with the ones a start staged, which no list returns. */
    allRoutines() {
      return db.all('SELECT id FROM routines WHERE workspace_id = ? ORDER BY created_at, id', WORKSPACE)
        .map((row) => routineLogic.getRoutine(String(row.id))!);
    },
    /** Every routine of the workspace, tombstones left out, as `[id, state, channelId]`. */
    liveRoutines(): Array<[string, string, string]> {
      return this.allRoutines()
        .filter((routine) => routine.deletedAt === null)
        .map((routine) => [routine.id, routine.state, routine.channelId] as [string, string, string])
        .sort();
    },
    references(agentId: string = AGENT) {
      return configLogic.listAgentScheduleReferences(agentId);
    },
  };
}

export type RecipeKit = ReturnType<typeof recipeKit>;
