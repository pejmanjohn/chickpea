import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import type { AuthPrincipal } from '../src/auth/types.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import {
  adminAgentReturnPath,
  renderManagedConnectionSuccessPage,
} from '../src/management/connector-landing-page.ts';
import { createManagementSetupRoutes } from '../src/management/setup-routes.ts';
import { SqliteManagementStore } from '../src/management/store.ts';
import type { ManagementSetupRecord, StoredManagementOrigin } from '../src/management/types.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

/**
 * A connection's success page links back to the Agent when the setup began in
 * Admin (docs/design/agent-recipes.md, "Coming back from a connection"). The
 * address comes from the setup record's own Agent and nothing else.
 */

const NOW = 1_800_300_000_000;
const ADMIN: StoredManagementOrigin = { kind: 'admin', sessionId: 'session_admin_return' };
const SLACK: StoredManagementOrigin = { kind: 'slack', workspaceId: 'T_RETURN', channelId: 'D_RETURN', threadTs: '1800300000.000100' };
const MCP: StoredManagementOrigin = { kind: 'mcp', clientId: 'client_return' };

const agent = { id: 'agent_scout', name: 'Scout' } as CustomAgentConfig;

function completedSetup(origin: StoredManagementOrigin, agentId = agent.id): ManagementSetupRecord {
  return {
    setupOperationId: 'setup_return_link',
    organizationId: 'org_return',
    actorUserId: 'user_return',
    actorMembershipId: 'membership_return',
    origin,
    action: 'catalog_connection',
    target: {
      kind: 'catalog_connection',
      provider: 'linear',
      targetId: `agent:${agentId}:catalog:linear`,
      targetLabel: 'Linear',
      expectedRevision: 1,
      agentId,
      agentName: 'Scout',
      replacement: false,
      ownerKind: 'member',
      presetId: 'linear',
    },
    scopes: [],
    status: 'completed',
    expiresAt: NOW + 60_000,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const backLinks = (html: string) => [...html.matchAll(/<a class="primary-button" href="([^"]*)">Back to ([^<]*)<\/a>/g)]
  .map(([, href, name]) => ({ href, name }));

test('a setup that began in Admin ends with one link back to its Agent', () => {
  const html = renderManagedConnectionSuccessPage({ setup: completedSetup(ADMIN), agent });
  assert.deepEqual(backLinks(html), [{ href: '/admin/agents/agent_scout', name: 'Scout' }]);
  assert.match(html, /Linear is now connected to Scout/);
  assert.match(html, /You can close this tab now\./);
});

test('a setup that began in Slack or in an AI client keeps the page it has today', () => {
  for (const origin of [SLACK, MCP]) {
    const html = renderManagedConnectionSuccessPage({ setup: completedSetup(origin), agent, ...(origin.kind === 'mcp' ? { returnTo: {} } : {}) });
    assert.deepEqual(backLinks(html), [], origin.kind);
    assert.doesNotMatch(html, /\/admin\/agents\//, origin.kind);
  }
});

test('the Agent name is shown as text and never as markup', () => {
  const html = renderManagedConnectionSuccessPage({
    setup: completedSetup(ADMIN),
    agent: { ...agent, name: 'Scout <img src=x onerror=alert(1)>' },
  });
  assert.deepEqual(backLinks(html), [{ href: '/admin/agents/agent_scout', name: 'Scout &lt;img src=x onerror=alert(1)&gt;' }]);
});

test('an Agent ID the pattern refuses, or one that is not the page\'s Agent, gets no link', () => {
  const rejected = [
    '../api/agents',
    'agent_scout/../../api/agents',
    'Agent_Scout',
    'agent scout',
    'agent_scout?next=https://evil.example',
    'agent_scout#fragment',
    '%2e%2e',
    '',
  ];
  for (const agentId of rejected) {
    const setup = completedSetup(ADMIN, agentId);
    assert.equal(adminAgentReturnPath(setup, { id: agentId }), undefined, agentId);
    assert.deepEqual(backLinks(renderManagedConnectionSuccessPage({ setup, agent: { ...agent, id: agentId } })), [], agentId);
  }
  // The record names one Agent and the page was given another: the record's own Agent is the only source, so no link.
  assert.equal(adminAgentReturnPath(completedSetup(ADMIN, 'agent_other'), agent), undefined);
  const { agentId: _omitted, ...target } = completedSetup(ADMIN).target;
  assert.equal(adminAgentReturnPath({ origin: ADMIN, target }, agent), undefined);
});

test('the link is the setup sanitizer\'s own answer for the Agent address', () => {
  for (const agentId of ['agent_scout', 'a', 'agent-1_b', 'x'.repeat(128)]) {
    assert.equal(adminAgentReturnPath(completedSetup(ADMIN, agentId), { id: agentId }), `/admin/agents/${agentId}`);
  }
  assert.equal(adminAgentReturnPath(completedSetup(ADMIN, 'x'.repeat(129)), { id: 'x'.repeat(129) }), undefined);
});

test('the success route reads the link from the stored record, whatever the request carries', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const owner = await createSlackOwner(identity, { now: NOW, suffix: 'admin-return-link' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  try {
    const stored = await config.createAgent({
      id: 'agent_return_guide',
      name: 'Return Guide',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      lifecycle: 'active',
      instructions: 'Help the team.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const principal: AuthPrincipal = {
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      role: owner.membership.role,
      authenticatorKind: 'better_auth',
      credentialId: 'session_return',
      correlationId: 'return_owner',
      machine: false,
    };
    const put = (setupOperationId: string, origin: StoredManagementOrigin) => management.putSetup({
      record: {
        ...completedSetup(origin, stored.id),
        setupOperationId,
        organizationId: owner.membership.organizationId,
        actorUserId: owner.user.id,
        actorMembershipId: owner.membership.id,
        tokenDigest: createHash('sha256').update(setupOperationId).digest('base64url'),
      },
    });
    await put('setup_return_admin', ADMIN);
    await put('setup_return_slack', { ...SLACK, workspaceId: owner.user.slackTeamId });
    const app = createManagementSetupRoutes({
      identity,
      config,
      management,
      now: () => NOW,
      authenticatePrincipal: async () => principal,
    });

    // No parameter can choose or change where the link goes.
    const fromAdmin = await app.request('http://localhost/setup/setup_return_admin?return=https://evil.example&next=/admin/settings');
    assert.equal(fromAdmin.status, 200);
    const adminHtml = await fromAdmin.text();
    assert.match(adminHtml, /Linear is now connected to Return Guide/);
    assert.deepEqual(backLinks(adminHtml), [{ href: '/admin/agents/agent_return_guide', name: 'Return Guide' }]);
    assert.doesNotMatch(adminHtml, /evil\.example|\/admin\/settings/);

    const fromSlack = await app.request('http://localhost/setup/setup_return_slack');
    assert.equal(fromSlack.status, 200);
    const slackHtml = await fromSlack.text();
    assert.match(slackHtml, /Linear is now connected to Return Guide/);
    assert.deepEqual(backLinks(slackHtml), []);
  } finally {
    identity.close();
    config.close();
    management.close();
  }
});
