import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedToolsAfterMcpDiscovery, isMcpToolReviewRequired } from '../src/config/mcp-access.ts';
import type { McpConnectionToolInfo } from '../src/config/types.ts';
const tool = (name: string, fingerprint = 'a'.repeat(64)): McpConnectionToolInfo => ({ name,
  inputSchema: { propertyNames: ['account_id'], accountFields: [{ name: 'account_id', type: 'string', required: true }], ambiguous: false, fingerprint },
});
test('review mode keeps empty access empty on initial discovery and reconnect', () => {
  for (const prior of [[], [tool('report')]]) {
    assert.deepEqual(allowedToolsAfterMcpDiscovery({ presetId: 'meta-ads', allowedTools: [], discoveredTools: prior }, { tools: [tool('report')] }), []);
  }
  assert.equal(isMcpToolReviewRequired({ url: 'https://mcp.facebook.com/ads' }), true);
});
test('reviewed rediscovery narrows grants when tools disappear or schemas change', () => {
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ toolAccessMode: 'review', allowedTools: ['stable', 'changed', 'removed'],
    discoveredTools: [tool('stable'), tool('changed'), tool('removed')] }, { tools: [tool('stable'), tool('changed', 'b'.repeat(64)), tool('new')] }), ['stable']);
});
test('legacy automatic presets retain first-discovery behavior', () => {
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: [], discoveredTools: [] }, { tools: [tool('report')] }), ['report']);
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: [], discoveredTools: [tool('report')] }, { tools: [tool('report')] }), []);
});

const listed = { at: 1_800_000_000_000, total: 2 };
const named = (...names: string[]): McpConnectionToolInfo[] => names.map((name) => ({ name }));

// Defect caught: a re-key or sign-in while the server briefly dropped a granted tool made the loss permanent.
test('outside review mode a listing of the server listed before never narrows the grant, and a later listing brings the tool back', () => {
  const v1 = named('drift_alpha', 'drift_beta');
  const v2 = named('drift_alpha', 'drift_delta');
  const granted = ['drift_alpha', 'drift_beta'];
  const afterV2 = allowedToolsAfterMcpDiscovery({ allowedTools: granted, discoveredTools: v1, toolsListed: listed }, { tools: v2 });
  assert.deepEqual(afterV2, granted, 'v1 to v2 keeps the grant as it is, and adds nothing the server now offers');
  // A re-key is another listing writer on the same server: toolsListed stays, so the grant does too.
  const afterRekey = allowedToolsAfterMcpDiscovery({ allowedTools: afterV2, discoveredTools: v2, toolsListed: listed }, { tools: v2 });
  assert.deepEqual(afterRekey, granted);
  const backToV1 = allowedToolsAfterMcpDiscovery({ allowedTools: afterRekey, discoveredTools: v2, toolsListed: listed }, { tools: v1 });
  assert.deepEqual(backToV1, granted, 'drift_beta needs no consent step when the server lists it again');
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: granted, discoveredTools: v1, toolsListed: listed }, { tools: [] }), granted,
    'a listing with no tools keeps the grant too');
});

test('a new destination, or a row no listing recorded, keeps only the granted tools the server lists', () => {
  const v2 = named('drift_alpha', 'drift_delta');
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: ['drift_alpha', 'drift_beta'], discoveredTools: named('drift_alpha', 'drift_beta') }, { tools: v2 }),
    ['drift_alpha']);
});

// Defect caught (X8): a first key save on a server with more than 64 tools dropped a granted tool on a page it never read.
test('a listing that stopped with pages unread keeps the grant on a row no listing recorded; one read to its end narrows it', () => {
  const first64 = named(...Array.from({ length: 64 }, (_, index) => `many_${String(index + 1).padStart(3, '0')}`));
  const granted = ['many_003', 'many_080'];
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: granted, discoveredTools: [] }, { tools: first64, more: true }), granted,
    'many_080 may be on a page the listing never read, so it stays chosen');
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: granted, discoveredTools: [] }, { tools: first64 }), ['many_003'],
    'a listing read to its end that lacks it says the server has no such tool');
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ toolAccessMode: 'review', allowedTools: granted, discoveredTools: first64 },
    { tools: first64, more: true }), [], 'review mode keeps its own rule');
});

// Defect caught: an empty catalog beside a non-empty grant granted every tool the next listing found.
test('an empty catalog grants every tool only while nothing is granted either', () => {
  const forty = named(...Array.from({ length: 40 }, (_, index) => `tool_${index}`));
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: ['tool_3'], discoveredTools: [] }, { tools: forty }), ['tool_3']);
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: ['tool_3'], discoveredTools: [], toolsListed: listed }, { tools: forty }), ['tool_3']);
  assert.equal(allowedToolsAfterMcpDiscovery({ allowedTools: [], discoveredTools: [] }, { tools: forty }).length, 40, 'first discovery');
});

test('review mode keeps its own rule with a listing recorded, by the predicate as well as the stored mode', () => {
  const prior = [tool('stable'), tool('removed')];
  for (const policy of [{ toolAccessMode: 'review' as const }, { url: 'https://bugsnag.mcp.smartbear.com/mcp' }]) {
    assert.deepEqual(allowedToolsAfterMcpDiscovery({ ...policy, allowedTools: ['stable', 'removed'], discoveredTools: prior, toolsListed: listed },
      { tools: [tool('stable')] }), ['stable'], JSON.stringify(policy));
  }
});
