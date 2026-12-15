import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ConnectionAccount, ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { META_ADS_OAUTH_MANAGEMENT_SCOPE } from '../src/config/mcp-oauth-clients.ts';
import { compileMetaAdsToolAccess } from '../src/config/meta-ads-policy.ts';
import { toolStatesOf } from '../src/connections/tool-states.ts';
import { metaDiscoveredTool } from './helpers/meta-ads-live-tools.ts';

const named = (...names: string[]) => names.map((name) => ({ name }));
const listedAt = 1_800_000_000_000;

function account(
  policy: Partial<ConnectionAccountMcpPolicy>,
  lifecycle: ConnectionAccount['lifecycle'] = 'ready',
): Pick<ConnectionAccount, 'lifecycle' | 'policy'> {
  return {
    lifecycle,
    policy: {
      kind: 'mcp', url: 'https://mcp.example.com/mcp', transport: 'streamable-http', authMode: 'none', headerNames: [],
      discoveredTools: [], allowedTools: [], ...policy,
    },
  };
}
const bound = { allowedCapabilities: [] as string[], enabled: true };

// Defect caught: a granted tool the server stopped listing read as callable, or was offered again as new.
test('a custom server\'s v2 listing: the added tool is offered, the dropped granted one blocked as not_listed, the rest callable', () => {
  const states = toolStatesOf(account({
    discoveredTools: named('drift_alpha', 'drift_gamma', 'drift_delta'),
    allowedTools: ['drift_alpha', 'drift_beta', 'drift_gamma'],
    toolsListed: { at: listedAt, total: 3 },
  }), bound);
  assert.deepEqual(states, {
    ready: true,
    callable: ['drift_alpha', 'drift_gamma'],
    blocked: [{ name: 'drift_beta', reason: 'not_listed' }],
    offered: ['drift_delta'],
    unavailable: [],
  });
});

// Defect caught (D2 B5): a working granted tool past the 64 Chickpea keeps read as not listed.
test('a granted tool missing from an incomplete listing is never not_listed', () => {
  const policy = { discoveredTools: named('a', 'b'), allowedTools: ['a', 'far'] };
  for (const [why, toolsListed] of [
    ['the server listed more than Chickpea read', { at: listedAt, total: 2, more: true as const }],
    ['Chickpea kept fewer tools than it counted', { at: listedAt, total: 70 }],
    ['no listing was recorded', undefined],
  ] as const) {
    const states = toolStatesOf(account({ ...policy, ...(toolsListed ? { toolsListed } : {}) }), bound)!;
    assert.deepEqual(states.blocked, [], why);
    assert.deepEqual(states.callable, ['a', 'far'], why);
  }
});

test('nothing is callable while the connection is not ready or is off for the Agent, and blocked tools still say why', () => {
  const policy = { discoveredTools: named('a'), allowedTools: ['a', 'gone'], toolsListed: { at: listedAt, total: 1 } };
  for (const [lifecycle, enabled] of [['needs_attention', true], ['pending', true], ['ready', false]] as const) {
    const states = toolStatesOf(account(policy, lifecycle), { allowedCapabilities: [], enabled })!;
    assert.equal(states.ready, false);
    assert.deepEqual(states.callable, []);
    assert.deepEqual(states.blocked, [{ name: 'gone', reason: 'not_listed' }]);
  }
});

// Defect caught (D2 R2): a catalog service's tool listed after connect read as offered, though no door grants it and
// the runtime drops it outside the binding's ceiling.
test('a catalog service outside review mode offers nothing: a tool listed after connect is outside_ceiling', () => {
  const states = toolStatesOf(account({
    presetId: 'linear', discoveredTools: named('list_issues', 'create_issue', 'new_tool'),
    allowedTools: ['list_issues', 'create_issue'], toolsListed: { at: listedAt, total: 3 },
  }), { allowedCapabilities: ['list_issues', 'create_issue'], enabled: true })!;
  assert.deepEqual(states.callable, ['list_issues', 'create_issue']);
  assert.deepEqual(states.offered, []);
  assert.deepEqual(states.unavailable, [{ name: 'new_tool', reason: 'outside_ceiling' }]);
});

test('a granted tool the binding\'s ceiling leaves out is not callable', () => {
  const states = toolStatesOf(account({
    discoveredTools: named('a', 'b'), allowedTools: ['a', 'b'], toolsListed: { at: listedAt, total: 2 },
  }), { allowedCapabilities: ['a'], enabled: true })!;
  assert.deepEqual(states.callable, ['a']);
  assert.deepEqual(states.unavailable, [{ name: 'b', reason: 'outside_ceiling' }]);
});

// Defect caught (D2 N7 build note): review mode read from the stored field missed a custom row at a reviewed URL.
// The maintainer's 2026-12-15 ruling: the plugin grants what Admin may, writes included; Slack still grants no reviewed tool.
test('review mode, by preset or by URL alone: the plugin offers each tool Admin may grant, Slack offers none', () => {
  const bugsnag = account({ presetId: 'bugsnag', discoveredTools: named('search_errors', 'bugsnag_update_error'), allowedTools: [] });
  assert.deepEqual(toolStatesOf(bugsnag, bound)!.offered, ['search_errors', 'bugsnag_update_error']);
  assert.deepEqual(toolStatesOf(bugsnag, bound)!.unavailable, []);
  assert.deepEqual(toolStatesOf(bugsnag, bound, 'slack')!.unavailable,
    [{ name: 'search_errors', reason: 'admin_only' }, { name: 'bugsnag_update_error', reason: 'admin_only' }]);
  const writes = ['ads_update_entity', 'ads_create_campaign'].map((name) => metaDiscoveredTool(name));
  const listed = {
    url: 'https://mcp.facebook.com/ads', discoveredTools: [metaDiscoveredTool('ads_get_ad_entities'), ...writes, ...named('ads_get_ad_accounts', 'other')],
    allowedTools: [],
  };
  const reporting = toolStatesOf(account(listed), bound)!;
  assert.deepEqual(reporting.offered, ['ads_get_ad_entities']);
  assert.deepEqual(reporting.unavailable, [
    { name: 'ads_update_entity', reason: 'needs_editing_access' },
    { name: 'ads_create_campaign', reason: 'needs_editing_access' },
    { name: 'ads_get_ad_accounts', reason: 'incompatible' },
    { name: 'other', reason: 'not_reviewed' },
  ], 'a write on a Reporting sign-in, a reviewed name with no schema the contract admits, and a name outside it');
  const editing = toolStatesOf(account({ ...listed, authMode: 'oauth', oauthScope: META_ADS_OAUTH_MANAGEMENT_SCOPE }), bound)!;
  assert.deepEqual(editing.offered, ['ads_get_ad_entities', 'ads_update_entity', 'ads_create_campaign']);
  const slack = toolStatesOf(account({ ...listed, authMode: 'oauth', oauthScope: META_ADS_OAUTH_MANAGEMENT_SCOPE }), bound, 'slack')!;
  assert.deepEqual(slack.offered, []);
  assert.deepEqual(slack.unavailable.slice(0, 3).map(({ reason }) => reason), ['admin_only', 'admin_only', 'admin_only']);
  const meta = toolStatesOf(account({
    url: 'https://mcp.facebook.com/ads', discoveredTools: named('ads_get_ad_accounts'), allowedTools: ['ads_get_ad_accounts'],
    toolsListed: { at: listedAt, total: 1 },
  }), bound)!;
  assert.deepEqual(meta.blocked, [{ name: 'ads_get_ad_accounts', reason: 'incompatible' }], 'no stored account limit: the runtime withholds it');
  assert.deepEqual(meta.callable, []);
});

// Defect caught: Meta never lists a view, so a granted Budget history read as not listed, though the Agent calls it.
test('a Meta view is listed wherever Meta lists its source: granted it is callable, ungranted the plugin may add it', () => {
  const view = 'chickpea_ads_budget_history';
  const discoveredTools = [metaDiscoveredTool('ads_account_get_activity_logs')];
  const meta = { url: 'https://mcp.facebook.com/ads', discoveredTools, toolsListed: { at: listedAt, total: 1 } };
  const { toolPolicies } = compileMetaAdsToolAccess({ discoveredTools, requestedTools: [view], approvedAccountIds: ['1234567890'] });
  const granted = toolStatesOf(account({ ...meta, allowedTools: [view], toolPolicies }), bound)!;
  assert.deepEqual(granted.callable, [view]);
  assert.deepEqual(granted.blocked, []);
  assert.deepEqual(granted.offered, ['ads_account_get_activity_logs']);
  const ungranted = toolStatesOf(account({ ...meta, allowedTools: [] }), bound)!;
  assert.deepEqual(ungranted.offered, ['ads_account_get_activity_logs', view]);
  assert.deepEqual(toolStatesOf(account({ ...meta, allowedTools: [] }), bound, 'slack')!.unavailable.map(({ reason }) => reason),
    ['admin_only', 'admin_only'], 'Slack chooses no reviewed tool');
  // Without its source, the view is not listed.
  const sourceGone = toolStatesOf(account({ ...meta, discoveredTools: [], toolsListed: { at: listedAt, total: 0 }, allowedTools: [view], toolPolicies }), bound)!;
  assert.deepEqual(sourceGone.blocked, [{ name: view, reason: 'not_listed' }]);
});

test('an account that is not an MCP server has no tool states', () => {
  assert.equal(toolStatesOf({
    lifecycle: 'ready',
    policy: { kind: 'api', allowedHosts: ['api.example.com'], pathPrefixes: [], allowedMethods: ['GET'], headerName: 'Authorization', authMode: 'credential' },
  } as Pick<ConnectionAccount, 'lifecycle' | 'policy'>, bound), undefined);
});
