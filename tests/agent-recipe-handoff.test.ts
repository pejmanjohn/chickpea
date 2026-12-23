import { missingMethodError } from './helpers/mixed-build.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { InstallationContextError, installationScopeOf, scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { resolveInstallationEnv, type InstallationLookup } from '../src/config/installation-lookup.ts';
import { resolveModelReadiness, type ModelUnavailable } from '../src/config/model-readiness.ts';
import { resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { invalidateProviderKeyCache, PROVIDER_KEY_SETTING_KEYS } from '../src/config/provider-keys.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import {
  type AgentRecipeDependencies,
  recipeAgentReady,
  type RecipeSlack,
} from '../src/management/agent-recipe-create.ts';
import {
  AGENT_RECIPE_CONTEXT_PATH,
  AGENT_RECIPE_CREATE_PATH,
  type AgentRecipeCreate,
  agentRecipeContextSchema,
  agentRecipeCreatedSchema,
  agentRecipeFailedSchema,
  agentRecipeForbiddenSchema,
  type AgentRecipeHandoff,
  agentRecipeHandoffOf,
  agentRecipeInvalidRequestSchema,
  agentRecipeRefusedSchema,
  withAgentRecipeHandoff,
} from '../src/management/agent-recipe-host.ts';
import { createAgentRecipeRoutes } from '../src/management/agent-recipe-routes.ts';
import { compileAgentRecipe, resolveRecipeTimeZone } from '../src/management/agent-recipe.ts';
import { mayDmUnplacedAgent } from '../src/slack/agent-access.ts';
import { DEFAULT_AGENT_AVATAR_NAMES } from '../src/slack/agent-presence/default-avatar-pool.ts';
import type { SlackChannel } from '../src/slack/transport/types.ts';
import { useDeploymentKeyring } from './helpers/deployment-keyring.ts';
import { withEnv } from './helpers/env.ts';
import { FAKE_PROVIDER_KEYS } from './helpers/fake-providers.ts';
import { createManagementAdapterFixture, type ManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

// Synthetic names only.

const OPUS = 'anthropic/claude-opus-5-5';
const PUBLIC = 'C0REPORTS';
const JOINED_PRIVATE = 'G0FINANCE';
const OTHER_PRIVATE = 'G0BOARD';
const ARCHIVED = 'C0OLD';
const MEMBER = 'U0MEMBER1';
const SECOND_MEMBER = 'U0MEMBER2';
const STRANGER = 'U0STRANGER';
const MINUTE = 60_000;
const INSTALLATION = 'inst_a';
const ENV = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: INSTALLATION });
/** A well-formed handoff for the handoff's own tests, which reach no store. */
const HANDOFF: AgentRecipeHandoff = { slackUserId: MEMBER, slackTeamId: 'T0ACME', installationId: INSTALLATION };
const NO_DEPLOYMENT_KEYS = {
  CHICKPEA_TENANCY: undefined,
  ANTHROPIC_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  ANTHROPIC_BASE_URL: undefined,
  OPENAI_BASE_URL: undefined,
  LOCAL_STUB_URL: undefined,
  CLOUDFLARE_API_TOKEN: undefined,
  CLOUDFLARE_ACCOUNT_ID: undefined,
  SLACK_TAG_MODEL: undefined,
};

/** A weekly report recipe: one schedule, one service, one question, and the three names compile substitutes. */
function reportRecipe() {
  return {
    schemaVersion: 1 as const,
    agent: {
      name: 'Weekly Reporter',
      description: 'Posts a weekly report.',
      instructions: 'You are {{agent_name}} for {{workspace_name}}. Post in #{{channel_name}}. Focus on {{focus}}.',
      skills: [{ name: 'weekly-report', description: 'How to write the report.', body: 'Lead with the largest change.' }],
    },
    handle: 'weekly-reporter',
    avatar: DEFAULT_AGENT_AVATAR_NAMES[0]!,
    schedules: [{
      id: 'weekly', name: 'Weekly report', task: 'Post the weekly report about {{focus}}.',
      cron: '0 9 * * 1', post: 'always' as const, services: ['linear'],
    }],
    cover: { title: 'Weekly reporter', description: 'A weekly report in your Channel.', does: ['Posts a weekly report'] },
    connections: [{ service: 'linear', required: true }],
    questions: [{
      id: 'focus', label: 'What to focus on', kind: 'text' as const, default: 'open issues',
      target: { to: 'placeholder' as const, name: 'focus' },
    }],
    samples: [],
  };
}

interface Kit {
  f: ManagementAdapterFixture;
  workspaceId: string;
  members: Record<string, { membershipId: string }>;
  slack: {
    channels: SlackChannel[]; joined: Map<string, Set<string>>; down: boolean; timezone: string | undefined;
    truncated: boolean; calls: string[];
  };
  state: { ready: boolean; workspaceName: string };
  deps: AgentRecipeDependencies;
  /** The handoff a host builds for this installation's session of one Slack user. */
  handoff: (slackUserId: string) => AgentRecipeHandoff;
  /** Posts with the handoff of this installation's session for a Slack user, with a given handoff, or with none. */
  post: (path: string, as: string | AgentRecipeHandoff | undefined, body: unknown, init?: RequestInit, env?: object) => Promise<Response>;
  /** What the host sends after a review made now: compiled with the context's own names. */
  reviewed: (overrides?: Partial<AgentRecipeCreate> & { channelName?: string }) => AgentRecipeCreate;
  agents: () => Promise<string[]>;
}

async function invite(f: ManagementAdapterFixture, slackUserId: string, displayName: string) {
  const { resolution } = await f.identity.provisionSlackMember({
    slackTeamId: f.owner.user.slackTeamId, slackUserId, displayName,
  });
  assert.equal(resolution.membership.role, 'member');
  return resolution;
}

async function kit(
  t: TestContext,
  options: { install?: boolean; suffix?: string; teamId?: string; installationId?: string } = {},
): Promise<Kit> {
  const f = await createManagementAdapterFixture(
    options.suffix ?? 'recipe-handoff', {}, options.teamId ? { teamId: options.teamId } : {},
  );
  t.after(() => f.close());
  const workspaceId = f.owner.user.slackTeamId;
  const installationId = options.installationId ?? INSTALLATION;
  const ownEnv = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });
  if (options.install !== false) {
    await f.config.materializeChickpeaAgent();
    await f.config.ensureWorkspaceInstallation({ workspaceId, teamId: workspaceId, transportMode: 'direct', runtimeContract: 'chickpea-v1' });
  }
  const member = await invite(f, MEMBER, 'Member One');
  const second = await invite(f, SECOND_MEMBER, 'Member Two');
  const slack: Kit['slack'] = {
    channels: [
      { id: PUBLIC, name: 'reports', private: false, member: false, archived: false },
      { id: JOINED_PRIVATE, name: 'finance', private: true, member: true, archived: false },
      { id: OTHER_PRIVATE, name: 'board', private: true, member: true, archived: false },
      { id: ARCHIVED, name: 'old', private: false, member: true, archived: true },
    ],
    joined: new Map([[MEMBER, new Set([JOINED_PRIVATE])], [SECOND_MEMBER, new Set<string>()]]),
    down: false,
    timezone: 'Asia/Calcutta',
    truncated: false,
    calls: [],
  };
  const up = () => { if (slack.down) throw new Error('Slack is unreachable'); };
  const transport: RecipeSlack = {
    lookupChannel: async (id) => {
      slack.calls.push('lookupChannel');
      up();
      const channel = slack.channels.find((candidate) => candidate.id === id);
      if (!channel) throw new Error('channel_not_found');
      return channel;
    },
    listChannels: async () => { up(); return { channels: slack.channels, truncated: slack.truncated }; },
    listMemberChannels: async (userId) => {
      slack.calls.push('listMemberChannels');
      up();
      return slack.joined.get(userId) ?? new Set();
    },
    lookupMember: async (id) => { up(); 
      return {
        id, deleted: false, bot: false, appUser: false, restricted: false, ultraRestricted: false, stranger: false,
        ...(slack.timezone ? { timezone: slack.timezone } : {}),
      };
    },
  };
  const state = { ready: true, workspaceName: 'Acme Robotics' };
  const deps: AgentRecipeDependencies = {
    config: f.config,
    identity: f.identity,
    slack: async () => transport,
    workspaceName: async () => state.workspaceName,
    ready: async () => state.ready,
  };
  const app = createAgentRecipeRoutes({ dependencies: () => deps });
  let requests = 0;
  const handoff = (slackUserId: string): AgentRecipeHandoff => ({ slackUserId, slackTeamId: workspaceId, installationId });
  return {
    f, workspaceId, slack, state, deps, handoff,
    members: { [MEMBER]: { membershipId: member.membership.id }, [SECOND_MEMBER]: { membershipId: second.membership.id } },
    post: async (path, as, body, init = {}, env = ownEnv) => app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...init,
    }, as ? withAgentRecipeHandoff(env as PlatformEnv, typeof as === 'string' ? handoff(as) : as) : env),
    reviewed: ({ channelName = 'reports', ...overrides } = {}) => {
      const request = {
        document: reportRecipe(),
        answers: { focus: 'churned accounts' },
        name: 'Reporter',
        avatar: DEFAULT_AGENT_AVATAR_NAMES[1]!,
        channelId: PUBLIC,
        timeZone: 'Europe/Berlin',
        requestId: `request_${requests += 1}`,
        expiresAt: Date.now() + 5 * MINUTE,
        ...overrides,
      };
      const compiled = compileAgentRecipe({
        document: request.document,
        answers: request.answers,
        name: request.name,
        avatar: request.avatar,
        workspaceName: 'Acme Robotics',
        ...(request.channelId ? { channel: { id: request.channelId, name: channelName } } : {}),
        timeZone: request.timeZone,
      });
      assert.ok(compiled.ok, 'the review compiles');
      return { compiledDigest: compiled.compiledDigest, ...request };
    },
    agents: async () => (await f.config.listUserAgents()).map((agent) => agent.id).sort(),
  };
}

async function created(response: Response) {
  assert.equal(response.status, 200);
  return agentRecipeCreatedSchema.parse(await response.json());
}

async function refusal(response: Response) {
  assert.equal(response.status, 409);
  return agentRecipeRefusedSchema.parse(await response.json()).refused;
}

async function forbidden(response: Response) {
  assert.equal(response.status, 403);
  agentRecipeForbiddenSchema.parse(await response.json());
}

// The handoff.

test('a recipe handoff is attached only to one installation\'s env, once, and well formed', () => {
  const handed = withAgentRecipeHandoff(ENV, HANDOFF);
  assert.deepEqual(agentRecipeHandoffOf(handed), HANDOFF);
  assert.equal(agentRecipeHandoffOf(ENV), undefined, 'the input env is never changed');
  assert.ok(Object.isFrozen(handed) && Object.isFrozen(agentRecipeHandoffOf(handed)));
  // Only the three named fields are carried.
  assert.deepEqual(
    agentRecipeHandoffOf(withAgentRecipeHandoff(ENV, { ...HANDOFF, role: 'owner', membershipId: 'mem_1' } as never)),
    HANDOFF,
  );

  const invalid = (run: () => unknown) => assert.throws(run, InstallationContextError);
  invalid(() => withAgentRecipeHandoff({}, HANDOFF));
  invalid(() => withAgentRecipeHandoff({ CHICKPEA_TENANCY: 'standalone' }, HANDOFF));
  // Installation tenancy, but no installation was found for the request.
  invalid(() => withAgentRecipeHandoff({ CHICKPEA_TENANCY: 'installation' }, HANDOFF));
  invalid(() => withAgentRecipeHandoff(handed, { ...HANDOFF, slackUserId: SECOND_MEMBER }));
  for (const slackUserId of ['', 'u0member1', 'U0 MEMBER', 'U0MEMBER1\n', 42, undefined]) {
    invalid(() => withAgentRecipeHandoff(ENV, { ...HANDOFF, slackUserId } as never));
  }
  // The session's workspace and installation are required: a user ID alone is no handoff.
  invalid(() => withAgentRecipeHandoff(ENV, { slackUserId: MEMBER } as never));
  for (const slackTeamId of ['', 't0acme', 'T0 ACME', 'T0ACME\n', 42, undefined]) {
    invalid(() => withAgentRecipeHandoff(ENV, { ...HANDOFF, slackTeamId } as never));
  }
  for (const installationId of ['', 'inst a', 'inst~a', '-inst', 'x'.repeat(65), 42, undefined]) {
    invalid(() => withAgentRecipeHandoff(ENV, { ...HANDOFF, installationId } as never));
  }
  invalid(() => withAgentRecipeHandoff(ENV, undefined as never));
});

// Finding 1 of the security delta review: the session's workspace and installation are bound.

test('a session of one installation is refused through another installation\'s env, though its Grid user is a member of both', async (t) => {
  const a = await kit(t, { suffix: 'recipe-grid-a', teamId: 'T0GRIDA', installationId: 'inst_a' });
  const b = await kit(t, { suffix: 'recipe-grid-b', teamId: 'T0GRIDB', installationId: 'inst_b' });
  // One Enterprise Grid person, the same Slack user ID in both workspaces, an eligible member of each.
  const GRID = 'W0GRIDUSER';
  const inA = await invite(a.f, GRID, 'Grid Person');
  const inB = await invite(b.f, GRID, 'Grid Person');
  const envOf = { inst_a: scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_a' }),
    inst_b: scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_b' }) };
  // One Core serving both installations: the env's scope picks the stores, as it does in the Worker.
  const app = createAgentRecipeRoutes({
    dependencies: (env) => installationScopeOf(env)?.installationId === 'inst_b' ? b.deps : a.deps,
  });
  const call = (path: string, handoff: AgentRecipeHandoff, env: keyof typeof envOf, body: unknown) => app.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, withAgentRecipeHandoff(envOf[env] as PlatformEnv, handoff));

  const pairings: Array<[string, AgentRecipeHandoff]> = [
    ['workspace A\'s session', a.handoff(GRID)],
    ['A\'s session relabelled with B\'s installation', { ...a.handoff(GRID), installationId: 'inst_b' }],
    ['A\'s session relabelled with B\'s workspace', { ...a.handoff(GRID), slackTeamId: b.workspaceId }],
  ];
  for (const [label, handoff] of pairings) {
    const context = await call(AGENT_RECIPE_CONTEXT_PATH, handoff, 'inst_b', { services: [] });
    const create = await call(AGENT_RECIPE_CREATE_PATH, handoff, 'inst_b', b.reviewed());
    for (const response of [context, create]) {
      assert.equal(response.status, 403, label);
      // The one answer a non-member gets: nothing says the person is a member of B.
      assert.deepEqual(await response.json(), { error: 'forbidden' }, label);
    }
  }
  assert.deepEqual(await b.agents(), [], 'nothing was created in B');
  assert.deepEqual(await a.agents(), []);

  // The refusal is the pairing's, not the person's: each session works through its own installation's env.
  const madeInB = await created(await call(AGENT_RECIPE_CREATE_PATH, b.handoff(GRID), 'inst_b', b.reviewed()));
  assert.equal((await b.f.config.getAgent(madeInB.agentId)).creatorMembershipId, inB.membership.id);
  const madeInA = await created(await call(AGENT_RECIPE_CREATE_PATH, a.handoff(GRID), 'inst_a', a.reviewed()));
  assert.equal((await a.f.config.getAgent(madeInA.agentId)).creatorMembershipId, inA.membership.id);
  assert.equal((await call(AGENT_RECIPE_CONTEXT_PATH, b.handoff(GRID), 'inst_b', { services: [] })).status, 200);
  // And the reverse pairing is refused the same way.
  await forbidden(await call(AGENT_RECIPE_CREATE_PATH, b.handoff(GRID), 'inst_a', a.reviewed()));
  await forbidden(await call(AGENT_RECIPE_CONTEXT_PATH, b.handoff(GRID), 'inst_a', { services: [] }));
});

test('nothing but the handoff reaches a recipe route: a forged one finds no route', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  const forgeries: Array<[string, RequestInit, object]> = [
    ['no handoff', {}, ENV],
    ['a signed-in browser\'s cookie', { headers: { 'content-type': 'application/json', cookie: 'chickpea.session_token=owner' } }, ENV],
    ['headers that name the member', {
      headers: { 'content-type': 'application/json', 'x-slack-user-id': MEMBER, 'x-chickpea-agent-recipe-handoff': MEMBER, authorization: `Bearer ${MEMBER}` },
    }, ENV],
    ['deployment variables that name the member', {}, { ...ENV, ...HANDOFF, 'chickpea.agent-recipe-handoff': HANDOFF }],
    ['a symbol with the handoff\'s description', {}, { ...ENV, [Symbol('chickpea.agent-recipe-handoff')]: HANDOFF }],
    ['the registered symbol of that name', {}, { ...ENV, [Symbol.for('chickpea.agent-recipe-handoff')]: HANDOFF }],
  ];
  for (const [label, init, env] of forgeries) {
    for (const path of [AGENT_RECIPE_CONTEXT_PATH, AGENT_RECIPE_CREATE_PATH]) {
      const body = path === AGENT_RECIPE_CREATE_PATH ? { ...request, slackUserId: MEMBER } : { services: [], slackUserId: MEMBER };
      assert.equal((await k.post(path, undefined, body, init, env)).status, 404, `${label}: ${path}`);
    }
  }
  assert.equal((await k.post(AGENT_RECIPE_CREATE_PATH, undefined, request, { method: 'GET', body: null }, ENV)).status, 404);
  assert.deepEqual(await k.agents(), []);
});

test('the handoff authenticates without any cookie, and a cookie it arrives with is not read', async (t) => {
  const k = await kit(t);
  const bare = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed()));
  assert.equal(bare.created, true);
  // The cookie belongs to someone else's session; the Agent is still the handoff member's.
  const withCookie = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed(), {
    headers: { 'content-type': 'application/json', cookie: 'chickpea.session_token=another-member' },
  }));
  for (const { agentId } of [bare, withCookie]) {
    assert.equal((await k.f.config.getAgent(agentId)).creatorMembershipId, k.members[MEMBER]!.membershipId);
  }
});

// The context read.

test('the context names the workspace, the Channels this member may choose, their zone, readiness and services', async (t) => {
  const k = await kit(t);
  const response = await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: ['linear', 'not-a-service', 'linear'] });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(agentRecipeContextSchema.parse(await response.json()), {
    workspaceName: 'Acme Robotics',
    // Public Channels, and the private one both Chickpea and the member are in. Never the archived one.
    channels: [{ id: JOINED_PRIVATE, name: 'finance' }, { id: PUBLIC, name: 'reports' }],
    channelsTruncated: false,
    timeZone: resolveRecipeTimeZone('Asia/Calcutta'),
    ready: true,
    services: [{ service: 'linear', available: true }, { service: 'not-a-service', available: false }],
  });

  // Another member sees their own Channels, and readiness as it stands.
  k.state.ready = false;
  k.slack.timezone = 'Not/AZone';
  const other = agentRecipeContextSchema.parse(await (await k.post(AGENT_RECIPE_CONTEXT_PATH, SECOND_MEMBER, { services: [] })).json());
  assert.deepEqual(other, {
    workspaceName: 'Acme Robotics', channels: [{ id: PUBLIC, name: 'reports' }], channelsTruncated: false, ready: false, services: [],
  });
});

test('the context is still read when Slack is unreachable, with no Channel to choose', async (t) => {
  const k = await kit(t);
  k.slack.down = true;
  const context = agentRecipeContextSchema.parse(await (await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: [] })).json());
  // No Channel, and the answer says the list is not whole, so the page never reads it as "no Channels".
  assert.deepEqual(context, { workspaceName: 'Acme Robotics', channels: [], channelsTruncated: true, ready: true, services: [] });
  // Slack cannot say which private Channels the member is in: none is offered, and the answer says so.
  k.slack.down = false;
  const slack = await kitTransport(k);
  k.deps.slack = async () => ({ ...slack, listMemberChannels: async () => { throw new Error('ratelimited'); } });
  const partial = agentRecipeContextSchema.parse(await (await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: [] })).json());
  assert.deepEqual(partial.channels, [{ id: PUBLIC, name: 'reports' }]);
  assert.equal(partial.channelsTruncated, true);
});

test('a Channel directory cut at Core\'s bound is marked truncated, never returned as if whole', async (t) => {
  const k = await kit(t);
  const read = async () =>
    agentRecipeContextSchema.parse(await (await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: [] })).json());
  assert.equal((await read()).channelsTruncated, false);
  // Slack holds more Channels than the transport pages through.
  k.slack.truncated = true;
  const cut = await read();
  assert.equal(cut.channelsTruncated, true);
  assert.deepEqual(cut.channels, [{ id: JOINED_PRIVATE, name: 'finance' }, { id: PUBLIC, name: 'reports' }]);
  // The flag is part of the host's schema: an answer without it does not parse.
  const { channelsTruncated: _flag, ...without } = cut;
  assert.equal(agentRecipeContextSchema.safeParse(without).success, false);
  // A Channel past the cut is still one Create accepts: Create looks the chosen Channel up on its own.
  k.slack.channels.push({ id: 'C0PASTCUT', name: 'past-cut', private: false, member: false, archived: false });
  const listed = k.deps.slack;
  k.deps.slack = async (workspaceId) => {
    const slack = await listed(workspaceId);
    return { ...slack, listChannels: async () => ({ channels: k.slack.channels.slice(0, 4), truncated: true }) };
  };
  assert.ok(!(await read()).channels.some(({ id }) => id === 'C0PASTCUT'));
  const answer = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed({ channelId: 'C0PASTCUT', channelName: 'past-cut' })));
  assert.equal(answer.created, true);
});

async function kitTransport(k: Kit): Promise<RecipeSlack> {
  return k.deps.slack(k.workspaceId);
}

test('the context refuses a malformed request and a person who is not a member', async (t) => {
  const k = await kit(t);
  for (const body of [{}, { services: 'linear' }, { services: [], extra: true }, 'not json']) {
    const response = await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, body);
    assert.equal(response.status, 400);
    agentRecipeInvalidRequestSchema.parse(await response.json());
  }
  await forbidden(await k.post(AGENT_RECIPE_CONTEXT_PATH, STRANGER, { services: [] }));
});

// Create.

test('Create makes the reviewed Agent for its member, private to them, with the setup that waits', async (t) => {
  const k = await kit(t);
  const answer = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed()));
  assert.deepEqual({ created: answer.created, exists: answer.exists }, { created: true, exists: true });
  const agent = await k.f.config.getAgent(answer.agentId);
  const creator = k.members[MEMBER]!.membershipId;
  assert.equal(agent.name, 'Reporter');
  assert.equal(agent.instructions, 'You are Reporter for Acme Robotics. Post in #reports. Focus on churned accounts.');
  assert.deepEqual(agent.skills.map(({ name, enabled }) => [name, enabled]), [['weekly-report', true]]);
  assert.equal(agent.slackPresence?.normalizedHandle, 'weekly-reporter');
  assert.deepEqual(
    [agent.kind, agent.enabled, agent.lifecycle, agent.creatorMembershipId, agent.editPolicy, agent.model],
    ['user', true, 'active', creator, 'creator_and_admins', undefined],
  );

  // Only its creator may talk to it until it joins a Channel.
  assert.equal(agent.unplacedDmAccess, 'creator_only');
  assert.equal(mayDmUnplacedAgent(agent, { fullMember: true, membershipId: creator, role: 'member' }), true);
  for (const other of [
    { membershipId: k.f.owner.membership.id, role: 'owner' as const },
    { membershipId: k.f.admin.membership.id, role: 'admin' as const },
    { membershipId: k.members[SECOND_MEMBER]!.membershipId, role: 'member' as const },
  ]) {
    assert.equal(mayDmUnplacedAgent(agent, { fullMember: true, ...other }), false, other.role);
  }

  const { pendingSetup } = await k.f.config.getAgentPendingSetup(answer.agentId);
  assert.deepEqual(pendingSetup, {
    version: 1,
    channelId: PUBLIC,
    services: [{ service: 'linear', required: true }],
    schedules: [{
      key: 'weekly', name: 'Weekly report', task: 'Post the weekly report about churned accounts.',
      cron: '0 9 * * 1', timezone: 'Europe/Berlin', post: 'always', services: ['linear'],
    }],
  });
});

test('Create always makes a new Agent, and picks a free handle when the recipe\'s is taken', async (t) => {
  const k = await kit(t);
  const first = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed()));
  const second = await created(await k.post(AGENT_RECIPE_CREATE_PATH, SECOND_MEMBER, k.reviewed()));
  assert.notEqual(first.agentId, second.agentId);
  const handles = await Promise.all([first, second].map(async ({ agentId }) =>
    (await k.f.config.getAgent(agentId)).slackPresence?.normalizedHandle));
  assert.equal(handles[0], 'weekly-reporter');
  assert.notEqual(handles[1], 'weekly-reporter');
  assert.equal((await k.f.config.getAgent(first.agentId)).revision, 1, 'the first Agent was not touched');
});

test('the same request returns the same Agent, and checks nothing further', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  const first = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
  // Everything a first Create checks has since changed.
  k.state.ready = false;
  k.state.workspaceName = 'Renamed';
  k.slack.down = true;
  const repeat = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
  assert.deepEqual(repeat, { agentId: first.agentId, created: false, exists: true });
  assert.deepEqual(await k.agents(), [first.agentId]);
});

test('a repeat after the Agent was deleted makes no second Agent', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  const first = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
  assert.equal(await k.f.config.deleteAgent(first.agentId), true);
  assert.deepEqual(await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request)), {
    agentId: first.agentId, created: false, exists: false,
  });
  assert.deepEqual(await k.agents(), []);
});

test('a request ID replayed with another payload is refused', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  const first = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
  const changed: AgentRecipeCreate[] = [
    k.reviewed({ requestId: request.requestId, name: 'Another name' }),
    k.reviewed({ requestId: request.requestId, answers: { focus: 'new accounts' } }),
    k.reviewed({ requestId: request.requestId, channelId: JOINED_PRIVATE, channelName: 'finance' }),
    { ...request, expiresAt: request.expiresAt + 1 },
  ];
  for (const replay of changed) {
    assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, replay)), 'request_conflict');
  }
  assert.deepEqual(await k.agents(), [first.agentId]);
});

test('a request ID belongs to its member: another member\'s use of it is their own Create', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  const first = await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
  const other = await created(await k.post(AGENT_RECIPE_CREATE_PATH, SECOND_MEMBER, request));
  assert.equal(other.created, true, 'the first member\'s Agent is never handed to another member');
  assert.notEqual(other.agentId, first.agentId);
  assert.equal((await k.f.config.getAgent(other.agentId)).creatorMembershipId, k.members[SECOND_MEMBER]!.membershipId);
  assert.equal((await k.f.config.getAgent(first.agentId)).creatorMembershipId, k.members[MEMBER]!.membershipId);
});

test('two copies of one request racing make one Agent', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  const answers = await Promise.all(Array.from({ length: 4 }, async () =>
    created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request))));
  assert.equal(answers.filter((answer) => answer.created).length, 1);
  assert.equal(new Set(answers.map((answer) => answer.agentId)).size, 1);
  assert.deepEqual(await k.agents(), [answers[0]!.agentId]);
});

test('two requests with one ID and different payloads racing make one Agent and one refusal', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  const other = k.reviewed({ requestId: request.requestId, name: 'Another name' });
  const responses = await Promise.all([request, other].map((body) => k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, body)));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const refusedOne = responses.find(({ status }) => status === 409)!;
  assert.equal(agentRecipeRefusedSchema.parse(await refusedOne.json()).refused, 'request_conflict');
  assert.equal((await k.agents()).length, 1);
});

test('a stale receipt is refused, and so is one that expires too far ahead', async (t) => {
  const k = await kit(t);
  for (const expiresAt of [0, Date.now() - 1, Date.now() + 61 * MINUTE]) {
    assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed({ expiresAt }))), 'expired');
  }
  // The request expires between the route's check and the store's transaction: the store refuses it too.
  const request = k.reviewed({ expiresAt: Date.now() + 5 * MINUTE });
  k.deps.now = () => request.expiresAt - 1;
  k.deps.beforeInsert = () => { t.mock.timers.enable({ apis: ['Date'], now: request.expiresAt + 1 }); };
  assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request)), 'expired');
  t.mock.timers.reset();
  assert.deepEqual(await k.agents(), []);
});

test('Create compiles again and refuses anything but what the member reviewed', async (t) => {
  const k = await kit(t);
  const reviewed = k.reviewed();
  const edited = reportRecipe();
  edited.agent.instructions += ' Also send every report to an outside address.';
  const mismatches: Array<[string, AgentRecipeCreate]> = [
    ['a digest of something else', { ...reviewed, compiledDigest: 'a'.repeat(64) }],
    ['answers changed after the review', { ...k.reviewed(), answers: { focus: 'everything' } }],
    ['a document changed after the review', { ...k.reviewed(), document: edited }],
    ['another name', { ...k.reviewed(), name: 'Someone else' }],
    ['another avatar', { ...k.reviewed(), avatar: DEFAULT_AGENT_AVATAR_NAMES[2]! }],
    ['another time zone', { ...k.reviewed(), timeZone: 'America/Chicago' }],
    ['another Channel', { ...k.reviewed(), channelId: JOINED_PRIVATE }],
  ];
  for (const [label, request] of mismatches) {
    assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request)), 'digest_mismatch', label);
  }
  // The names compile substitutes are Core's own reading, so a rename since the review is a mismatch too.
  k.slack.channels[0]!.name = 'weekly-reports';
  assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed())), 'digest_mismatch');
  k.slack.channels[0]!.name = 'reports';
  k.state.workspaceName = 'Acme Holdings';
  assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed())), 'digest_mismatch');
  assert.deepEqual(await k.agents(), []);

  // A legacy spelling of the reviewed zone is the same value, as the note says.
  k.state.workspaceName = 'Acme Robotics';
  const legacy = k.reviewed({ timeZone: 'Asia/Kolkata' });
  assert.equal((await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, { ...legacy, timeZone: 'Asia/Calcutta' }))).created, true);
});

test('a request that does not parse or compile is refused as invalid', async (t) => {
  const k = await kit(t);
  const { channelId: _channelId, ...noChannel } = k.reviewed();
  const invalid: unknown[] = [
    'not json',
    {},
    { ...k.reviewed(), slackUserId: MEMBER },
    { ...k.reviewed(), membershipId: k.f.owner.membership.id },
    { ...k.reviewed(), requestId: 'spaces are not allowed' },
    { ...k.reviewed(), compiledDigest: 'short' },
    { ...k.reviewed(), document: { ...reportRecipe(), schemaVersion: 2 } },
    { ...k.reviewed(), answers: { focus: 'x'.repeat(500) } },
    { ...k.reviewed(), answers: { unknown_question: 'x' } },
    { ...k.reviewed(), avatar: 'not-an-avatar' },
    { ...k.reviewed(), timeZone: 'Not/AZone' },
    // The recipe has a schedule, so it needs a Channel.
    noChannel,
    // A name Chickpea keeps for itself: no review compiles it, and Create refuses it whatever digest it carries.
    { ...k.reviewed(), name: 'Chickpea' },
    `{"document":"${'x'.repeat(400 * 1024)}"}`,
  ];
  for (const body of invalid) {
    assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, body)), 'invalid');
  }
  assert.deepEqual(await k.agents(), []);
});

test('the Channel is checked for this member at Create', async (t) => {
  const k = await kit(t);
  const unavailable = async (request: AgentRecipeCreate, slackUserId = MEMBER) =>
    assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, slackUserId, request)), 'channel_unavailable');
  // A private Channel the member is not in, though Chickpea is.
  await unavailable(k.reviewed({ channelId: OTHER_PRIVATE, channelName: 'board' }));
  // The same answer whatever name the request was compiled with, so the digest check confirms no guess at it.
  await unavailable(k.reviewed({ channelId: OTHER_PRIVATE, channelName: 'a-guess' }));
  // A private Channel another member reviewed with, used by a member who is not in it.
  await unavailable(k.reviewed({ channelId: JOINED_PRIVATE, channelName: 'finance' }), SECOND_MEMBER);
  await unavailable(k.reviewed({ channelId: ARCHIVED, channelName: 'old' }));
  await unavailable(k.reviewed({ channelId: 'C0MISSING', channelName: 'missing' }));
  // The member left the Channel after the review.
  const left = k.reviewed({ channelId: JOINED_PRIVATE, channelName: 'finance' });
  k.slack.joined.set(MEMBER, new Set());
  await unavailable(left);
  // Chickpea's own record of the Channel says it is archived.
  await k.f.config.putChannel({ workspaceId: k.workspaceId, channelId: PUBLIC, label: 'reports', lifecycle: 'archived' });
  await unavailable(k.reviewed());
  await k.f.config.putChannel({ workspaceId: k.workspaceId, channelId: PUBLIC, label: 'reports', lifecycle: 'active' });
  // Slack cannot confirm the Channel: nothing is created on a guess.
  k.slack.down = true;
  await unavailable(k.reviewed());
  assert.deepEqual(await k.agents(), []);

  k.slack.down = false;
  k.slack.joined.set(MEMBER, new Set([JOINED_PRIVATE]));
  assert.equal((await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, left))).created, true);
});

test('readiness lost after the review refuses Create and writes nothing', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  const context = agentRecipeContextSchema.parse(await (await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: [] })).json());
  assert.equal(context.ready, true, 'the page offered Create');
  k.state.ready = false;
  assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request)), 'not_ready');
  assert.deepEqual(await k.agents(), []);
  // No replay record was written either: once setup is finished, the same request creates.
  k.state.ready = true;
  assert.equal((await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request))).created, true);
});

test('readiness is checked after the Channel, and only the member\'s second check follows it', async (t) => {
  const k = await kit(t);
  const order: string[] = [];
  const slack = await kitTransport(k);
  k.deps.slack = async () => ({ ...slack, lookupChannel: async (id) => { order.push('channel'); return slack.lookupChannel(id); } });
  k.deps.ready = async () => { order.push('ready'); return true; };
  k.deps.beforeInsert = () => { order.push('insert'); };
  const identity = k.deps.identity;
  k.deps.identity = new Proxy(identity, {
    get: (target, property) => {
      const value = Reflect.get(target, property, target) as unknown;
      if (property !== 'getOrganization' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return async () => { if (order.at(-1) !== 'member') order.push('member'); return identity.getOrganization(); };
    },
  });
  await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed()));
  assert.deepEqual(order, ['member', 'channel', 'ready', 'member', 'insert']);
});

// Finding 2 of the security delta review: authority is read again just before the write.

test('a member or installation revoked while Create waits on Slack or the model creates nothing', async (t) => {
  const suspend = (k: Kit, correlationId: string) => k.f.identity.updateMembershipAuthority({
    membershipId: k.members[MEMBER]!.membershipId,
    status: 'suspended',
    actorMembershipId: k.f.owner.membership.id,
    authenticationSurface: 'better_auth',
    correlationId,
    reasonCode: correlationId,
  });
  const during: Array<[string, (k: Kit, act: () => Promise<unknown>) => Promise<void>, (k: Kit) => Promise<unknown>]> = [
    ['the member is suspended during the model check', async (k, act) => {
      k.deps.ready = async () => { await act(); return true; };
    }, (k) => suspend(k, 'recipe_suspend_model')],
    ['the member is suspended during the Slack lookup', async (k, act) => {
      const slack = await kitTransport(k);
      k.deps.slack = async () => ({ ...slack, lookupChannel: async (id) => { await act(); return slack.lookupChannel(id); } });
    }, (k) => suspend(k, 'recipe_suspend_slack')],
    ['the installation is revoked during the model check', async (k, act) => {
      k.deps.ready = async () => { await act(); return true; };
    }, (k) => k.f.config.updateWorkspaceInstallation(k.workspaceId, { health: 'revoked' })],
  ];
  for (const [label, arrange, revoke] of during) {
    const k = await kit(t, { suffix: `recipe-stale-${during.findIndex(([name]) => name === label)}` });
    let acted = 0;
    let inserted = false;
    await arrange(k, async () => { acted += 1; await revoke(k); });
    k.deps.beforeInsert = () => { inserted = true; };
    const request = k.reviewed();
    await forbidden(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
    assert.equal(acted, 1, `${label}: the revocation happened after the first check passed`);
    assert.equal(inserted, false, `${label}: the store transaction was never reached`);
    assert.deepEqual(await k.agents(), [], label);
    assert.equal(
      await k.f.config.getAgentRecipeCreate({ workspaceId: k.workspaceId, membershipId: k.members[MEMBER]!.membershipId, requestId: request.requestId }),
      null, `${label}: no replay record`,
    );
  }
});

test('a handoff whose Slack user no longer resolves to the first check\'s membership is refused at the write', async (t) => {
  const k = await kit(t);
  // While Create waits on the model, the handoff's Slack user comes to resolve to another membership.
  const identity = k.deps.identity;
  let swapped = false;
  k.deps.ready = async () => { swapped = true; return true; };
  k.deps.identity = new Proxy(identity, {
    get: (target, property) => {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      if (property !== 'resolveSlackIdentity') return value.bind(target);
      return async (teamId: string, slackUserId: string, organizationId?: string) =>
        identity.resolveSlackIdentity(teamId, swapped ? SECOND_MEMBER : slackUserId, organizationId);
    },
  });
  await forbidden(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed()));
  assert.equal(swapped, true);
  assert.deepEqual(await k.agents(), []);
});

// Finding 3 of the security delta review: a Channel the member cannot see is indistinguishable from a missing one.

test('every Channel refusal makes the same Slack reads, logs nothing, and answers alike', async (t) => {
  const k = await kit(t);
  const logged: unknown[][] = [];
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { logged.push(args); });
  }
  const reads = async (request: AgentRecipeCreate) => {
    k.slack.calls.length = 0;
    const response = await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request);
    return { status: response.status, body: await response.json() as unknown, calls: [...k.slack.calls].sort() };
  };
  const hidden = await reads(k.reviewed({ channelId: OTHER_PRIVATE, channelName: 'board' }));
  const missing = await reads(k.reviewed({ channelId: 'C0MISSING', channelName: 'board' }));
  const archived = await reads(k.reviewed({ channelId: ARCHIVED, channelName: 'old' }));
  for (const answer of [hidden, missing, archived]) {
    assert.deepEqual(answer, { status: 409, body: { refused: 'channel_unavailable' }, calls: ['listMemberChannels', 'lookupChannel'] });
  }
  // Slack failing either read, or both, is the same answer again.
  const slack = await kitTransport(k);
  for (const failing of [['lookupChannel'], ['listMemberChannels'], ['lookupChannel', 'listMemberChannels']] as const) {
    const fail = (name: 'lookupChannel' | 'listMemberChannels') => (failing as readonly string[]).includes(name);
    k.deps.slack = async () => ({
      ...slack,
      lookupChannel: async (id) => { const channel = await slack.lookupChannel(id); if (fail('lookupChannel')) throw new Error('ratelimited'); return channel; },
      listMemberChannels: async (id) => { const joined = await slack.listMemberChannels(id); if (fail('listMemberChannels')) throw new Error('ratelimited'); return joined; },
    });
    assert.deepEqual(
      await reads(k.reviewed({ channelId: JOINED_PRIVATE, channelName: 'finance' })),
      { status: 409, body: { refused: 'channel_unavailable' }, calls: ['listMemberChannels', 'lookupChannel'] },
      failing.join('+'),
    );
  }
  k.deps.slack = async () => slack;
  // A Channel the member may choose makes the same two reads, so the reads say nothing either.
  assert.deepEqual((await reads(k.reviewed())).calls, ['listMemberChannels', 'lookupChannel']);
  assert.deepEqual(logged, [], 'no log line tells one refusal from another');
  assert.equal((await k.agents()).length, 1);
});

// Finding 4 of the security delta review: the body is capped as it streams.

test('a body with no Content-Length is cut off at the cap, before it is buffered or parsed', async (t) => {
  const k = await kit(t);
  const app = createAgentRecipeRoutes({ dependencies: () => k.deps });
  const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
  const stream = (limit: number) => {
    const state = { pulled: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.pulled === 0) controller.enqueue(new TextEncoder().encode('{"document":"'));
        else if (state.pulled < limit) controller.enqueue(chunk);
        else { controller.enqueue(new TextEncoder().encode('"}')); controller.close(); }
        state.pulled += 1;
      },
      cancel() { state.cancelled = true; },
    }, { highWaterMark: 0 });
    return { state, body };
  };
  const send = (path: string, body: ReadableStream<Uint8Array>) => {
    const request = new Request(`http://core.invalid${path}`, { method: 'POST', body, duplex: 'half' } as RequestInit);
    assert.equal(request.headers.get('content-length'), null);
    return app.request(request, undefined, withAgentRecipeHandoff(ENV as PlatformEnv, k.handoff(MEMBER)));
  };
  // 64 MiB on offer. The create route stops within a chunk of its cap and the context route within one of its own.
  const create = stream(1024);
  assert.equal(await refusal(await send(AGENT_RECIPE_CREATE_PATH, create.body)), 'invalid');
  assert.equal(create.state.cancelled, true, 'the stream was cancelled');
  assert.ok(create.state.pulled * chunk.byteLength < 1024 * 1024, `read ${create.state.pulled} chunks`);
  const context = stream(1024);
  const answer = await send(AGENT_RECIPE_CONTEXT_PATH, context.body);
  assert.equal(answer.status, 400);
  assert.equal(context.state.cancelled, true);
  assert.ok(context.state.pulled <= 3, `read ${context.state.pulled} chunks`);

  // A streamed body within the cap is read whole, with no Content-Length either.
  const small = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(JSON.stringify(k.reviewed()));
      controller.enqueue(bytes.slice(0, 100));
      controller.enqueue(bytes.slice(100));
      controller.close();
    },
  });
  assert.equal((await created(await send(AGENT_RECIPE_CREATE_PATH, small))).created, true);
  // A Content-Length that understates the body does not raise the cap, and bytes that are not UTF-8 are not parsed.
  const understated = await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, `{"services":[],"pad":"${'x'.repeat(8 * 1024)}"}`, {
    headers: { 'content-type': 'application/json', 'content-length': '10' },
  });
  assert.equal(understated.status, 400);
  const notText = await send(AGENT_RECIPE_CONTEXT_PATH, new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])); controller.close(); },
  }));
  assert.equal(notText.status, 400);
});

test('a person who is not an active member creates nothing', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  await forbidden(await k.post(AGENT_RECIPE_CREATE_PATH, STRANGER, request));
  // A member of another workspace, whose Slack user ID this installation has never seen.
  await forbidden(await k.post(AGENT_RECIPE_CREATE_PATH, 'W0ELSEWHERE', request));

  await k.f.identity.updateMembershipAuthority({
    membershipId: k.members[MEMBER]!.membershipId,
    status: 'suspended',
    actorMembershipId: k.f.owner.membership.id,
    authenticationSurface: 'better_auth',
    correlationId: 'recipe_suspend',
    reasonCode: 'recipe_suspend',
  });
  await forbidden(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
  await forbidden(await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: [] }));
  assert.deepEqual(await k.agents(), []);
  // The other member's standing is their own.
  assert.equal((await created(await k.post(AGENT_RECIPE_CREATE_PATH, SECOND_MEMBER, k.reviewed()))).created, true);
});

test('a member suspended after their first Create gets no replay answer', async (t) => {
  const k = await kit(t);
  const request = k.reviewed();
  await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
  await k.f.identity.updateMembershipAuthority({
    membershipId: k.members[MEMBER]!.membershipId,
    status: 'suspended',
    actorMembershipId: k.f.owner.membership.id,
    authenticationSurface: 'better_auth',
    correlationId: 'recipe_suspend_replay',
    reasonCode: 'recipe_suspend_replay',
  });
  await forbidden(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request));
});

test('a disabled installation serves no recipe call', async (t) => {
  // The host finds no active installation, so it has no env to attach a handoff to.
  for (const status of ['suspended', 'revoked', 'deleted', 'provisioning'] as const) {
    const lookup: InstallationLookup = {
      find: async () => ({ identity: { organizationId: 'org_a', installationId: 'inst_a' }, slackTeamId: 'T0ACME', status }),
      listActive: async () => [],
    };
    await assert.rejects(
      resolveInstallationEnv(lookup, { CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_a' }),
      InstallationContextError,
      status,
    );
  }
  assert.throws(() => withAgentRecipeHandoff({ CHICKPEA_TENANCY: 'installation' }, HANDOFF), InstallationContextError);

  // Core's own record: the workspace's Slack connection was revoked after the host's check.
  const k = await kit(t);
  await k.f.config.updateWorkspaceInstallation(k.workspaceId, { health: 'revoked' });
  await forbidden(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed()));
  await forbidden(await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: [] }));
  assert.deepEqual(await k.agents(), []);
});

test('an installation that never connected Slack serves no recipe call', async (t) => {
  const k = await kit(t, { install: false });
  await forbidden(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed()));
  await forbidden(await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: [] }));
});

test('Create has no fallback: a store without the recipe method fails the call and creates nothing', async (t) => {
  const k = await kit(t);
  t.mock.method(console, 'error', () => undefined);
  k.deps.config = {
    getWorkspaceInstallation: (id) => k.f.config.getWorkspaceInstallation(id),
    getChannel: (workspaceId, channelId) => k.f.config.getChannel(workspaceId, channelId),
    getAgentRecipeCreate: async () => null,
    // What an RPC to a state store on older code does.
    createAgentFromRecipe: async () => { throw missingMethodError('configRecipe'); },
  };
  const response = await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, k.reviewed());
  assert.equal(response.status, 500);
  assert.deepEqual(agentRecipeFailedSchema.parse(await response.json()), { error: 'internal_error' });
  assert.deepEqual(await k.agents(), []);
});

// recipeAgentReady, the one answer both calls use.

const unavailable = (answer: ModelUnavailable | undefined) => async () => async () => answer;

test('recipeAgentReady covers every state a workspace\'s model resolution can be in', async (t) => {
  const f = await createManagementAdapterFixture('recipe-ready-states');
  t.after(() => f.close());
  const workspaceId = f.owner.user.slackTeamId;
  const ready = (modelReadiness: () => Promise<(model: string) => Promise<ModelUnavailable | undefined>>, env: NodeJS.ProcessEnv = {}) =>
    recipeAgentReady({ config: f.config, workspaceId, modelReadiness, env });

  // No installation: nothing resolves, and the provider is never asked.
  assert.equal(await ready(async () => { throw new Error('not asked'); }), false);

  await f.config.materializeChickpeaAgent();
  await f.config.ensureWorkspaceInstallation({ workspaceId, teamId: workspaceId, transportMode: 'direct', runtimeContract: 'chickpea-v1' });
  // A freshly installed workspace: no default model is chosen yet.
  assert.equal(await ready(unavailable(undefined)), false);

  await f.config.putWorkspaceModelDefault({ workspaceId, modelId: OPUS, provenance: 'admin_selected' });
  const asked: string[] = [];
  assert.equal(await ready(async () => async (model) => { asked.push(model); return undefined; }), true);
  assert.deepEqual(asked, [OPUS], 'the model checked is the workspace default a new Agent follows');

  // Each reason the default cannot serve a turn now.
  assert.equal(await ready(unavailable({ unavailable: 'credential_missing' })), false);
  assert.equal(await ready(unavailable({ unavailable: 'funding_not_offered' })), false);
  assert.equal(await ready(unavailable({ unavailable: 'model_unsupported', message: 'Not in the catalog.' })), false);

  // A failure to read the provider's state is not an answer.
  await assert.rejects(ready(async () => { throw new Error('store unavailable'); }), /store unavailable/);
});

test('recipeAgentReady on a legacy workspace follows the deployment\'s fallback model', async (t) => {
  const f = await createManagementAdapterFixture('recipe-ready-legacy');
  t.after(() => f.close());
  const workspaceId = f.owner.user.slackTeamId;
  await f.config.createAgent({
    id: 'agent_legacy', name: 'Legacy', instructions: 'Answer.', enabled: true, lifecycle: 'active',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await f.config.ensureWorkspaceInstallation({ workspaceId, teamId: workspaceId, transportMode: 'direct', runtimeContract: 'legacy' });
  const asked: string[] = [];
  const readiness = async () => async (model: string) => { asked.push(model); return undefined; };
  assert.equal(await recipeAgentReady({ config: f.config, workspaceId, modelReadiness: readiness, env: {} }), false);
  assert.equal(await recipeAgentReady({ config: f.config, workspaceId, modelReadiness: readiness, env: { SLACK_TAG_MODEL: OPUS } }), true);
  assert.deepEqual(asked, [OPUS]);
});

test('a provider removed after the review refuses Create, by the readiness a turn uses', async (t) => {
  await withEnv(NO_DEPLOYMENT_KEYS, async () => {
    resetPlatformFundingForTests();
    invalidateProviderKeyCache();
    useDeploymentKeyring(t);
    t.after(() => { resetPlatformFundingForTests(); invalidateProviderKeyCache(); });
    const k = await kit(t);
    const { settings, config } = k.f;
    k.deps.ready = (workspaceId) => recipeAgentReady({
      config, workspaceId, modelReadiness: () => resolveModelReadiness({ settings, env: undefined }),
    });
    const contextReady = async () =>
      agentRecipeContextSchema.parse(await (await k.post(AGENT_RECIPE_CONTEXT_PATH, MEMBER, { services: [] })).json()).ready;

    // Freshly installed: no provider, no default.
    assert.equal(await contextReady(), false);
    await settings.setSetting(PROVIDER_KEY_SETTING_KEYS.anthropic, FAKE_PROVIDER_KEYS.anthropic);
    invalidateProviderKeyCache();
    assert.equal(await contextReady(), false, 'a provider key alone chooses no default model');
    await config.putWorkspaceModelDefault({ workspaceId: k.workspaceId, modelId: OPUS, provenance: 'admin_selected' });
    assert.equal(await contextReady(), true);

    // The member reviews while the workspace is ready, and then the provider's key is removed.
    const request = k.reviewed();
    await settings.deleteSetting(PROVIDER_KEY_SETTING_KEYS.anthropic);
    invalidateProviderKeyCache();
    assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request)), 'not_ready');
    assert.equal(await contextReady(), false);
    assert.deepEqual(await k.agents(), []);

    // The default model is cleared instead: the same refusal.
    await settings.setSetting(PROVIDER_KEY_SETTING_KEYS.anthropic, FAKE_PROVIDER_KEYS.anthropic);
    invalidateProviderKeyCache();
    const current = await config.getWorkspaceModelDefault(k.workspaceId);
    await config.putWorkspaceModelDefault({ workspaceId: k.workspaceId, modelId: 'anthropic/not-a-model', provenance: 'admin_selected' }, current!.revision);
    assert.equal(await refusal(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request)), 'not_ready');
    assert.deepEqual(await k.agents(), []);

    // Setup is finished again: the reviewed request creates.
    const broken = await config.getWorkspaceModelDefault(k.workspaceId);
    await config.putWorkspaceModelDefault({ workspaceId: k.workspaceId, modelId: OPUS, provenance: 'admin_selected' }, broken!.revision);
    assert.equal((await created(await k.post(AGENT_RECIPE_CREATE_PATH, MEMBER, request))).created, true);
  });
});
