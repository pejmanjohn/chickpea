import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedToolsAfterMcpDiscovery, isMcpToolReviewRequired, toolsPastFirstListing } from '../src/config/mcp-access.ts';
import type { McpConnectionToolInfo } from '../src/config/types.ts';
const tool = (name: string, fingerprint = 'a'.repeat(64)): McpConnectionToolInfo => ({ name,
  inputSchema: { propertyNames: ['account_id'], accountFields: [{ name: 'account_id', type: 'string', required: true }], ambiguous: false, fingerprint },
});
test('review mode keeps empty access empty on initial discovery and reconnect', () => {
  for (const prior of [[], [tool('report')]]) {
    assert.deepEqual(allowedToolsAfterMcpDiscovery({ presetId: 'meta-ads', allowedTools: [], discoveredTools: prior }, [tool('report')]), []);
  }
  assert.equal(isMcpToolReviewRequired({ url: 'https://mcp.facebook.com/ads' }), true);
});
test('reviewed rediscovery narrows grants when tools disappear or schemas change', () => {
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ toolAccessMode: 'review', allowedTools: ['stable', 'changed', 'removed'],
    discoveredTools: [tool('stable'), tool('changed'), tool('removed')] }, [tool('stable'), tool('changed', 'b'.repeat(64)), tool('new')]), ['stable']);
});
test('legacy automatic presets retain first-discovery behavior', () => {
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: [], discoveredTools: [] }, [tool('report')]), ['report']);
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: [], discoveredTools: [tool('report')] }, [tool('report')]), []);
});

const listed = { at: 1_800_000_000_000, total: 2 };
const named = (...names: string[]): McpConnectionToolInfo[] => names.map((name) => ({ name }));

// Defect caught: a re-key or sign-in while the server briefly dropped a granted tool made the loss permanent.
test('outside review mode a listing of the server listed before never narrows the grant, and a later listing brings the tool back', () => {
  const v1 = named('drift_alpha', 'drift_beta');
  const v2 = named('drift_alpha', 'drift_delta');
  const granted = ['drift_alpha', 'drift_beta'];
  const afterV2 = allowedToolsAfterMcpDiscovery({ allowedTools: granted, discoveredTools: v1, toolsListed: listed }, v2);
  assert.deepEqual(afterV2, granted, 'v1 to v2 keeps the grant as it is, and adds nothing the server now offers');
  // A re-key is another listing writer on the same server: toolsListed stays, so the grant does too.
  const afterRekey = allowedToolsAfterMcpDiscovery({ allowedTools: afterV2, discoveredTools: v2, toolsListed: listed }, v2);
  assert.deepEqual(afterRekey, granted);
  const backToV1 = allowedToolsAfterMcpDiscovery({ allowedTools: afterRekey, discoveredTools: v2, toolsListed: listed }, v1);
  assert.deepEqual(backToV1, granted, 'drift_beta needs no consent step when the server lists it again');
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: granted, discoveredTools: v1, toolsListed: listed }, []), granted,
    'a listing with no tools keeps the grant too');
});

test('a new destination, or a row no listing recorded, keeps only the granted tools the server lists', () => {
  const v2 = named('drift_alpha', 'drift_delta');
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: ['drift_alpha', 'drift_beta'], discoveredTools: named('drift_alpha', 'drift_beta') }, v2),
    ['drift_alpha']);
});

// Defect caught: an empty catalog beside a non-empty grant granted every tool the next listing found.
test('an empty catalog grants every tool only while nothing is granted either', () => {
  const forty = named(...Array.from({ length: 40 }, (_, index) => `tool_${index}`));
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: ['tool_3'], discoveredTools: [] }, forty), ['tool_3']);
  assert.deepEqual(allowedToolsAfterMcpDiscovery({ allowedTools: ['tool_3'], discoveredTools: [], toolsListed: listed }, forty), ['tool_3']);
  assert.equal(allowedToolsAfterMcpDiscovery({ allowedTools: [], discoveredTools: [] }, forty).length, 40, 'first discovery');
});

test('review mode keeps its own rule with a listing recorded, by the predicate as well as the stored mode', () => {
  const prior = [tool('stable'), tool('removed')];
  for (const policy of [{ toolAccessMode: 'review' as const }, { url: 'https://bugsnag.mcp.smartbear.com/mcp' }]) {
    assert.deepEqual(allowedToolsAfterMcpDiscovery({ ...policy, allowedTools: ['stable', 'removed'], discoveredTools: prior, toolsListed: listed },
      [tool('stable')]), ['stable'], JSON.stringify(policy));
  }
});

// Defect caught (X8): a first key save dropped a granted tool past the 64 it read without naming it.
test('the tools a first listing with pages unread dropped are named; none for a listing read to its end, or in review mode', () => {
  const listed = (more: boolean) => ({ at: 1, total: 75, ...more ? { more: true as const } : {} });
  const after = { allowedTools: ['many_003'], discoveredTools: named('many_002', 'many_003') };
  assert.deepEqual(toolsPastFirstListing(['many_003', 'many_080', 'many_080'], { ...after, toolsListed: listed(true) }), ['many_080']);
  assert.deepEqual(toolsPastFirstListing(['many_003', 'many_080'], { ...after, toolsListed: listed(false) }), []);
  assert.deepEqual(toolsPastFirstListing(['many_003', 'many_080'], { ...after }), []);
  assert.deepEqual(toolsPastFirstListing(['many_003', 'many_080'], { ...after, toolsListed: listed(true), toolAccessMode: 'review' }), []);
  // Defect caught (X8 fix round 1 review): a tool the listing read and the person removed later was named as not reached.
  assert.deepEqual(toolsPastFirstListing(['many_002', 'many_003', 'many_080'], { ...after, toolsListed: listed(true) }), ['many_080']);
});
