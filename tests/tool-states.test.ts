import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ConnectionAccount, ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { toolStatesOf } from '../src/connections/tool-states.ts';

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
test('review mode, by preset or by URL alone, offers nothing through the plugin, and Meta withholds a granted tool its contract refuses', () => {
  for (const reviewed of [{ presetId: 'bugsnag' }, { url: 'https://mcp.facebook.com/ads' }]) {
    const states = toolStatesOf(account({ ...reviewed, discoveredTools: named('ads_get_ad_accounts', 'other'), allowedTools: [] }), bound)!;
    assert.deepEqual(states.offered, [], JSON.stringify(reviewed));
    assert.deepEqual(states.unavailable.map(({ reason }) => reason), ['admin_only', 'admin_only']);
  }
  const meta = toolStatesOf(account({
    url: 'https://mcp.facebook.com/ads', discoveredTools: named('ads_get_ad_accounts'), allowedTools: ['ads_get_ad_accounts'],
    toolsListed: { at: listedAt, total: 1 },
  }), bound)!;
  assert.deepEqual(meta.blocked, [{ name: 'ads_get_ad_accounts', reason: 'incompatible' }], 'no stored account limit: the runtime withholds it');
  assert.deepEqual(meta.callable, []);
});

test('an account that is not an MCP server has no tool states', () => {
  assert.equal(toolStatesOf({
    lifecycle: 'ready',
    policy: { kind: 'api', allowedHosts: ['api.example.com'], pathPrefixes: [], allowedMethods: ['GET'], headerName: 'Authorization', authMode: 'credential' },
  } as Pick<ConnectionAccount, 'lifecycle' | 'policy'>, bound), undefined);
});
