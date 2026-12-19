import assert from 'node:assert/strict';
import test from 'node:test';

import type { AuthPrincipal } from '../src/auth/types.ts';
import {
  resolveConnectionAccountSecret,
  saveConnectionAccountSecret,
  tombstoneConnectionAccountSecret,
} from '../src/config/connector-secrets.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import type { ConnectionAccountPolicy } from '../src/config/types.ts';
import type { ConnectionCheckOutcome } from '../src/connections/connection-check.ts';
import {
  CONNECTION_HEALTH_ACTIONS_VARIABLE,
  CredentialRejectionMonitor,
  KEY_MISSING_EVENT,
  KEY_REJECTED_EVENT,
  KEY_UNCONFIRMED_EVENT,
  REPLACE_KEY_NOTE,
  confirmMissingCredential,
  confirmRejectedCredential,
  connectionHealthMode,
  demotedNote,
  noteFor,
  sendsStaticKey,
  type ConnectionHealthDependencies,
  type ConnectionHealthMode,
  type KeyRejectedMessage,
  type MissingKeyDependencies,
  type RejectedCredential,
} from '../src/connections/connection-health.ts';
import type { ConnectionReasonCode } from '../src/connections/connection-reason.ts';
import { ConnectionAccountService, markConnectionAccountNeedsAttention } from '../src/connections/store.ts';
import { saveConnectionCredential } from '../src/management/connection-credential.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';

const WORKSPACE = 'T_HEALTH';
const AGENT = 'agent_support';
const OWNER = 'membership_owner';
const CREATOR = 'membership_creator';

const POLICIES = {
  api: {
    kind: 'api', allowedHosts: ['api.example.test'], pathPrefixes: ['/v1'], headerName: 'Authorization',
    headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'HEAD'], authMode: 'credential',
  },
  mcp_bearer: {
    kind: 'mcp', url: 'https://mcp.example.test/mcp', transport: 'streamable-http', authMode: 'bearer',
    headerNames: [], discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
  },
  mcp_header: {
    kind: 'mcp', url: 'https://mcp.example.test/mcp', transport: 'streamable-http', authMode: 'none',
    headerNames: [], credentialHeaderName: 'x-api-key', discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
  },
} satisfies Record<string, ConnectionAccountPolicy>;
type PolicyName = keyof typeof POLICIES;

function principal(membershipId: string, role: AuthPrincipal['role']): AuthPrincipal {
  return {
    userId: `user_${membershipId}`, membershipId, organizationId: 'organization_health', role,
    authenticatorKind: 'test', credentialId: `credential_${membershipId}`, correlationId: 'health', machine: false,
  };
}

async function fixture(options: { policy?: PolicyName; ownerKind?: 'team' | 'member' } = {}) {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  await config.createAgent({
    id: AGENT, name: 'Support', instructions: 'Answer support questions.', enabled: true,
    creatorMembershipId: CREATOR, editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.ensureWorkspaceInstallation({ workspaceId: WORKSPACE, transportMode: 'direct', defaultAgentId: AGENT });
  const personal = options.ownerKind === 'member';
  const account = await config.putConnectionAccount({
    id: 'connection_tickets', workspaceId: WORKSPACE,
    ownerKind: personal ? 'member' : 'team', ...(personal ? { ownerMembershipId: CREATOR } : {}),
    createdByMembershipId: CREATOR, providerId: 'tickets', label: 'Tickets', lifecycle: 'ready',
    secretRefId: 'secret_tickets', policy: POLICIES[options.policy ?? 'api'],
  }, 0, 'system');
  await saveConnectionAccountSecret(account.secretRefId, 'tickets-key-old', undefined, settings, 'system');
  const binding = await config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: account.id, providerId: 'tickets', allowedCapabilities: [], enabled: true,
  }, 'system');
  for (const [scheduleId, required] of [['schedule_tickets', [account.id]], ['schedule_digest', []]] as const) {
    await config.putAgentScheduleReference({
      scheduleId, agentId: AGENT, workspaceId: WORKSPACE, channelId: 'C_HEALTH', destinationKind: 'channel',
      destinationBindingDigest: null, createdByMembershipId: CREATOR, runsAsMembershipId: CREATOR,
      authorityReceiptId: `authority_${scheduleId}`, requiredConnectionAccountIds: [...required], state: 'active',
    }, undefined, 'system');
  }
  const current = async () => (await config.listConnectionAccounts(WORKSPACE)).find(({ id }) => id === account.id)!;
  const schedule = (id = 'schedule_tickets') => config.getAgentScheduleReference(id);
  return {
    config, settings, account, binding, current, schedule,
    close() { config.close(); settings.close(); },
  };
}

for (const name of Object.keys(POLICIES) as PolicyName[]) {
  test(`replacing a rejected ${name} key in Admin makes it ready and resumes the schedules it paused`, async () => {
    const f = await fixture({ policy: name });
    try {
      assert.equal(await markConnectionAccountNeedsAttention(f.config, f.account, { code: 'key_rejected', status: 401, at: Date.now() }), true);
      assert.deepEqual((await f.schedule())?.connectionPauseAccountIds, [f.account.id]);
      const demoted = await f.current();
      const service = new ConnectionAccountService({ config: f.config, settings: f.settings });
      const ready = await service.setCredentialForAgent({
        principal: principal(OWNER, 'owner'), agentId: AGENT, connectionAccountId: f.account.id,
        expectedRevision: demoted.revision, credential: 'tickets-key-new',
      });
      assert.equal(ready.lifecycle, 'ready');
      const schedule = await f.schedule();
      assert.equal(schedule?.state, 'active');
      assert.equal(schedule?.connectionPauseAccountIds, undefined);
      assert.equal((await f.schedule('schedule_digest'))?.state, 'active');
    } finally { f.close(); }
  });
}

test('a key saved through the setup page or the Slack key form resumes the schedules its demotion paused', async () => {
  const f = await fixture();
  try {
    await markConnectionAccountNeedsAttention(f.config, f.account, { code: 'key_rejected', status: 401, at: Date.now() });
    const demoted = await f.current();
    await saveConnectionCredential({ config: f.config, settings: f.settings }, { account: demoted, binding: f.binding },
      'tickets-key-new', { editor: 'system', surface: 'slack', retired: async () => false });
    assert.equal((await f.current()).lifecycle, 'ready');
    assert.equal(await resolveConnectionAccountSecret({ secretRefId: f.account.secretRefId }, undefined, f.settings), 'tickets-key-new');
    const schedule = await f.schedule();
    assert.equal(schedule?.state, 'active');
    assert.equal(schedule?.connectionPauseAccountIds, undefined);
  } finally { f.close(); }
});

type Answer = number | 'network';

function answering(answer: Answer, code?: ConnectionReasonCode): ConnectionCheckOutcome {
  const url = 'https://api.example.test/v1';
  const reason = (reasonCode: ConnectionReasonCode, status?: number) => ({
    code: code ?? reasonCode, summary: 'synthetic', evidence: status === undefined ? {} : { status }, nextStep: 'synthetic',
  });
  if (answer === 'network') return { kind: 'unreachable', url, detail: 'network', reason: reason('unreachable') };
  if (answer >= 200 && answer < 300) return { kind: 'ok', url, status: answer };
  if (answer === 401) return { kind: 'key_rejected', url, status: 401, detail: 'rejected', reason: reason('key_rejected', 401) };
  if (answer === 403) return { kind: 'not_permitted', url, status: 403, detail: 'refused', reason: reason('not_permitted', 403) };
  if (answer === 404) return { kind: 'path_not_found', url, status: 404, detail: 'missing', reason: reason('path_not_found', 404) };
  if (answer === 429) return { kind: 'inconclusive', url, status: 429, detail: 'slow down', reason: reason('rate_limited', 429) };
  return { kind: 'unreachable', url, status: answer, detail: 'server error', reason: reason('server_error', answer) };
}

interface Member { id: string; role: 'owner' | 'admin' | 'member'; slackUserId: string; name?: string; status?: 'active' | 'suspended' }

const MEMBERS: Member[] = [
  { id: CREATOR, role: 'admin', slackUserId: 'U_CREATOR', name: 'Dana Creator' },
  { id: OWNER, role: 'owner', slackUserId: 'U_OWNER', name: 'Olu Owner' },
];

function identityOf(members: Member[]): ConnectionHealthDependencies['identity'] {
  const membership = (member: Member) => ({
    id: member.id, organizationId: 'organization_health', userId: `user_${member.id}`, role: member.role,
    status: member.status ?? 'active', createdAt: 0, updatedAt: 0,
  });
  return {
    getMembership: async (id: string) => {
      const member = members.find((candidate) => candidate.id === id);
      return member ? membership(member) : undefined;
    },
    getUser: async (userId: string) => {
      const member = members.find((candidate) => `user_${candidate.id}` === userId);
      return member && {
        id: userId, slackTeamId: WORKSPACE, slackUserId: member.slackUserId, displayName: member.name ?? null,
        contactEmail: null, createdAt: 0, updatedAt: 0,
      };
    },
    listMemberships: async () => members.map(membership),
    listExternalIdentities: async () => members.map((member) => ({
      membershipId: member.id, slackTeamId: WORKSPACE, slackUserId: member.slackUserId,
    })),
  } as unknown as ConnectionHealthDependencies['identity'];
}

function health(
  f: Awaited<ReturnType<typeof fixture>>,
  options: {
    mode?: ConnectionHealthMode;
    answer?: Answer | (() => Promise<ConnectionCheckOutcome>);
    code?: ConnectionReasonCode;
    members?: Member[];
    undeliverable?: string[];
    url?: string | undefined;
  } = {},
) {
  const checks: RejectedCredential[] = [];
  const dms: Array<{ slackUserId: string; message: KeyRejectedMessage }> = [];
  const events: Array<Record<string, unknown>> = [];
  const answer = options.answer ?? 401;
  const dependencies: ConnectionHealthDependencies = {
    config: f.config,
    identity: identityOf(options.members ?? MEMBERS),
    mode: options.mode ?? 'act',
    now: () => Date.UTC(2026, 10, 30, 14, 2),
    check: async (rejection) => {
      checks.push(rejection);
      return typeof answer === 'function' ? answer() : answering(answer, options.code);
    },
    sendDm: async (_workspaceId, slackUserId, message) => {
      if (options.undeliverable?.includes(slackUserId)) return false;
      dms.push({ slackUserId, message });
      return true;
    },
    connectionsUrl: async (agentId) => 'url' in options ? options.url : `https://chickpea.example.test/admin/agents/${agentId}?tab=connections`,
    log: (event) => events.push(event),
  };
  return { dependencies, checks, dms, events };
}

const REJECTION: RejectedCredential = {
  workspaceId: WORKSPACE, agentId: AGENT, actorMembershipId: CREATOR, connectionAccountId: 'connection_tickets',
};

test('the rollout variable acts only when set to act', () => {
  assert.equal(connectionHealthMode(undefined), 'record');
  assert.equal(connectionHealthMode({ [CONNECTION_HEALTH_ACTIONS_VARIABLE]: 'record' }), 'record');
  assert.equal(connectionHealthMode({ [CONNECTION_HEALTH_ACTIONS_VARIABLE]: 'Act' }), 'record');
  assert.equal(connectionHealthMode({ [CONNECTION_HEALTH_ACTIONS_VARIABLE]: ' act ' }), 'act');
});

test('only a key Chickpea must send is a static key: never OAuth, never an optional header key', () => {
  assert.equal(sendsStaticKey(POLICIES.api), true);
  assert.equal(sendsStaticKey(POLICIES.mcp_bearer), true);
  assert.equal(sendsStaticKey(POLICIES.mcp_header), true);
  assert.equal(sendsStaticKey({ ...POLICIES.mcp_header, credentialOptional: true }), false);
  assert.equal(sendsStaticKey({ ...POLICIES.mcp_bearer, authMode: 'oauth' }), false);
  assert.equal(sendsStaticKey({ ...POLICIES.mcp_bearer, authMode: 'none' }), false);
  assert.equal(sendsStaticKey({ ...POLICIES.api, authMode: 'oauth', oauthProvider: 'google' } as ConnectionAccountPolicy), false);
});

for (const name of Object.keys(POLICIES) as PolicyName[]) {
  test(`record mode: a ${name} 401 confirmed by a second 401 is logged with what act would do, and nothing changes`, async () => {
    const f = await fixture({ policy: name });
    try {
      const h = health(f, { mode: 'record' });
      assert.deepEqual(await confirmRejectedCredential(REJECTION, h.dependencies), { kind: 'recorded' });
      assert.equal((await f.current()).lifecycle, 'ready');
      assert.equal((await f.schedule())?.state, 'active');
      assert.deepEqual(h.dms, []);
      assert.deepEqual(h.events, [{
        event: KEY_REJECTED_EVENT, workspaceId: WORKSPACE, agentId: AGENT, connectionAccountId: f.account.id,
        connection: POLICIES[name].kind, checkedAt: name === 'api' ? 'prefix' : 'tools_list',
        code: 'key_rejected', status: 401, mode: 'record',
        action: 'would_demote', schedules: 1,
      }]);
    } finally { f.close(); }
  });

  test(`act mode: a ${name} 401 confirmed by a second 401 demotes, pauses its schedules and DMs once`, async () => {
    const f = await fixture({ policy: name });
    try {
      const h = health(f);
      const outcome = await confirmRejectedCredential(REJECTION, h.dependencies);
      assert.deepEqual(outcome, {
        kind: 'demoted', label: 'Tickets', pausedSchedules: 1, asked: { kind: 'person', membershipId: CREATOR, name: 'Dana Creator' },
      });
      const demoted = await f.current();
      assert.equal(demoted.lifecycle, 'needs_attention');
      assert.deepEqual(demoted.policy.kind !== 'managed' && demoted.policy.attention,
        { code: 'key_rejected', status: 401, at: Date.UTC(2026, 10, 30, 14, 2) }, 'the demotion records why, at the DM\'s time');
      const schedule = await f.schedule();
      assert.equal(schedule?.state, 'needs_attention');
      assert.deepEqual(schedule?.connectionPauseAccountIds, [f.account.id]);
      assert.equal((await f.schedule('schedule_digest'))?.state, 'active');
      assert.deepEqual(h.checks, [REJECTION]);
      assert.deepEqual(h.dms.map(({ slackUserId }) => slackUserId), ['U_CREATOR']);
      assert.deepEqual(h.events.map(({ event, action, schedules, asked }) => ({ event, action, schedules, asked })),
        [{ event: KEY_REJECTED_EVENT, action: 'demoted', schedules: 1, asked: 'person' }]);
    } finally { f.close(); }
  });
}

test('an MCP 401 that now asks for a sign-in also counts as the key being rejected', async () => {
  const f = await fixture({ policy: 'mcp_bearer' });
  try {
    const h = health(f, { code: 'needs_sign_in' });
    assert.equal((await confirmRejectedCredential(REJECTION, h.dependencies)).kind, 'demoted');
    assert.equal(h.events[0]?.code, 'needs_sign_in');
    const demoted = await f.current();
    assert.equal(demoted.policy.kind === 'mcp' && demoted.policy.attention?.code, 'needs_sign_in');
  } finally { f.close(); }
});

for (const answer of [200, 403, 404, 429, 500, 503, 'network'] as const) {
  test(`a 401 whose confirming check answers ${answer} changes nothing in either mode`, async () => {
    for (const mode of ['record', 'act'] as const) {
      const f = await fixture();
      try {
        const h = health(f, { mode, answer });
        assert.deepEqual(await confirmRejectedCredential(REJECTION, h.dependencies), { kind: 'unconfirmed' });
        assert.equal((await f.current()).lifecycle, 'ready');
        assert.equal((await f.schedule())?.state, 'active');
        assert.deepEqual(h.dms, []);
        assert.deepEqual(h.events.map(({ event, status }) => ({ event, status })),
          [{ event: KEY_UNCONFIRMED_EVENT, status: answer === 'network' ? undefined : answer }]);
        assert.equal('checkedAt' in h.events[0]!, answer !== 'network', 'checkedAt only when an HTTP answer came back');
      } finally { f.close(); }
    }
  });
}

test('a check that fails to run, or a connection that is not a ready static key, never demotes', async () => {
  const f = await fixture();
  try {
    const monitor = new CredentialRejectionMonitor();
    const thrown = health(f, { answer: async () => { throw new Error('check broke'); } });
    assert.deepEqual(await monitor.report(REJECTION, async () => thrown.dependencies), { kind: 'unconfirmed' });
    assert.equal((await f.current()).lifecycle, 'ready');
    const oauth = await f.config.putConnectionAccount({
      ...await f.current(), policy: { ...POLICIES.mcp_bearer, authMode: 'oauth' },
    }, (await f.current()).revision, 'system');
    const h = health(f);
    assert.deepEqual(await confirmRejectedCredential(REJECTION, h.dependencies), { kind: 'ignored' });
    assert.deepEqual(h.checks, []);
    await f.config.putConnectionAccount({ ...oauth, policy: POLICIES.api, lifecycle: 'pending' }, oauth.revision, 'system');
    assert.deepEqual(await confirmRejectedCredential(REJECTION, h.dependencies), { kind: 'ignored' });
    assert.deepEqual(await confirmRejectedCredential({ ...REJECTION, connectionAccountId: 'connection_missing' }, h.dependencies), { kind: 'ignored' });
    assert.deepEqual(h.checks, []);
  } finally { f.close(); }
});

test('a burst of failing calls makes one check and one DM, and every call reads the same outcome', async () => {
  const f = await fixture();
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const h = health(f, { answer: async () => { await held; return answering(401); } });
    let now = 1_000_000;
    const monitor = new CredentialRejectionMonitor(5 * 60_000, () => now);
    const burst = Array.from({ length: 6 }, () => monitor.report(REJECTION, async () => h.dependencies));
    release();
    const outcomes = await Promise.all(burst);
    assert.equal(h.checks.length, 1);
    assert.equal(h.dms.length, 1);
    assert.ok(outcomes.every((outcome) => outcome.kind === 'demoted'));
    now += 60_000;
    assert.equal((await monitor.report(REJECTION, async () => h.dependencies)).kind, 'ignored');
    assert.equal(h.checks.length, 1, 'a demoted connection is not checked again');
    assert.equal(h.dms.length, 1);
  } finally { f.close(); }
});

test('an unconfirmed or recorded 401 is not checked again inside the window', async () => {
  for (const [mode, answer, kind] of [['act', 200, 'unconfirmed'], ['record', 401, 'recorded']] as const) {
    const f = await fixture();
    try {
      const h = health(f, { mode, answer });
      let now = 1_000_000;
      const monitor = new CredentialRejectionMonitor(5 * 60_000, () => now);
      assert.equal((await monitor.report(REJECTION, async () => h.dependencies)).kind, kind);
      now += 4 * 60_000;
      assert.equal((await monitor.report(REJECTION, async () => h.dependencies)).kind, kind);
      assert.equal(h.checks.length, 1);
      now += 2 * 60_000;
      assert.equal((await monitor.report(REJECTION, async () => h.dependencies)).kind, kind);
      assert.equal(h.checks.length, 2);
    } finally { f.close(); }
  }
});

test('a 401 after a demoted key is replaced gets its own check inside the window, never the earlier outcome', async () => {
  const f = await fixture();
  try {
    let answer = 401;
    const h = health(f, { answer: async () => answering(answer) });
    const monitor = new CredentialRejectionMonitor(5 * 60_000, () => 1_000_000);
    assert.equal((await monitor.report(REJECTION, async () => h.dependencies)).kind, 'demoted');
    const service = new ConnectionAccountService({ config: f.config, settings: f.settings });
    const replace = async () => service.setCredentialForAgent({
      principal: principal(OWNER, 'owner'), agentId: AGENT, connectionAccountId: f.account.id,
      expectedRevision: (await f.current()).revision, credential: 'tickets-key-new',
    });
    await replace();
    answer = 200;
    assert.equal((await monitor.report(REJECTION, async () => h.dependencies)).kind, 'unconfirmed');
    assert.equal(h.checks.length, 2);
    assert.equal((await f.current()).lifecycle, 'ready');
    assert.equal(h.dms.length, 1);
  } finally { f.close(); }
});

test('two isolates confirming at once demote once and send one DM', async () => {
  const f = await fixture();
  try {
    const h = health(f);
    const outcomes = await Promise.all([
      new CredentialRejectionMonitor().report(REJECTION, async () => h.dependencies),
      new CredentialRejectionMonitor().report(REJECTION, async () => h.dependencies),
    ]);
    assert.deepEqual(outcomes.map(({ kind }) => kind).sort(), ['demoted', 'superseded']);
    assert.equal(h.dms.length, 1);
  } finally { f.close(); }
});

test('one DM per state change: a replaced key that is later revoked again sends a new one', async () => {
  const f = await fixture();
  try {
    const h = health(f);
    assert.equal((await confirmRejectedCredential(REJECTION, h.dependencies)).kind, 'demoted');
    assert.equal((await confirmRejectedCredential(REJECTION, h.dependencies)).kind, 'ignored');
    assert.equal(h.dms.length, 1);
    const service = new ConnectionAccountService({ config: f.config, settings: f.settings });
    await service.setCredentialForAgent({
      principal: principal(OWNER, 'owner'), agentId: AGENT, connectionAccountId: f.account.id,
      expectedRevision: (await f.current()).revision, credential: 'tickets-key-new',
    });
    assert.equal((await f.schedule())?.state, 'active');
    assert.equal((await confirmRejectedCredential(REJECTION, h.dependencies)).kind, 'demoted');
    assert.equal(h.dms.length, 2);
    assert.equal((await f.schedule())?.state, 'needs_attention');
  } finally { f.close(); }
});

test('the DM goes to a personal connection\'s owner, a team connection\'s creator while an Admin, else the Owners', async () => {
  const personal = await fixture({ ownerKind: 'member' });
  try {
    const members: Member[] = [{ id: CREATOR, role: 'member', slackUserId: 'U_CREATOR' }, MEMBERS[1]!];
    const h = health(personal, { members });
    const outcome = await confirmRejectedCredential({ ...REJECTION, actorMembershipId: OWNER }, h.dependencies);
    assert.deepEqual(outcome.kind === 'demoted' && outcome.asked, { kind: 'person', membershipId: CREATOR });
    assert.deepEqual(h.dms.map(({ slackUserId }) => slackUserId), ['U_CREATOR']);
  } finally { personal.close(); }

  for (const [why, members, undeliverable] of [
    ['a creator who is only a member', [{ id: CREATOR, role: 'member', slackUserId: 'U_CREATOR' }, MEMBERS[1]!], []],
    ['a creator no longer active', [{ ...MEMBERS[0]!, status: 'suspended' }, MEMBERS[1]!], []],
    ['a creator whose DM fails', MEMBERS, ['U_CREATOR']],
  ] as const) {
    const team = await fixture();
    try {
      const h = health(team, { members: [...members], undeliverable: [...undeliverable] });
      const outcome = await confirmRejectedCredential(REJECTION, h.dependencies);
      assert.deepEqual(outcome.kind === 'demoted' && outcome.asked, { kind: 'owners' }, why);
      assert.deepEqual(h.dms.map(({ slackUserId }) => slackUserId), ['U_OWNER'], why);
    } finally { team.close(); }
  }

  const unreachable = await fixture();
  try {
    const h = health(unreachable, { undeliverable: ['U_CREATOR', 'U_OWNER'] });
    const outcome = await confirmRejectedCredential(REJECTION, h.dependencies);
    assert.deepEqual(outcome.kind === 'demoted' && outcome.asked, { kind: 'nobody' });
    assert.equal((await unreachable.current()).lifecycle, 'needs_attention', 'the demotion stands without a DM');
  } finally { unreachable.close(); }
});

test('the DM names the service, the Agent, the status, what is paused, and links to the key editor', async () => {
  const f = await fixture();
  try {
    const h = health(f);
    await confirmRejectedCredential(REJECTION, h.dependencies);
    const { message } = h.dms[0]!;
    const shown = JSON.stringify(message.blocks);
    assert.match(message.text, /^Tickets stopped accepting its key, so Support can't use it\./);
    assert.match(shown, /\*Tickets\* stopped accepting its key\. api\.example\.test answered HTTP 401 when Support used it <!date\^/);
    assert.match(shown, /and again when Chickpea checked/);
    assert.match(shown, /Until the key is replaced, Support can't use Tickets, and 1 schedule that needs it is paused\./);
    assert.match(shown, /"text":"Replace key"/);
    assert.match(shown, /"url":"https:\/\/chickpea\.example\.test\/admin\/agents\/agent_support\?tab=connections"/);
    assert.match(shown, /its schedules resume/);
    assert.doesNotMatch(shown, /tickets-key/);
  } finally { f.close(); }

  const noUrl = await fixture();
  try {
    const h = health(noUrl, { url: undefined });
    await confirmRejectedCredential(REJECTION, h.dependencies);
    const shown = JSON.stringify(h.dms[0]!.message.blocks);
    assert.doesNotMatch(shown, /"type":"actions"/);
    assert.match(shown, /Replace it on this Agent's Connections tab in Chickpea Admin\./);
  } finally { noUrl.close(); }
});

test('the failing turn is told who was asked to replace the key, within Flue\'s 300-character reason', () => {
  const long = 'A connection label that someone made far too long to read comfortably';
  const notes = [
    demotedNote({ kind: 'demoted', label: 'Tickets', pausedSchedules: 2, asked: { kind: 'person', membershipId: CREATOR, name: 'Dana Creator' } }, OWNER),
    demotedNote({ kind: 'demoted', label: 'Tickets', pausedSchedules: 0, asked: { kind: 'person', membershipId: CREATOR, name: 'Dana Creator' } }, CREATOR),
    demotedNote({ kind: 'demoted', label: long, pausedSchedules: 12, asked: { kind: 'owners' } }, OWNER),
    demotedNote({ kind: 'demoted', label: long, pausedSchedules: 12, asked: { kind: 'nobody' } }, OWNER),
  ];
  assert.equal(notes[0], 'Tickets rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 2 schedules that use it. ' +
    'Dana Creator got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don\'t retry.');
  assert.match(notes[1]!, /turned it off\. The person you are talking to got a Slack DM/);
  assert.match(demotedNote({ kind: 'demoted', label: 'Tickets', pausedSchedules: 1, asked: { kind: 'owners' } }, OWNER),
    /and paused 1 schedule that uses it\./);
  assert.match(demotedNote({ kind: 'demoted', label: 'Tickets', pausedSchedules: 0, asked: { kind: 'person', membershipId: CREATOR } }, OWNER),
    /The person who set it up got a Slack DM/);
  assert.match(notes[2]!, /The workspace Owners got a Slack DM/);
  assert.match(notes[3]!, /No one could be messaged/);
  for (const note of notes) assert.ok(note.length <= 300, `${note.length}: ${note}`);
});

test('the DM\'s notification text escapes the connection and Agent names', async () => {
  const f = await fixture();
  try {
    await f.config.putConnectionAccount({ ...await f.current(), label: 'Tickets <!channel>' }, (await f.current()).revision, 'system');
    const h = health(f);
    await confirmRejectedCredential(REJECTION, h.dependencies);
    assert.doesNotMatch(h.dms[0]!.message.text, /<!channel>/);
  } finally { f.close(); }
});

test('the log says where the confirming check asked, so a bare-prefix confirmation stands apart', async () => {
  const f = await fixture();
  try {
    const h = health(f, {
      mode: 'record',
      answer: async () => ({ kind: 'key_rejected', url: 'https://api.example.test/v1/tickets', status: 401, detail: 'x',
        reason: { code: 'key_rejected', summary: 's', evidence: { status: 401 }, nextStep: 'n' } }),
    });
    await confirmRejectedCredential(REJECTION, h.dependencies);
    assert.equal(h.events[0]?.checkedAt, 'path');
  } finally { f.close(); }
});

test('a schedule pause that fails after the demotion landed still sends the DM', async () => {
  const f = await fixture();
  try {
    const original = f.config.putAgentScheduleReference.bind(f.config);
    f.config.putAgentScheduleReference = async () => { throw new Error('schedule store unavailable'); };
    const h = health(f);
    const outcome = await confirmRejectedCredential(REJECTION, h.dependencies);
    f.config.putAgentScheduleReference = original;
    assert.equal(outcome.kind, 'demoted');
    assert.equal((await f.current()).lifecycle, 'needs_attention');
    assert.equal(h.dms.length, 1);
    assert.equal(h.events[0]?.schedulePause, 'failed');
  } finally { f.close(); }

  const oauth = await fixture();
  try {
    oauth.config.putAgentScheduleReference = async () => { throw new Error('schedule store unavailable'); };
    await assert.rejects(markConnectionAccountNeedsAttention(oauth.config, oauth.account, { code: 'sign_in_expired', at: Date.now() }), /schedule store unavailable/,
      'the shared demotion helper still throws for its other callers');
  } finally { oauth.close(); }
});

test('record mode never holds the failing request and names where a key is replaced; act mode waits at most the bound', async () => {
  const never = new Promise<never>(() => undefined);
  const started = Date.now();
  const recorded = await noteFor(never, 'record', CREATOR, 60_000);
  assert.equal(recorded, REPLACE_KEY_NOTE);
  assert.match(recorded!, /Replace key on this Agent's Connections tab in Chickpea Admin, or in Slack with the Replace key button request_setup posts/);
  assert.ok(recorded!.length < 300, 'Flue cuts an unavailable MCP server\'s reason at 300 characters');
  assert.equal(await noteFor(never, 'act', CREATOR, 20), undefined);
  assert.ok(Date.now() - started < 5_000);
  const demoted = Promise.resolve({ kind: 'demoted' as const, label: 'Tickets', pausedSchedules: 0, asked: { kind: 'owners' as const } });
  assert.match(await noteFor(demoted, 'act', CREATOR, 1_000) ?? '', /^Tickets rejected its saved key twice/);
  assert.equal(await noteFor(Promise.resolve({ kind: 'recorded' as const }), 'act', CREATOR, 1_000), undefined);
});

function missingKey(
  f: Awaited<ReturnType<typeof fixture>>,
  mode: ConnectionHealthMode,
): { dependencies: MissingKeyDependencies; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    dependencies: {
      config: f.config,
      mode,
      now: () => 1_800_000_000_000,
      log: (event) => events.push(event),
      keySaved: async (account) => await resolveConnectionAccountSecret(account, undefined, f.settings) !== undefined,
    },
  };
}

test('a turn that finds a ready account\'s slot empty is recorded, or turns the connection off as key_missing, with nothing sent', async () => {
  const missing = { workspaceId: WORKSPACE, agentId: AGENT, actorMembershipId: CREATOR, connectionAccountId: 'connection_tickets' };
  const f = await fixture();
  try {
    await tombstoneConnectionAccountSecret(f.account.secretRefId, undefined, f.settings, 'system');
    const recorded = missingKey(f, 'record');
    assert.deepEqual(await confirmMissingCredential(missing, recorded.dependencies), { kind: 'recorded' });
    assert.deepEqual(recorded.events.map(({ event, action, code }) => [event, action, code]), [[KEY_MISSING_EVENT, 'would_demote', 'key_missing']]);
    assert.equal((await f.current()).lifecycle, 'ready', 'record mode changes nothing');

    const acted = missingKey(f, 'act');
    const outcome = await confirmMissingCredential(missing, acted.dependencies);
    assert.equal(outcome.kind, 'demoted');
    const demoted = await f.current();
    assert.equal(demoted.lifecycle, 'needs_attention');
    assert.equal(demoted.policy.kind === 'api' && demoted.policy.attention?.code, 'key_missing');
    assert.deepEqual((await f.schedule())?.connectionPauseAccountIds, [f.account.id]);
  } finally { f.close(); }

  const saved = await fixture();
  try {
    assert.deepEqual(await confirmMissingCredential(missing, missingKey(saved, 'act').dependencies), { kind: 'unconfirmed' },
      'a key saved since the turn read the slot');
    assert.equal((await saved.current()).lifecycle, 'ready');
  } finally { saved.close(); }

  const shaped = await fixture({ policy: 'mcp_bearer' });
  try {
    await tombstoneConnectionAccountSecret(shaped.account.secretRefId, undefined, shaped.settings, 'system');
    const account = await shaped.current();
    // Two keys to an MCP server: a shape this build doesn't send yet. Every API key shape is sendable (U6b-6).
    await shaped.config.putConnectionAccount({
      ...account,
      policy: { ...POLICIES.mcp_bearer, keySending: { kind: 'parts', parts: [{ label: 'Key', query: 'key' }, { label: 'Token', query: 'token' }] } },
    }, account.revision, 'system');
    assert.equal(sendsStaticKey((await shaped.current()).policy), false, 'a shape this build does not send');
    assert.deepEqual(await confirmMissingCredential(missing, missingKey(shaped, 'act').dependencies), { kind: 'ignored' });
    assert.equal((await shaped.current()).lifecycle, 'ready');
  } finally { shaped.close(); }
});
