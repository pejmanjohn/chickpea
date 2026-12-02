/**
 * U6b-6: one key for two hosts, each with its own path prefixes
 * (`hostPaths`). Each host gets only its own prefixes, never the hosts ×
 * prefixes product, in the turn's egress, in every check, on the setup page
 * and through the management door (next only). These drive Core's own doors
 * and runtime against the gauntlet target in process, on two hostnames.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as v from 'valibot';

import { resolveApiConnectionsForTurn } from '../src/agents/slack-thread.ts';
import { connectionAccountSlotSettingKeys } from '../src/config/connector-secrets.ts';
import { closeNodeStateStores, getConfigStore } from '../src/config/state-backend.ts';
import type { ApiHostPaths, ConnectionAccount, ConnectionAccountApiPolicy } from '../src/config/types.ts';
import { buildConnectionAccess } from '../src/connections/access.ts';
import { checkConnection, connectionCheckUrl, pathInsideConnection } from '../src/connections/connection-check.ts';
import { createConnectionRequestTool } from '../src/connections/request-tool.ts';
import { projectEffectiveApiConnections, resolveEffectiveConnectionAccounts } from '../src/connections/runtime.ts';
import { apiConnectionsAfterWrite } from '../src/management/agent-connections.ts';
import { FIVE_ZERO_TOOLS } from '../src/management/mcp-v5/tools.ts';
import { CONFIRMATION_LIFETIME_MS } from '../src/management/mcp-v5/changes.ts';
import type { WorkspaceRecipe, WorkspaceRecipePreview } from '../src/management/recipes.ts';
import { invokeWorkspaceManagementTool, type WorkspaceManagementToolName } from '../src/management/tool-adapter.ts';
import type { ManagementActorContext } from '../src/management/types.ts';
import { withEnv } from './helpers/env.ts';
import {
  AGENT_ID,
  CHICKPEA_ORIGIN,
  createDoorFixture,
  SECOND_TARGET_HOST,
  SECOND_TARGET_ORIGIN,
  TARGET_HOST,
  TARGET_ORIGIN,
  useSetupLink,
  withTargetNetwork,
  type DoorFixture,
} from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget, memoryTargetState } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';

const NAME = 'Scoped';
const API_PREFIX = '/rest/scoped/v2';
const FILES_PREFIX = '/rest/scoped/files';
const CHECK = `${API_PREFIX}/me`;
const FILES_READ = `${FILES_PREFIX}/me`;
const HOST_PATHS: ApiHostPaths[] = [
  { host: TARGET_HOST, pathPrefixes: [API_PREFIX] },
  { host: SECOND_TARGET_HOST, pathPrefixes: [FILES_PREFIX] },
];

let fixtures = 0;

async function run(body: (f: DoorFixture, sent: string[]) => Promise<void>): Promise<void> {
  const target = createGauntletTarget(memoryTargetState());
  const sent: string[] = [];
  const recording = {
    ...target,
    app: {
      fetch: async (request: Request) => {
        sent.push(request.url);
        // After rotation, the service also takes the rotated key on the scoped routes.
        if (new URL(request.url).pathname.startsWith('/rest/scoped/') && request.headers.get('authorization') === `Bearer ${GAUNTLET.rotatedKey}`) {
          return Response.json({ id: 'gauntlet-user-1', shape: 'scoped', rotated: true });
        }
        return target.app.fetch(request);
      },
    },
  } as unknown as typeof target;
  const f = await createDoorFixture(`host-paths-${fixtures += 1}`);
  try {
    await withTargetNetwork(recording, () => body(f, sent));
  } finally {
    target.closeStreams();
    f.close();
  }
}

async function getAgent(f: DoorFixture, surface?: 'directory-1.0'): Promise<Record<string, unknown>> {
  const call = () => f.mcpTool('get_agent', { agentId: AGENT_ID });
  return (surface ? await withEnv({ CHICKPEA_MCP_SURFACE: surface }, call) : await call()).structuredContent!;
}

async function account(f: DoorFixture, label = NAME): Promise<ConnectionAccount & { policy: ConnectionAccountApiPolicy }> {
  const found = (await f.config.listConnectionAccounts(f.workspaceId)).find((candidate) => candidate.label === label);
  assert.ok(found?.policy.kind === 'api', `${label} is an API connection`);
  return found as ConnectionAccount & { policy: ConnectionAccountApiPolicy };
}

async function slots(f: DoorFixture, secretRefId: string): Promise<Array<string | undefined>> {
  return Promise.all(connectionAccountSlotSettingKeys(secretRefId).map((slot) => f.settings.getSetting(slot)));
}

/** The owner asking from an MCP client, as the management tools take it. */
function ownerMcpContext(f: DoorFixture): ManagementActorContext {
  return {
    userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
    origin: { kind: 'mcp', clientId: 'host-paths-test' },
  };
}

/** connect_service on next with hostPaths, and the setup link it returns. */
async function connectScoped(f: DoorFixture, custom: Record<string, unknown> = {}): Promise<string> {
  const agent = await getAgent(f);
  const added = (await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: agent.version, idempotencyKey: `scoped-${fixtures}`,
    custom: { kind: 'api', name: NAME, hostPaths: HOST_PATHS, ...custom }, checkPath: CHECK,
  })).structuredContent!;
  assert.equal(added.status, 'needs_setup', JSON.stringify(added));
  return String((added.setup as { url: string }).url);
}

/** A ready scoped connection, its key entered on the setup page. */
async function readyScoped(f: DoorFixture): Promise<{ connectionId: string }> {
  const page = await useSetupLink(f, await connectScoped(f), { credential: GAUNTLET.key });
  assert.equal(page.kind, 'saved', JSON.stringify(page));
  const row = ((await getAgent(f)).connections as Array<{ name: string; connectionId: string }>).find(({ name }) => name === NAME)!;
  return { connectionId: row.connectionId };
}

/** connection_request as a turn mounts it: Core's own per-host scopes, from the stored connections. */
async function turnRequest(f: DoorFixture) {
  const actor = { workspaceId: f.workspaceId, actorMembershipId: f.owner.membership.id };
  const connections = projectEffectiveApiConnections(await resolveEffectiveConnectionAccounts({ config: f.config, agentId: AGENT_ID, ...actor }));
  const resolved = await resolveApiConnectionsForTurn(AGENT_ID, connections, undefined, {
    accountContext: { config: f.config, settings: f.settings, identity: f.identity, ...actor },
  });
  const tool = createConnectionRequestTool({
    agentId: AGENT_ID,
    resolveAccess: async () => buildConnectionAccess(resolved, { cloudflare: true, timeoutMs: 60_000 }),
    log: () => undefined,
  });
  const request = async (url: string, connection?: string): Promise<{ ok: boolean; sent?: boolean; reason?: string; status?: number; urlPrefixes?: string[] }> => {
    const data = v.parse(tool.input as v.GenericSchema, { url, ...(connection ? { connection } : {}) });
    const result = await (tool.run as (context: unknown) => Promise<{ output: unknown }>)({
      data, toolCallId: 'call_scoped', log: { info() {}, warn() {}, error() {} },
    });
    return JSON.parse(JSON.stringify(result.output));
  };
  return { request, resolved };
}

// Defect caught: every host taking every prefix (the hosts × prefixes product), so the key reaches the first host
// on a path only the second host was given.
test('a turn reads each host on its own paths, and refuses a host on the other host\'s paths before sending', async () => {
  await run(async (f, sent) => {
    await readyScoped(f);
    const { request, resolved } = await turnRequest(f);
    assert.deepEqual(resolved[0]?.connectors.map(({ allowedHosts, pathPrefixes }) => [allowedHosts, pathPrefixes]), [
      [[TARGET_HOST], [API_PREFIX]],
      [[SECOND_TARGET_HOST], [FILES_PREFIX]],
    ], 'one scope per host');

    assert.equal((await request(`${TARGET_ORIGIN}${CHECK}`)).ok, true, 'the first host on its own path');
    assert.equal((await request(`${SECOND_TARGET_ORIGIN}${FILES_READ}`)).ok, true, 'the second host on its own path');
    const before = sent.length;
    for (const crossed of [`${TARGET_ORIGIN}${FILES_READ}`, `${SECOND_TARGET_ORIGIN}${CHECK}`]) {
      const refused = await request(crossed);
      assert.deepEqual([refused.ok, refused.sent, refused.reason], [false, false, 'url_not_allowed'], crossed);
      const named = await request(crossed, resolved[0]!.policy.id);
      assert.deepEqual([named.ok, named.sent, named.reason], [false, false, 'url_not_allowed'], `${crossed}, the connection named`);
      assert.deepEqual(named.urlPrefixes, [`${TARGET_ORIGIN}${API_PREFIX}`, `${SECOND_TARGET_ORIGIN}${FILES_PREFIX}`],
        'the refusal names each host with its own paths');
    }
    assert.equal(sent.length, before, 'neither crossed request reached a host');
  });
});

// Defect caught: a turn that mounted the connection keeps sending under its old per-host paths after a write swaps
// them, because the legacy fields it compares (every host, the union of prefixes) are unchanged.
test('a turn stops sending once a write since its read swaps two hosts\' paths', async () => {
  await run(async (f) => {
    await readyScoped(f);
    const { resolved } = await turnRequest(f);
    const [first] = resolved[0]!.connectors;
    assert.equal(await first!.authorize?.(), true);
    const stored = await account(f);
    await f.config.putConnectionAccount({
      ...stored,
      policy: { ...stored.policy, hostPaths: [{ host: TARGET_HOST, pathPrefixes: [FILES_PREFIX] }, { host: SECOND_TARGET_HOST, pathPrefixes: [API_PREFIX] }] },
    }, stored.revision);
    assert.equal(await first!.authorize?.(), false, 'the mounted scopes no longer say where the key may go');
  });
});

// Defect caught (general review 4): the Agent-row branch of a turn's authority check, with no account behind it,
// sending under old per-host paths after a write swaps them. Its secret identity rotates too, so this pins the
// outcome, not sameHostPaths alone.
test('an Agent-row connection stops sending once a write swaps its hosts\' paths', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-host-paths-'));
  try {
    await withEnv({ SLACK_STATE_DB_PATH: join(directory, 'state.db') }, async () => {
      const config = getConfigStore();
      const created = await config.createAgent({
        id: 'agent_host_paths', name: 'Host paths', instructions: 'Use the API.', enabled: true, skills: [], mcpServers: [], repositories: [],
        apiConnections: [{
          id: 'scoped', displayName: NAME, allowedHosts: [TARGET_HOST, SECOND_TARGET_HOST], pathPrefixes: [API_PREFIX, FILES_PREFIX],
          hostPaths: HOST_PATHS, headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], enabled: true, authMode: 'credential',
        }],
      });
      const mounted = created.apiConnections[0]!;
      const [resolved] = await resolveApiConnectionsForTurn(created.id, [mounted], undefined, { resolveCredential: async () => 'static-secret' });
      assert.deepEqual(resolved?.connectors.map(({ allowedHosts }) => allowedHosts), [[TARGET_HOST], [SECOND_TARGET_HOST]]);
      const authorize = resolved!.connectors[0]!.authorize!;
      assert.equal(await authorize(), true);
      const swapped = await config.updateAgent(created.id, {
        apiConnections: [{ ...mounted, hostPaths: [{ host: TARGET_HOST, pathPrefixes: [FILES_PREFIX] }, { host: SECOND_TARGET_HOST, pathPrefixes: [API_PREFIX] }] }],
      }, created.revision);
      // The swap is a destination change, so the Agent row's secret identity rotates as well as hostPaths changing.
      assert.notEqual(swapped.apiConnections[0]?.credentialRef, mounted.credentialRef);
      assert.equal(await authorize(), false, 'the mounted scopes no longer say where the key may go');
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
});

// Defect caught: a check sending the key to the first host on a path only the second host was given.
test('a check reads the first host, and a path under the second host\'s prefix is refused unsent', async () => {
  const policy: ConnectionAccountApiPolicy = {
    kind: 'api', allowedHosts: [TARGET_HOST, SECOND_TARGET_HOST], pathPrefixes: [API_PREFIX, FILES_PREFIX],
    headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], authMode: 'credential', hostPaths: HOST_PATHS,
  };
  assert.equal(connectionCheckUrl(policy), `${TARGET_ORIGIN}${API_PREFIX}`);
  assert.equal(pathInsideConnection(policy, CHECK), true);
  assert.equal(pathInsideConnection(policy, FILES_READ), false, 'the first host has no files path');
  await run(async (_f, sent) => {
    const ok = await checkConnection({ kind: 'api', connection: policy, credential: GAUNTLET.key, path: CHECK }, { cloudflare: true, timeoutMs: 5_000 });
    assert.equal(ok.kind, 'ok', JSON.stringify(ok));
    const before = sent.length;
    const crossed = await checkConnection({ kind: 'api', connection: policy, credential: GAUNTLET.key, path: FILES_READ }, { cloudflare: true, timeoutMs: 5_000 });
    assert.notEqual(crossed.kind, 'ok', JSON.stringify(crossed));
    assert.equal(sent.length, before, 'nothing was sent');
  });
});

// Defect caught: the page listing every host with every prefix, or the door widening hostPaths to the product.
test('MCP door: connect_service takes hostPaths next-only, the page names each host with its own path, and get_agent shows them', async () => {
  await run(async (f, sent) => {
    const link = await connectScoped(f);
    const setupId = decodeURIComponent(new URL(link).pathname.split('/')[2]!);
    const setup = (await f.management.getSetup(setupId))!;
    const app = f.setupPage(setup.createdAt);
    const claimed = await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/exchange`, {
      method: 'POST', headers: { origin: CHICKPEA_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ capability: new URL(link).hash.slice('#setup='.length) }),
    });
    const cookie = claimed.headers.get('set-cookie') ?? '';
    const html = await (await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}`, { headers: { cookie } })).text();
    assert.match(html, new RegExp(`<dt>Key sent only to</dt><dd>${TARGET_ORIGIN}${API_PREFIX}<br>${SECOND_TARGET_ORIGIN}${FILES_PREFIX}</dd>`));

    const saved = await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/complete`, {
      method: 'POST',
      headers: { origin: CHICKPEA_ORIGIN, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential: GAUNTLET.key }).toString(),
    });
    assert.equal(saved.status, 303, await saved.text());
    assert.ok(sent.includes(`${TARGET_ORIGIN}${CHECK}`), 'the check read the first host');
    const ready = await account(f);
    assert.equal(ready.lifecycle, 'ready');
    assert.deepEqual(ready.policy.hostPaths, HOST_PATHS);
    assert.deepEqual([ready.policy.allowedHosts, ready.policy.pathPrefixes], [[TARGET_HOST, SECOND_TARGET_HOST], [API_PREFIX, FILES_PREFIX]]);
    assert.deepEqual(await slots(f, ready.secretRefId), [undefined, GAUNTLET.key, undefined, undefined, undefined], 'the key is in its v2 slot');

    const row = (agent: Record<string, unknown>) =>
      (agent.connections as Array<{ name: string; custom?: Record<string, unknown> }>).find(({ name }) => name === NAME)?.custom;
    const next = row(await getAgent(f));
    assert.deepEqual(next?.hostPaths, HOST_PATHS);
    assert.deepEqual([next?.hosts, next?.pathPrefixes], [undefined, undefined], 'next shows each host with its own paths only');
    // The frozen get_agent omits rather than misstates: no hostPaths, and no hosts × prefixes either.
    const frozen = row(await getAgent(f, 'directory-1.0'));
    assert.deepEqual([frozen?.hostPaths, frozen?.hosts, frozen?.pathPrefixes], [undefined, undefined, undefined]);
    assert.deepEqual(frozen?.methods, ['GET', 'HEAD']);

    const version = (await getAgent(f)).version;
    for (const custom of [
      { kind: 'api', name: 'Other', hostPaths: HOST_PATHS, hosts: [TARGET_HOST] },
      { kind: 'api', name: 'Other', hostPaths: HOST_PATHS, pathPrefixes: ['/x'] },
      { kind: 'api', name: 'Other', hostPaths: HOST_PATHS, oauthGrant: 'client_credentials', oauthTokenUrl: `${TARGET_ORIGIN}/rest/client-credentials/oauth/token` },
      { kind: 'mcp', name: 'Other', url: `${TARGET_ORIGIN}/mcp/bearer`, hostPaths: HOST_PATHS },
      { kind: 'api', name: 'Other', hostPaths: [{ host: TARGET_HOST, pathPrefixes: [] }] },
    ]) {
      const refused = await f.mcpTool('connect_service', { agentId: AGENT_ID, version, idempotencyKey: `contradiction-${JSON.stringify(custom)}`, custom });
      assert.equal(refused.isError, true, JSON.stringify(custom));
    }
  });
  for (const [tool, args] of [
    ['connect_service', { agentId: AGENT_ID, version: 'v', idempotencyKey: 'x', custom: { kind: 'api', name: NAME, hostPaths: HOST_PATHS } }],
    ['update_connection', { agentId: AGENT_ID, connectionId: 'c', version: 'v', changes: { hostPaths: HOST_PATHS }, idempotencyKey: 'x' }],
  ] as const) {
    const frozen = FIVE_ZERO_TOOLS[tool].frozen;
    assert.ok(typeof frozen === 'object' && frozen.input, `${tool} has a frozen input`);
    assert.equal((frozen.input as { safeParse(value: unknown): { success: boolean } }).safeParse(args).success, false,
      `the frozen ${tool} refuses hostPaths`);
  }
});

// Defect caught: the overlap rule run on the hosts × prefixes product, refusing a connection that shares only a host
// with another, or the door's hostPaths escaping it.
test('MCP door: another connection on the first host under the second host\'s path is fine; under its own path it is refused', async () => {
  await run(async (f) => {
    await readyScoped(f);
    const add = async (name: string, pathPrefixes: string[]) => {
      const agent = await getAgent(f);
      return f.mcpTool('connect_service', {
        agentId: AGENT_ID, version: agent.version, idempotencyKey: `other-${name}`,
        custom: { kind: 'api', name, hosts: [TARGET_HOST], pathPrefixes },
      });
    };
    const beside = await add('Beside', [FILES_PREFIX]);
    assert.notEqual(beside.isError, true, JSON.stringify(beside.structuredContent));
    const clash = await add('Clash', [`${API_PREFIX}/reports`]);
    assert.equal(clash.isError, true, JSON.stringify(clash.structuredContent));
    assert.match(JSON.stringify(clash.structuredContent), /overlap/i);
  });
});

// Defect caught: an update that keeps the saved key after a host's paths change, a frozen hosts change that keeps
// hostPaths beside hosts they no longer stand for, or a rename that drops them.
test('MCP door: a hostPaths change, or a frozen hosts change, drops the key; a rename keeps both', async () => {
  await run(async (f) => {
    const { connectionId } = await readyScoped(f);
    const update = async (changes: Record<string, unknown>, surface?: 'directory-1.0') => {
      const version = (await getAgent(f)).version;
      const call = () => f.mcpTool('update_connection', { agentId: AGENT_ID, connectionId, version, changes, idempotencyKey: `update-${JSON.stringify(changes)}` });
      const result = surface ? await withEnv({ CHICKPEA_MCP_SURFACE: surface }, call) : await call();
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    };
    await update({ name: `${NAME} renamed` }, 'directory-1.0');
    const renamed = await account(f, `${NAME} renamed`);
    assert.deepEqual([renamed.lifecycle, renamed.policy.hostPaths], ['ready', HOST_PATHS], 'a frozen rename keeps the paths and the key');

    const narrowed = [HOST_PATHS[0]!, { host: SECOND_TARGET_HOST, pathPrefixes: [`${FILES_PREFIX}/uploads`] }];
    await update({ hostPaths: narrowed });
    const moved = await account(f, `${NAME} renamed`);
    assert.deepEqual([moved.lifecycle, moved.policy.hostPaths, moved.policy.pathPrefixes], ['pending', narrowed, [API_PREFIX, `${FILES_PREFIX}/uploads`]]);
    assert.deepEqual(await slots(f, moved.secretRefId), [undefined, undefined, undefined, undefined, undefined], 'a destination change drops the key');

    await update({ hosts: [TARGET_HOST] }, 'directory-1.0');
    const legacy = await account(f, `${NAME} renamed`);
    assert.equal(legacy.policy.hostPaths, undefined, 'a frozen hosts change takes every host back to every prefix');
    assert.deepEqual([legacy.policy.allowedHosts, legacy.policy.pathPrefixes], [[TARGET_HOST], [API_PREFIX, `${FILES_PREFIX}/uploads`]]);
  });
});

// Defect caught: Admin's Replace key refusing a connection whose hosts take their own paths, or saving a key its
// check never read.
test('Admin: Replace key checks the new key at the first host, and keeps the working key when it fails', async () => {
  await run(async (f, sent) => {
    await readyScoped(f);
    const replace = async (credential: string) => {
      const current = await account(f);
      return f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${current.id}/credential`, { expectedRevision: current.revision, credential });
    };
    const refused = await replace('gauntlet_fake_wrong_0000000000');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.deepEqual(await slots(f, (await account(f)).secretRefId), [undefined, GAUNTLET.key, undefined, undefined, undefined], 'the working key stays');
    const before = sent.length;
    const replaced = await replace(GAUNTLET.rotatedKey);
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.ok(sent.slice(before).includes(`${TARGET_ORIGIN}${CHECK}`), 'checked at the first host');
    const after = await account(f);
    assert.deepEqual([after.lifecycle, after.policy.hostPaths], ['ready', HOST_PATHS]);
    assert.deepEqual(await slots(f, after.secretRefId), [undefined, GAUNTLET.rotatedKey, undefined, undefined, undefined]);
  });
});

// Defect caught: Slack's whole-object write, which restates the snapshot, refused or dropping hostPaths.
test('Slack: the snapshot shows hostPaths, and a write that restates it keeps the key', async () => {
  await run(async (f) => {
    await readyScoped(f);
    const inspected = await f.slackTool('inspect_workspace', { agentId: AGENT_ID } as never, 'show the connections');
    assert.equal(inspected.ok, true, JSON.stringify(inspected));
    const agents = (inspected as { result: { agents: Array<{ id: string; revision: number; apiConnections: Array<Record<string, unknown>> }> } }).result.agents;
    const agent = agents.find(({ id }) => id === AGENT_ID)!;
    const shown = agent.apiConnections.find(({ displayName }) => displayName === NAME)!;
    assert.deepEqual(shown.hostPaths, HOST_PATHS);
    const result = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'restate',
      operations: [{
        itemId: 'restate', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
        patch: { apiConnections: [{ ...shown, displayName: `${NAME} notes` }] },
      }],
    } as never, 'rename it');
    assert.equal(result.ok, true, JSON.stringify(result));
    const held = (result as { result: { outcomes: Array<{ proposalId?: string }>; presentation: { markdown: string } } }).result;
    assert.match(held.presentation.markdown, /Name changes from \*\*Scoped\*\* to \*\*Scoped notes\*\*\.\n\nNothing changes/,
      'the card names the rename alone: the paths are unchanged');
    await f.slackApprove(held.outcomes[0]!.proposalId!);
    const after = await account(f, `${NAME} notes`);
    assert.deepEqual([after.lifecycle, after.policy.hostPaths], ['ready', HOST_PATHS]);
    assert.deepEqual(await slots(f, after.secretRefId), [undefined, GAUNTLET.key, undefined, undefined, undefined]);

    // Defect caught (security review 1): a swap of two hosts' paths whose card said only "Paths per host".
    const current = await f.config.getAgent(AGENT_ID);
    const swapped = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'swap',
      operations: [{
        itemId: 'swap', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: current.revision,
        patch: { apiConnections: [{
          ...shown, displayName: `${NAME} notes`,
          hostPaths: [{ host: TARGET_HOST, pathPrefixes: [FILES_PREFIX] }, { host: SECOND_TARGET_HOST, pathPrefixes: [API_PREFIX] }],
        }] },
      }],
    } as never, 'swap their paths');
    assert.equal(swapped.ok, true, JSON.stringify(swapped));
    const card = (swapped as { result: { presentation: { markdown: string } } }).result.presentation.markdown;
    for (const url of [`${TARGET_HOST}${FILES_PREFIX}`, `${SECOND_TARGET_HOST}${API_PREFIX}`, `${TARGET_HOST}${API_PREFIX}`, `${SECOND_TARGET_HOST}${FILES_PREFIX}`]) {
      assert.ok(card.includes(url), `the card names ${url}: ${card}`);
    }

    // Defect caught (security delta review 1): a reorder that moves the key check to the other host showing no line.
    const reordered = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'reorder',
      operations: [{
        itemId: 'reorder', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: current.revision,
        patch: { apiConnections: [{ ...shown, displayName: `${NAME} notes`, hostPaths: [HOST_PATHS[1]!, HOST_PATHS[0]!] }] },
      }],
    } as never, 'check the upload host first');
    assert.equal(reordered.ok, true, JSON.stringify(reordered));
    const reorderCard = (reordered as { result: { presentation: { markdown: string } } }).result.presentation.markdown;
    assert.match(reorderCard, new RegExp(`Paths per host change order, so a key check now reads \\S*${SECOND_TARGET_HOST.replaceAll('.', '\\.')}${FILES_PREFIX}`), reorderCard);
  });
});

// Defect caught (general review 3): a write listing the hosts in another order than hostPaths, so the first host a
// reason or a stored check names isn't the one every check reads.
test('a write stores the hosts and prefixes in hostPaths order, and leaves a contradiction for the write rules', () => {
  const written = {
    id: 'scoped', displayName: NAME, allowedHosts: [SECOND_TARGET_HOST, TARGET_HOST], pathPrefixes: [FILES_PREFIX, API_PREFIX],
    headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], enabled: true, authMode: 'credential' as const,
    hostPaths: HOST_PATHS,
  };
  const [stored] = apiConnectionsAfterWrite([], [written]);
  assert.deepEqual([stored?.allowedHosts, stored?.pathPrefixes], [[TARGET_HOST, SECOND_TARGET_HOST], [API_PREFIX, FILES_PREFIX]]);
  const [contradiction] = apiConnectionsAfterWrite([], [{ ...written, pathPrefixes: [API_PREFIX] }]);
  assert.deepEqual(contradiction?.pathPrefixes, [API_PREFIX], 'not rewritten to fit');
});

// Defect caught: a recipe exporting every host with every prefix, so an import widens the connection.
test('recipes v3 carry hostPaths; an import keeps them, and a recipe without them stays version 2', async () => {
  const tool = async <T>(f: DoorFixture, name: WorkspaceManagementToolName, args: unknown): Promise<{ ok: boolean; result?: T }> =>
    await invokeWorkspaceManagementTool({ service: f.service, resolveContext: async () => ownerMcpContext(f) }, name, args as never) as { ok: boolean; result?: T };
  let recipe: WorkspaceRecipe | undefined;
  await run(async (f) => {
    await connectScoped(f);
    const exported = await tool<WorkspaceRecipe>(f, 'export_workspace_recipe', { agentIds: [AGENT_ID] });
    assert.equal(exported.ok, true, JSON.stringify(exported));
    recipe = exported.result;
  });
  assert.equal(recipe?.schemaVersion, 3);
  assert.deepEqual(recipe?.agents[0]?.apiRequirements.find(({ displayName }) => displayName === NAME)?.hostPaths, HOST_PATHS);

  await run(async (f) => {
    const preview = await tool<WorkspaceRecipePreview>(f, 'preview_workspace_recipe', { recipe, agentStrategy: 'clone' });
    assert.equal(preview.ok, true, JSON.stringify(preview));
    const applied = await f.service.applyWorkspaceChanges({
      context: ownerMcpContext(f), idempotencyKey: 'import', operations: preview.result!.operations, confirmationLifetimeMs: CONFIRMATION_LIFETIME_MS,
    });
    assert.equal('status' in applied && applied.status, 'completed', JSON.stringify(applied));
    const imported = await account(f);
    assert.deepEqual(imported.policy.hostPaths, HOST_PATHS);

    const refused = await tool(f, 'preview_workspace_recipe', { recipe: { ...recipe!, schemaVersion: 2 } });
    assert.equal(refused.ok, false, 'a version 2 recipe carries no hostPaths');

    const plain = await tool<WorkspaceRecipe>(f, 'export_workspace_recipe', { agentIds: [AGENT_ID] });
    assert.equal(plain.result?.schemaVersion, 2, 'an Agent with no hostPaths exports version 2');
  });
});
