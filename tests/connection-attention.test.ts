import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { SqliteConfigStore } from '../src/config/store.ts';
import type {
  AgentConnectionBinding,
  ConnectionAccount,
  ConnectionAccountApiPolicy,
  ConnectionAccountMcpPolicy,
  ConnectionAttentionCode,
} from '../src/config/types.ts';
import { connectionReason, ownConnectionNote } from '../src/connections/health-view.ts';
import {
  projectPersonalConnectionsNeedingAttention,
  projectTeamConnectionsNeedingReconnect,
} from '../src/connections/runtime.ts';
import {
  demoteConnectionAccount,
  switchConnectionAccountToSignIn,
  toConnectionAccountView,
} from '../src/connections/store.ts';
import {
  agentConnectionWrites,
  agentConnections,
  apiConnectionsAfterWrite,
  managementApiConnection,
  managementMcpConnection,
  mcpConnectionsAfterWrite,
} from '../src/management/agent-connections.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';

const WORKSPACE = 'T_ATTENTION';
const OWNER = 'member_owner';
const MEMBER = 'member_other';
const AGENT = 'agent_support';
const AT = 1_800_000_000_000;

const TRACKER: ConnectionAccountMcpPolicy = {
  kind: 'mcp', url: 'https://mcp.tracker.example/mcp', transport: 'streamable-http', authMode: 'bearer',
  headerNames: ['Authorization'], credentialHeaderName: 'Authorization', credentialValuePrefix: 'Bearer ',
  discoveredTools: [{ name: 'list_issues' }], allowedTools: ['list_issues'],
};
const ZENDESK: ConnectionAccountApiPolicy = {
  kind: 'api', allowedHosts: ['acme.zendesk.example'], pathPrefixes: ['/api/v2/'], headerName: 'Authorization',
  headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], authMode: 'credential',
};

function account(id: string, policy: ConnectionAccount['policy'], extra: Partial<ConnectionAccount> = {}): ConnectionAccount {
  return {
    id, workspaceId: WORKSPACE, revision: 3, ownerKind: 'team', createdByMembershipId: OWNER,
    providerId: id.replace('connection_', ''), label: id.replace('connection_', '').replace(/^./, (c) => c.toUpperCase()),
    policy, secretRefId: `secret_${id}`, lifecycle: 'ready', createdAt: AT, updatedAt: AT, ...extra,
  };
}

function binding(target: ConnectionAccount): AgentConnectionBinding {
  return {
    agentId: AGENT, connectionAccountId: target.id, providerId: target.providerId,
    allowedCapabilities: [], resourceConstraints: {}, enabled: true, createdAt: AT, updatedAt: AT,
  };
}

/** A config store on a file, and a second handle on it that writes as an older build would. */
async function store(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'attention-'));
  const path = join(dir, 'config.sqlite');
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const raw = openStateDb(path);
  t.after(() => { raw.close(); config.close(); rmSync(dir, { recursive: true, force: true }); });
  await config.createAgent({
    id: AGENT, name: 'Support', instructions: 'Help.', enabled: true,
    creatorMembershipId: OWNER, editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.ensureWorkspaceInstallation({ workspaceId: WORKSPACE, transportMode: 'direct', defaultAgentId: AGENT });
  const tracker = await config.putConnectionAccount({
    id: 'connection_tracker', workspaceId: WORKSPACE, ownerKind: 'team', createdByMembershipId: OWNER,
    providerId: 'tracker', label: 'Tracker', policy: TRACKER, secretRefId: 'secret_tracker', lifecycle: 'ready',
  }, 0, 'system');
  await config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: tracker.id, providerId: 'tracker', allowedCapabilities: ['list_issues'], enabled: true,
  }, 'system');
  await config.putAgentScheduleReference({
    scheduleId: 'schedule_triage', agentId: AGENT, workspaceId: WORKSPACE, channelId: 'C_SUPPORT',
    createdByMembershipId: OWNER, runsAsMembershipId: OWNER, authorityReceiptId: 'authority_triage',
    requiredConnectionAccountIds: [tracker.id], state: 'active',
  }, undefined, 'system');
  const read = async () => (await config.listConnectionAccounts(WORKSPACE)).find(({ id }) => id === tracker.id)!;
  const schedule = async () => (await config.getAgentScheduleReference('schedule_triage'))?.state;
  return { config, raw, tracker, read, schedule };
}

test('the config store keeps why an account was turned off only while it needs attention', async (t) => {
  const { config, tracker, read } = await store(t);
  const attention = { code: 'key_rejected' as const, status: 401, at: AT };
  const demoted = await config.putConnectionAccount(
    { ...tracker, lifecycle: 'needs_attention', policy: { ...TRACKER, attention } }, tracker.revision, 'system');
  assert.deepEqual(demoted.policy.kind === 'mcp' && demoted.policy.attention, attention);
  // A ready or pending write that spreads the account it read drops the reason, with no change at the call site.
  for (const lifecycle of ['pending', 'ready'] as const) {
    const current = await read();
    const written = await config.putConnectionAccount({ ...current, lifecycle, policy: { ...current.policy } }, current.revision, 'system');
    assert.equal(written.policy.kind === 'mcp' && written.policy.attention, undefined, lifecycle);
  }
});

test('a demotion records why in its own fenced write; one that lost the race writes nothing', async (t) => {
  const { config, tracker, read, schedule } = await store(t);
  const attention = { code: 'key_rejected' as const, status: 401, at: AT };
  const stale = { ...tracker, revision: tracker.revision - 1 };
  assert.equal(await demoteConnectionAccount(config, stale, attention), undefined);
  assert.deepEqual(await read(), tracker);
  assert.equal(await schedule(), 'active');

  assert.deepEqual(await demoteConnectionAccount(config, tracker, attention), { pausedSchedules: 1 });
  const demoted = await read();
  assert.equal(demoted.revision, tracker.revision + 1);
  assert.equal(demoted.lifecycle, 'needs_attention');
  assert.deepEqual(demoted.policy.kind === 'mcp' && demoted.policy.attention, attention);
  assert.equal(await schedule(), 'needs_attention');
});

test('a demotion replaces a reason an older build left behind with its own', async (t) => {
  const { config, raw, tracker, read } = await store(t);
  // An older build's ready write keeps the field it does not know.
  const left = { ...TRACKER, attention: { code: 'sign_in_expired', at: AT - 86_400_000 } };
  raw.run('UPDATE config_connection_accounts SET policy_json = ? WHERE id = ?', JSON.stringify(left), tracker.id);
  const ready = await read();
  assert.equal(ready.lifecycle, 'ready');
  assert.equal(connectionReason(ready), undefined, 'a ready account reads no reason');

  const attention = { code: 'sign_in_failed' as const, at: AT };
  await demoteConnectionAccount(config, ready, attention);
  const demoted = await read();
  assert.equal(demoted.lifecycle, 'needs_attention');
  assert.deepEqual(demoted.policy.kind === 'mcp' && demoted.policy.attention, attention);
});

test('switching a key connection to a sign-in says so and pauses nothing', async (t) => {
  const { config, tracker, read, schedule } = await store(t);
  const { credentialHeaderName: _h, credentialValuePrefix: _p, ...rest } = TRACKER;
  const switched = await switchConnectionAccountToSignIn(config, tracker, {
    ...rest, authMode: 'oauth', headerNames: [], discoveredTools: [], allowedTools: [],
  }, tracker.revision, 'system');
  assert.equal(switched.lifecycle, 'needs_attention');
  assert.equal(switched.policy.kind === 'mcp' && switched.policy.attention?.code, 'switched_to_sign_in');
  assert.deepEqual(await read(), switched);
  assert.equal(await schedule(), 'active');
  await assert.rejects(switchConnectionAccountToSignIn(config, tracker, switched.policy as ConnectionAccountMcpPolicy, tracker.revision, 'system'),
    { name: 'ConnectionAccountRevisionConflictError' });
});

test('Agent writes keep the reason and the tool listing while the key stays, and drop them when it goes', () => {
  const listed = { at: AT, total: 70, more: true as const };
  const tracker = account('connection_tracker', { ...TRACKER, attention: { code: 'key_rejected', status: 401, at: AT }, toolsListed: listed },
    { lifecycle: 'needs_attention' });
  const zendesk = account('connection_zendesk', { ...ZENDESK, attention: { code: 'key_rejected', status: 401, at: AT } },
    { lifecycle: 'needs_attention' });
  const current = agentConnections([tracker, zendesk], [binding(tracker), binding(zendesk)], OWNER);
  const write = (mcp: (connection: ReturnType<typeof managementMcpConnection>) => ReturnType<typeof managementMcpConnection>,
    api: (connection: ReturnType<typeof managementApiConnection>) => ReturnType<typeof managementApiConnection>) =>
    agentConnectionWrites(current, {
      mcpServers: mcpConnectionsAfterWrite(current.mcpServers, current.mcpServers.map((each) => mcp(managementMcpConnection(each)))),
      apiConnections: apiConnectionsAfterWrite(current.apiConnections, current.apiConnections.map((each) => api(managementApiConnection(each)))),
    }, 'destination');

  assert.deepEqual(write((each) => each, (each) => each), [], 'an unchanged write writes nothing');

  const guided = write((each) => ({ ...each, guide: 'Search by key.' }), (each) => ({ ...each, guide: 'Read tickets.' }));
  assert.deepEqual(guided.map((each) => each.kind === 'update' && [each.resetCredential, each.policy.attention?.code,
    each.policy.kind === 'mcp' ? each.policy.toolsListed : undefined]), [
    [false, 'key_rejected', listed],
    [false, 'key_rejected', undefined],
  ]);

  const moved = write((each) => ({ ...each, url: 'https://mcp.elsewhere.example/mcp' }),
    (each) => ({ ...each, allowedHosts: ['elsewhere.example'] }));
  for (const each of moved) {
    assert.ok(each.kind === 'update' && each.resetCredential);
    assert.equal(each.policy.attention, undefined);
    assert.equal(each.policy.kind === 'mcp' ? each.policy.toolsListed : undefined, undefined);
  }
});

// U7b-1 keeps a grant across any listing while toolsListed stands, so a write that moves the connection to another
// server or secret must clear it, on either fence, or a grant would survive onto a server nobody chose its tools on.
test('every Agent write that changes where an MCP connection goes clears its tool listing, and no other write does', () => {
  const listed = { at: AT, total: 70, more: true as const };
  const tracker = account('connection_tracker', { ...TRACKER, toolsListed: listed });
  const current = agentConnections([tracker], [binding(tracker)], OWNER);
  const write = (change: Record<string, unknown>, fence: 'destination' | 'policy') => {
    const [written] = agentConnectionWrites(current, {
      mcpServers: mcpConnectionsAfterWrite(current.mcpServers,
        current.mcpServers.map((each) => ({ ...managementMcpConnection(each), ...change })), fence),
      apiConnections: current.apiConnections,
    }, fence);
    assert.ok(written?.kind === 'update' && written.policy.kind === 'mcp');
    return written.policy.toolsListed;
  };
  const moves: Array<[string, Record<string, unknown>]> = [
    ['another URL', { url: 'https://mcp.elsewhere.example/mcp' }],
    ['another path on the host', { url: 'https://mcp.tracker.example/v2/mcp' }],
    ['a sign-in', { authMode: 'oauth', headerNames: [] }],
    ['no key at all', { authMode: 'none', headerNames: [] }],
    ['a preset', { presetId: 'linear' }],
  ];
  for (const fence of ['destination', 'policy'] as const) {
    for (const [what, change] of moves) assert.equal(write(change, fence), undefined, `${what} (${fence})`);
  }
  const stays: Array<[string, Record<string, unknown>]> = [
    ['a guide', { guide: 'Search by key.' }],
    ['a tool choice', { allowedTools: [] }],
    ['a name', { displayName: 'Issues' }],
  ];
  for (const [what, change] of stays) assert.deepEqual(write(change, 'destination'), listed, what);
  assert.deepEqual(write({ transport: 'sse' }, 'destination'), listed, 'a key\'s new transport is the same server');
});

test('Slack and Admin say why a connection was turned off, or why its saved key is not in use, whichever is newer', () => {
  const attention = { code: 'key_rejected' as const, status: 401, at: AT };
  const turnedOff = account('connection_zendesk', { ...ZENDESK, attention }, { lifecycle: 'needs_attention' });
  const status = (target: ConnectionAccount) => agentConnections([target], [binding(target)], OWNER).apiConnections[0]!.statusText;

  assert.equal(status(turnedOff), 'Needs attention. Zendesk stopped accepting its saved key.');
  assert.deepEqual(toConnectionAccountView(turnedOff).attentionNote,
    { summary: 'Zendesk stopped accepting its saved key.', since: AT });

  const triedNewKey = account('connection_zendesk', {
    ...ZENDESK, attention, pendingKey: { code: 'not_permitted', summary: 'Zendesk refused the key\'s request.', checkedAt: AT + 1 },
  }, { lifecycle: 'needs_attention' });
  assert.equal(status(triedNewKey), 'Key saved, but not working yet. Zendesk refused the key\'s request.');
  assert.equal(toConnectionAccountView(triedNewKey).attentionNote, undefined);

  const oldDemotion = account('connection_zendesk', ZENDESK, { lifecycle: 'needs_attention' });
  assert.equal(status(oldDemotion), 'Needs attention');
  const newerBuildsCode = account('connection_zendesk', { ...ZENDESK, attention: { code: 'quota_spent' as never, at: AT } }, { lifecycle: 'needs_attention' });
  assert.equal(status(newerBuildsCode), 'Needs attention');
  assert.equal(toConnectionAccountView(newerBuildsCode).attentionNote, undefined);
});

test('each reason reads as one plain sentence about the connection, and its owner\'s note says how to fix it', () => {
  const sentences: Record<ConnectionAttentionCode, [string, RegExp]> = {
    key_rejected: ['Zendesk stopped accepting its saved key.', /^They enter a working key with Set up/],
    needs_sign_in: ['Zendesk now asks for a sign-in instead of a key.', /^It must sign in instead: they choose Sign in with OAuth/],
    sign_in_expired: ['The sign-in to Zendesk expired and couldn\'t be renewed.', /^They sign in again with Sign in/],
    sign_in_app_changed: ['The app Chickpea uses to sign in to Zendesk changed, so it needs a new sign-in.', /^They sign in again/],
    sign_in_failed: ['The last sign-in to Zendesk didn\'t finish.', /^They sign in again/],
    switched_to_sign_in: ['Zendesk now signs in instead of using a key, and nobody has signed in yet.', /^They sign in again/],
    key_missing: ['Zendesk has no saved key.', /^They enter a working key/],
    oauth_client_rejected: ['The service refused Zendesk\'s OAuth app.', /^They check the app with the service, then enter it again with Reconnect/],
    sign_in_not_renewable: [
      'Zendesk\'s sign-in ended, and the service gave Chickpea no way to renew it. Sign in again; to stay signed in, the app usually needs offline access.',
      /^They sign in again with Sign in/,
    ],
  };
  for (const [code, [summary, fix]] of Object.entries(sentences) as Array<[ConnectionAttentionCode, [string, RegExp]]>) {
    const turnedOff = account('connection_zendesk', { ...ZENDESK, attention: { code, status: 401, at: AT } }, { lifecycle: 'needs_attention' });
    assert.deepEqual(connectionReason(turnedOff), { from: 'attention', summary, since: AT }, code);
    const note = ownConnectionNote(turnedOff);
    assert.ok(note.startsWith(`${summary} `), code);
    assert.match(note.slice(summary.length + 1), fix, code);
    assert.ok(note.endsWith(' on this Agent\'s Connections tab in Chickpea Admin.'), code);
  }
});

test('a turn names a team connection that is off with why, and the requester\'s own only on their turns', () => {
  const attention = { code: 'sign_in_expired' as const, at: AT };
  const team = account('connection_tracker', { ...TRACKER, attention }, { lifecycle: 'needs_attention' });
  const mineKey = account('connection_zendesk', { ...ZENDESK, attention: { code: 'key_rejected', status: 401, at: AT } },
    { lifecycle: 'needs_attention', ownerKind: 'member', ownerMembershipId: OWNER });
  const mineOAuth = account('connection_notes', { ...TRACKER, authMode: 'oauth' },
    { lifecycle: 'needs_attention', ownerKind: 'member', ownerMembershipId: OWNER });
  const theirs = account('connection_drive', ZENDESK, { lifecycle: 'needs_attention', ownerKind: 'member', ownerMembershipId: MEMBER });
  // A Google sign-in is renewed in Slack (authorize_personal_connection), so it gets no note, expired or never finished.
  const google = { ...ZENDESK, authMode: 'oauth' as const, oauthProvider: 'google' as const };
  const mineGoogle = account('connection_gmail', { ...google, attention }, { lifecycle: 'needs_attention', ownerKind: 'member', ownerMembershipId: OWNER });
  const mineGoogleUnfinished = account('connection_calendar', google, { lifecycle: 'needs_attention', ownerKind: 'member', ownerMembershipId: OWNER });
  const accounts = [team, mineKey, mineOAuth, theirs, mineGoogle, mineGoogleUnfinished];
  const bindings = accounts.map(binding);

  assert.deepEqual(projectTeamConnectionsNeedingReconnect(accounts, bindings), [
    { providerId: 'tracker', label: 'Tracker', reason: 'The sign-in to Tracker expired and couldn\'t be renewed.' },
  ]);
  const ADMIN = ' on this Agent\'s Connections tab in Chickpea Admin.';
  assert.deepEqual(projectPersonalConnectionsNeedingAttention(accounts, bindings, OWNER), [
    { providerId: 'zendesk', label: 'Zendesk', reason: `Zendesk stopped accepting its saved key. They enter a working key with Set up${ADMIN}` },
    { providerId: 'notes', label: 'Notes', reason: `They sign in again with Sign in${ADMIN}` },
  ]);
  assert.deepEqual(projectPersonalConnectionsNeedingAttention(accounts, bindings, MEMBER), [
    { providerId: 'drive', label: 'Drive', reason: `They enter a working key with Set up${ADMIN}` },
  ]);
  assert.deepEqual(projectPersonalConnectionsNeedingAttention(
    [{ ...mineKey, lifecycle: 'ready' }], [binding(mineKey)], OWNER), []);
  assert.deepEqual(projectPersonalConnectionsNeedingAttention(
    [mineKey], [{ ...binding(mineKey), enabled: false }], OWNER), []);
});
