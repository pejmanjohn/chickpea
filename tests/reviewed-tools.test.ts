import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BUGSNAG_ERROR_OPERATIONS } from '../src/config/bugsnag-policy.ts';
import { compileMetaAdsToolAccess } from '../src/config/meta-ads-policy.ts';
import type { ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import type { AgentConnectionEntry } from '../src/management/agent-connections.ts';
import type { ManagedMcpListing } from '../src/management/discovery.ts';
import { reviewedToolsPolicy } from '../src/management/reviewed-tools.ts';
import { AgentWriteRuleError } from '../src/management/types.ts';
import { metaDiscoveredTool } from './helpers/meta-ads-live-tools.ts';

const NOW = 1_800_000_000_000;
const ACCOUNTS = ['act_1111111111', '2222222222'];
const READS = ['ads_get_ad_accounts', 'ads_get_ad_entities', 'ads_get_opportunity_score'];
const ACTIVITY = 'ads_account_get_activity_logs';

function entry(policy: Partial<ConnectionAccountMcpPolicy> = {}, lifecycle: 'ready' | 'needs_attention' = 'ready'): AgentConnectionEntry {
  const discoveredTools = [...READS, ACTIVITY].map((name) => metaDiscoveredTool(name));
  const granted = compileMetaAdsToolAccess({ discoveredTools, requestedTools: READS, approvedAccountIds: ACCOUNTS });
  return {
    account: {
      id: 'connection_meta', workspaceId: 'T_META', ownerKind: 'team', providerId: 'meta-ads', label: 'Meta Ads', lifecycle, createdByMembershipId: 'membership_owner',
      secretRefId: 'secret_meta', revision: 3, createdAt: 1, updatedAt: 1,
      policy: {
        kind: 'mcp', url: 'https://mcp.facebook.com/ads', transport: 'streamable-http', authMode: 'oauth', headerNames: [],
        presetId: 'meta-ads', toolAccessMode: 'review', discoveredTools, toolsListed: { at: NOW - 60_000, total: 4 },
        ...granted, ...policy,
      },
    },
    binding: { agentId: 'agent_meta', connectionAccountId: 'connection_meta', providerId: 'meta-ads', allowedCapabilities: [], enabled: true, createdAt: 1, updatedAt: 1 },
  } as AgentConnectionEntry;
}

const never = async (): Promise<ManagedMcpListing> => assert.fail('a fresh listing that holds the tool lists nothing');

async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof AgentWriteRuleError, String(error));
    return error.message;
  }
  return assert.fail('expected a refusal');
}

// Defect caught (kept limits byte for byte): a recompile quietly rewrote a granted tool's stored limit.
test('addTools refuses, as a backstop, a grant whose compile would change a granted tool\'s stored limit', async () => {
  const stored = entry();
  const policy = stored.account.policy as ConnectionAccountMcpPolicy;
  // ads_get_ad_accounts' limit stored on the provider's field, not Chickpea's helper scope.
  const odd = entry({ toolPolicies: { ...policy.toolPolicies, ads_get_ad_accounts: { effect: 'read', argumentConstraints: { ad_account_id: ACCOUNTS } } } });
  assert.equal(await refusal(reviewedToolsPolicy({ entry: odd, change: { addTools: [ACTIVITY] }, now: NOW, list: never })),
    'Nothing changed: Meta Ads\' limits on ads_get_ad_accounts were saved in a form a new grant can\'t keep as they are. Choose the tool on the Agent\'s page in Admin.');

  const { policy: added } = await reviewedToolsPolicy({ entry: stored, change: { addTools: [ACTIVITY] }, now: NOW, list: never });
  assert.deepEqual(added.allowedTools, [...READS, ACTIVITY]);
  for (const name of READS) assert.deepEqual(added.toolPolicies![name], policy.toolPolicies![name]);
  assert.equal(added.toolsListed, policy.toolsListed, 'nothing was listed, so the stored listing stays');
});

test('addTools refuses a connection with no granted tool to take accounts from, and one that isn\'t ready', async () => {
  assert.match(await refusal(reviewedToolsPolicy({
    entry: entry({ allowedTools: [], toolPolicies: {} }), change: { addTools: [ACTIVITY] }, now: NOW, list: never,
  })), /^Meta Ads has no ad accounts approved for this Agent yet/);
  assert.match(await refusal(reviewedToolsPolicy({
    entry: entry({}, 'needs_attention'), change: { addTools: [ACTIVITY] }, now: NOW, list: never,
  })), /^Meta Ads isn't ready/);
});

test('a listing that fails changes nothing and says why; a stale listing is read again before a grant', async () => {
  const failing = async (): Promise<ManagedMcpListing> => ({ ok: false, message: 'Meta asked for a new sign-in.' });
  assert.equal(await refusal(reviewedToolsPolicy({ entry: entry(), change: { refresh: true }, now: NOW, list: failing })),
    'Nothing changed: Chickpea couldn\'t list Meta Ads\' tools. Meta asked for a new sign-in.');
  let listed = 0;
  const fresh = async (granted: readonly string[]): Promise<ManagedMcpListing> => {
    listed += 1;
    assert.deepEqual(granted, READS, 'the listing keeps every granted tool wherever it appears');
    return { ok: true, listing: { tools: [...READS, ACTIVITY].map((name) => metaDiscoveredTool(name)), total: 4 } };
  };
  const stale = entry({ toolsListed: { at: NOW - 25 * 60 * 60_000, total: 4 } });
  const { policy } = await reviewedToolsPolicy({ entry: stale, change: { addTools: [ACTIVITY] }, now: NOW, list: fresh });
  assert.equal(listed, 1);
  assert.equal(policy.toolsListed?.at, NOW);
});

// The maintainer's 2026-12-15 ruling: the plugin grants BugSnag's tools as Admin compiles them, never on the server's hint alone.
test('a BugSnag tool is added as Admin\'s compile grants it, and one without a recorded schema is refused', async () => {
  const schema = { propertyNames: ['projectId', 'errorId', 'operation'], accountFields: [], ambiguous: false, fingerprint: 'a'.repeat(64) };
  const discoveredTools = [
    { name: 'bugsnag_list_errors', readOnlyHint: true, inputSchema: schema },
    // Its server says it only reads; Chickpea's review marks it a write all the same.
    { name: 'bugsnag_update_error', readOnlyHint: true, inputSchema: schema },
    { name: 'bugsnag_unlisted_schema' },
  ];
  const bugsnag = entry({
    presetId: 'bugsnag', url: 'https://bugsnag.mcp.smartbear.com/mcp', discoveredTools,
    allowedTools: ['bugsnag_list_errors'], toolPolicies: { bugsnag_list_errors: { effect: 'read' } },
  });
  bugsnag.account.label = 'BugSnag';
  const { policy } = await reviewedToolsPolicy({ entry: bugsnag, change: { addTools: ['bugsnag_update_error'] }, now: NOW, list: never });
  assert.deepEqual(policy.allowedTools, ['bugsnag_list_errors', 'bugsnag_update_error']);
  assert.deepEqual(policy.toolPolicies, {
    bugsnag_list_errors: { effect: 'read' },
    bugsnag_update_error: { effect: 'write', argumentConstraints: { operation: [...BUGSNAG_ERROR_OPERATIONS] } },
  });
  assert.equal(await refusal(reviewedToolsPolicy({ entry: bugsnag, change: { addTools: ['bugsnag_unlisted_schema'] }, now: NOW, list: never })),
    'Nothing changed: Reconnect BugSnag to refresh its tools before choosing access.');

  // A refresh lists BugSnag again and drops a granted tool whose inputs changed, naming it; the rest keep their grant.
  const granted = entry({
    presetId: 'bugsnag', url: 'https://bugsnag.mcp.smartbear.com/mcp', discoveredTools,
    allowedTools: ['bugsnag_list_errors', 'bugsnag_update_error'],
    toolPolicies: {
      bugsnag_list_errors: { effect: 'read' },
      bugsnag_update_error: { effect: 'write', argumentConstraints: { operation: [...BUGSNAG_ERROR_OPERATIONS] } },
    },
  });
  granted.account.label = 'BugSnag';
  const changed = async (): Promise<ManagedMcpListing> => ({ ok: true, listing: { total: 2, tools: [
    { name: 'bugsnag_list_errors', readOnlyHint: true, inputSchema: schema },
    { name: 'bugsnag_update_error', inputSchema: { ...schema, fingerprint: 'c'.repeat(64) } },
  ] } });
  const { policy: refreshed, note } = await reviewedToolsPolicy({ entry: granted, change: { refresh: true }, now: NOW, list: changed });
  assert.deepEqual(refreshed.allowedTools, ['bugsnag_list_errors']);
  assert.deepEqual(refreshed.toolPolicies, { bugsnag_list_errors: { effect: 'read' } });
  assert.equal(note, 'Refreshing BugSnag removed bugsnag_update_error from the tools the Agent may use: ' +
    'Chickpea\'s review doesn\'t accept bugsnag_update_error\'s inputs now.');
});

// Each check Meta's grant had now guards BugSnag's too: the binding's ceiling, a grant a refresh would drop, and stored limits.
test('a BugSnag add refuses a tool outside the binding\'s ceiling, one a refresh would drop, and a stored limit the compile would change', async () => {
  const schema = { propertyNames: ['projectId', 'errorId', 'operation'], accountFields: [], ambiguous: false, fingerprint: 'd'.repeat(64) };
  const tools = ['bugsnag_list_errors', 'bugsnag_get_error', 'bugsnag_update_error'].map((name) => ({ name, inputSchema: schema }));
  const bugsnag = (policy: Partial<ConnectionAccountMcpPolicy>, ceiling: string[] = []) => {
    const built = entry({
      presetId: 'bugsnag', url: 'https://bugsnag.mcp.smartbear.com/mcp', discoveredTools: tools,
      allowedTools: ['bugsnag_list_errors'], toolPolicies: { bugsnag_list_errors: { effect: 'write' } }, ...policy,
    });
    built.account.label = 'BugSnag';
    built.binding.allowedCapabilities = ceiling;
    return built;
  };
  const add = (built: AgentConnectionEntry) => refusal(reviewedToolsPolicy({ entry: built, change: { addTools: ['bugsnag_update_error'] }, now: NOW, list: never }));

  assert.match(await add(bugsnag({}, ['bugsnag_list_errors', 'bugsnag_get_error'])),
    /^bugsnag_update_error is outside the tools BugSnag was connected with\./);
  // Granted but missing from the stored listing: a refresh would drop it, so adding refuses rather than keep it quietly.
  assert.equal(await add(bugsnag({ allowedTools: ['bugsnag_list_errors', 'bugsnag_retired'], toolPolicies: {
    bugsnag_list_errors: { effect: 'write' }, bugsnag_retired: { effect: 'read' },
  } })), 'bugsnag_retired would be removed by refreshing BugSnag, so nothing was changed: BugSnag doesn\'t list bugsnag_retired now.');
  // bugsnag_list_errors has no readOnlyHint here, so BugSnag's compile marks it a write; a stored read mark would change.
  assert.equal(await add(bugsnag({ toolPolicies: { bugsnag_list_errors: { effect: 'read' } } })),
    'Nothing changed: BugSnag\'s limits on bugsnag_list_errors were saved in a form a new grant can\'t keep as they are. Choose the tool on the Agent\'s page in Admin.');
});

// Defect caught: a tool Meta listed twice was granted twice, and the runtime then withheld it with nothing said.
test('a refresh drops a granted tool Meta lists twice and names it; a removed view names the tool it reads', async () => {
  const stored = entry();
  const twice = async (): Promise<ManagedMcpListing> => ({ ok: true, listing: {
    tools: [...READS, 'ads_get_ad_entities', ACTIVITY].map((name) => metaDiscoveredTool(name)), total: 5,
  } });
  const { policy, note } = await reviewedToolsPolicy({ entry: stored, change: { refresh: true }, now: NOW, list: twice });
  assert.deepEqual(policy.allowedTools, ['ads_get_ad_accounts', 'ads_get_opportunity_score']);
  assert.match(note!, /removed ads_get_ad_entities .*: Chickpea's review doesn't accept ads_get_ad_entities's inputs now\.$/);

  const view = 'chickpea_ads_budget_history';
  const discoveredTools = [...READS, ACTIVITY].map((name) => metaDiscoveredTool(name));
  const withView = entry(compileMetaAdsToolAccess({ discoveredTools, requestedTools: [...READS, view], approvedAccountIds: ACCOUNTS }));
  const sourceGone = async (): Promise<ManagedMcpListing> => ({ ok: true, listing: { tools: READS.map((name) => metaDiscoveredTool(name)), total: 3 } });
  const removed = await reviewedToolsPolicy({ entry: withView, change: { refresh: true }, now: NOW, list: sourceGone });
  assert.deepEqual(removed.policy.allowedTools, READS);
  assert.equal(removed.note,
    `Refreshing Meta Ads removed ${view} from the tools the Agent may use: Meta Ads doesn't list ${ACTIVITY}, which ${view} reads, now.`);
});

// Defect caught (U6b-1's writer rule): a reviewed write that rebuilt the policy and lost how its key is sent.
test('a refresh and an add keep how the key is sent: keySending and hostPaths stay as stored', async () => {
  const keyed = entry({ keySending: { kind: 'server_url' }, hostPaths: [{ host: 'mcp.facebook.com', pathPrefixes: ['/ads'] }] } as Partial<ConnectionAccountMcpPolicy>);
  const listing = async (): Promise<ManagedMcpListing> => ({ ok: true, listing: { tools: [...READS, ACTIVITY].map((name) => metaDiscoveredTool(name)), total: 4 } });
  for (const change of [{ refresh: true as const }, { addTools: [ACTIVITY] }]) {
    const { policy } = await reviewedToolsPolicy({ entry: keyed, change, now: NOW, list: listing });
    const stored = keyed.account.policy as ConnectionAccountMcpPolicy & { hostPaths?: unknown };
    assert.deepEqual(policy.keySending, stored.keySending, JSON.stringify(change));
    assert.deepEqual((policy as typeof stored).hostPaths, stored.hostPaths, JSON.stringify(change));
  }
});
