import assert from 'node:assert/strict';
import test from 'node:test';

import type { AuthPrincipal } from '../src/auth/types.ts';
import { resolveConnectionAccountSecret, saveConnectionAccountSecret } from '../src/config/connector-secrets.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import type { ConnectionAccountPolicy } from '../src/config/types.ts';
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
  }, 0);
  await saveConnectionAccountSecret(account.secretRefId, 'tickets-key-old', undefined, settings);
  const binding = await config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: account.id, providerId: 'tickets', allowedCapabilities: [], enabled: true,
  });
  for (const [scheduleId, required] of [['schedule_tickets', [account.id]], ['schedule_digest', []]] as const) {
    await config.putAgentScheduleReference({
      scheduleId, agentId: AGENT, workspaceId: WORKSPACE, channelId: 'C_HEALTH', destinationKind: 'channel',
      destinationBindingDigest: null, createdByMembershipId: CREATOR, runsAsMembershipId: CREATOR,
      authorityReceiptId: `authority_${scheduleId}`, requiredConnectionAccountIds: [...required], state: 'active',
    });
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
      assert.equal(await markConnectionAccountNeedsAttention(f.config, f.account), true);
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
    await markConnectionAccountNeedsAttention(f.config, f.account);
    const demoted = await f.current();
    await saveConnectionCredential({ config: f.config, settings: f.settings }, { account: demoted, binding: f.binding },
      'tickets-key-new', { surface: 'slack', retired: async () => false });
    assert.equal((await f.current()).lifecycle, 'ready');
    assert.equal(await resolveConnectionAccountSecret({ secretRefId: f.account.secretRefId }, undefined, f.settings), 'tickets-key-new');
    const schedule = await f.schedule();
    assert.equal(schedule?.state, 'active');
    assert.equal(schedule?.connectionPauseAccountIds, undefined);
  } finally { f.close(); }
});
