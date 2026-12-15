/**
 * get_setup_status's chosen, from a done link and its connection as they are
 * now (mcp-v5/setup-choices.ts). setup-status-choices.test.ts drives a custom
 * MCP server's tools through the setup page and Admin, and
 * mcp-connector-setup-link.test.ts a managed sign-in's account and access;
 * this covers what those can't reach in process: a reviewed service's
 * approved ad accounts, and the links whose page chooses no access.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { doneSetupChoices, type DoneSetupConnection } from '../src/management/mcp-v5/setup-choices.ts';
import type { ManagementSetupPublicStatus } from '../src/management/types.ts';

function link(
  action: ManagementSetupPublicStatus['action'],
  target: Partial<ManagementSetupPublicStatus['target']>,
  accessLane?: 'read' | 'write',
): ManagementSetupPublicStatus {
  return {
    setupOperationId: 'setup_1',
    action,
    target: {
      kind: action === 'catalog_connection' ? 'catalog_connection' : 'mcp_connection',
      provider: 'acme',
      targetId: 'agent:agent_1:acme',
      targetLabel: 'Acme',
      expectedRevision: 1,
      agentId: 'agent_1',
      replacement: false,
      ...target,
    },
    scopes: [],
    status: 'completed',
    expiresAt: 0,
    ...(accessLane
      ? {
          receipt: {
            kind: 'connector_connected', setupOperationId: 'setup_1', connector: 'Acme', toolkit: 'acme',
            agentId: 'agent_1', agentName: 'Research', ownerKind: 'team', accessLane, completedAt: 0,
          },
        }
      : {}),
  };
}

function done(name: string, kind: DoneSetupConnection['connection']['kind'], more: Partial<DoneSetupConnection> = {}): DoneSetupConnection {
  return { connection: { connectionId: 'acme', name, kind, status: 'ready' }, notFound: [], ...more };
}

test('a Meta Ads sign-in reports the person\'s account, the ad accounts they approved for its tools, and what the sign-in lets the Agent do', () => {
  const chosen = doneSetupChoices(link('catalog_connection', { presetId: 'meta-ads' }, 'write'), done('Meta Ads', 'service', {
    owner: 'team',
    server: {
      url: 'https://mcp.facebook.com/ads',
      presetId: 'meta-ads',
      allowedTools: ['get_campaigns', 'get_insights'],
      toolPolicies: {
        get_campaigns: { effect: 'read', argumentConstraints: { account_id: ['act_101', 'act_202'] } },
        get_insights: { effect: 'read', argumentConstraints: { account_id: ['act_101', 'act_202'] } },
      },
      listed: ['get_campaigns', 'get_insights'],
    },
  }));
  assert.deepEqual(chosen, {
    owner: 'team',
    access: 'write',
    accounts: ['act_101', 'act_202'],
    nextStep: 'On Chickpea\'s setup page, the person chose a team account and 2 ad accounts for its tools. Its sign-in lets this Agent read and write. Keep what they chose, and ask them before you change it.',
  });
});

test('a catalog key reports the account the person picked and no access, since no sign-in chose one', () => {
  assert.deepEqual(doneSetupChoices(link('catalog_connection', { presetId: 'stripe' }, 'write'), done('Stripe', 'service', { owner: 'member' })), {
    owner: 'member',
    nextStep: 'On Chickpea\'s setup page, the person chose their own account. Keep what they chose, and ask them before you change it.',
  });
});

test('a custom API key\'s page chooses nothing, so there is nothing to report', () => {
  assert.equal(doneSetupChoices(link('api_credential', { kind: 'api_connection' }), done('Acme API', 'custom_api', { owner: 'team' })), undefined);
});

test('a link made before it recorded its tools compares none', () => {
  const server = { url: 'https://mcp.acme.example/mcp', allowedTools: ['read_notes', 'write_notes'], listed: ['read_notes', 'write_notes'] };
  assert.equal(doneSetupChoices(link('mcp_oauth', {}), done('Notes', 'custom_mcp', { server })), undefined);
  assert.deepEqual(doneSetupChoices(link('mcp_oauth', { requestedTools: ['read_notes'] }), done('Notes', 'custom_mcp', { server }))?.tools,
    { asked: 1, allowed: 2, added: ['write_notes'] });
});

test('a tool the first listing didn\'t reach is left to toolsNotFound, which says to add it again', () => {
  const server = { url: 'https://mcp.acme.example/mcp', allowedTools: ['read_notes'], listed: ['read_notes'] };
  const asked = link('mcp_credentials', { requestedTools: ['read_notes', 'tool_80'] });
  assert.equal(doneSetupChoices(asked, done('Notes', 'custom_mcp', { server, notFound: ['tool_80'] })), undefined);
});
