/**
 * A key a person pastes in Slack for an MCP server: try_connection lists the
 * server's tools with it and saves nothing, and save_connection_key saves it
 * only once the listing works, by the one save rule. The key goes only to the
 * server's own URL, in the connection's own header. Driven through the Slack
 * tools against the gauntlet target's real MCP server, in process.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveConnectionAccountSecret } from '../src/config/connector-secrets.ts';
import type { ConnectionAccountPolicy } from '../src/config/types.ts';
import type { ManagementMcpConnection } from '../src/management/agent-connections.ts';
import type { WorkspaceManagementToolResult } from '../src/management/tool-adapter.ts';
import type { ManagementApplyResult, SaveConnectionKeyResult, TryConnectionResult } from '../src/management/types.ts';
import { AGENT_ID, createDoorFixture, TARGET_ORIGIN, withTargetNetwork, type DoorFixture } from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget, memoryTargetState } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';

const NAME = 'Tracker';
const TOOLS = ['gauntlet_read', 'gauntlet_write'];

interface Sent {
  path: string;
  authorization: string | undefined;
  apiKey: string | undefined;
}

let fixtures = 0;

/**
 * A fresh workspace and gauntlet target; `sent` records every request the
 * target answered, and `onRequest`, when a test sets it, runs before each.
 */
async function run(
  body: (f: DoorFixture, sent: Sent[], hooks: { onRequest?: () => Promise<void> }) => Promise<void>,
): Promise<void> {
  const target = createGauntletTarget(memoryTargetState());
  const sent: Sent[] = [];
  const hooks: { onRequest?: () => Promise<void> } = {};
  const recording = {
    ...target,
    app: {
      fetch: async (request: Request) => {
        await hooks.onRequest?.();
        sent.push({
          path: new URL(request.url).pathname,
          authorization: request.headers.get('authorization') ?? undefined,
          apiKey: request.headers.get('x-api-key') ?? undefined,
        });
        return target.app.fetch(request);
      },
    },
  } as unknown as typeof target;
  const f = await createDoorFixture(`slack-mcp-keys-${fixtures += 1}`);
  try {
    await withTargetNetwork(recording, () => body(f, sent, hooks));
  } finally {
    target.closeStreams();
    f.close();
  }
}

function server(path: string, extra: Partial<ManagementMcpConnection> = {}): ManagementMcpConnection {
  return {
    id: 'tracker', displayName: NAME, url: TARGET_ORIGIN + path, transport: 'streamable-http',
    authMode: 'bearer', headerNames: [], enabled: true, allowedTools: [], ...extra,
  };
}

/** The Agent gets the server from a Slack message that typed its URL, which applies at once. */
async function connect(f: DoorFixture, path: string, message: string, extra: Partial<ManagementMcpConnection> = {}) {
  const agent = await f.config.getAgent(AGENT_ID);
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `connect-${agent.revision}`,
    operations: [{
      itemId: 'connect', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
      patch: { mcpServers: [server(path, extra)] },
    }],
  } as never, message);
  assert.equal(result.ok, true, JSON.stringify(result));
  const outcome = (result as { result: ManagementApplyResult }).result.outcomes[0];
  assert.equal(outcome?.disposition, 'applied', JSON.stringify(outcome));
}

async function account(f: DoorFixture) {
  const found = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === NAME);
  assert.ok(found, `${NAME} exists`);
  return { ...found, key: await resolveConnectionAccountSecret(found, undefined, f.settings) };
}

function ok<T>(response: WorkspaceManagementToolResult): T {
  assert.equal(response.ok, true, JSON.stringify(response));
  return (response as { result: T }).result;
}

function refused(response: WorkspaceManagementToolResult): { code: string; message: string } {
  assert.equal(response.ok, false, JSON.stringify(response));
  return (response as { error: { code: string; message: string } }).error;
}

const tryKey = (f: DoorFixture, args: Record<string, unknown>, message: string) =>
  f.slackTool('try_connection', { connectionId: 'tracker', turnTriesLeft: 7, ...args } as never, message);
const saveKey = (f: DoorFixture, args: Record<string, unknown>, message: string) =>
  f.slackTool('save_connection_key', { connectionId: 'tracker', ...args } as never, message);

test('a key pasted with an MCP server\'s URL is tried, saved and its tools listed in one turn, sent only to that server', async () => {
  await run(async (f, sent) => {
    const message = `connect our ${NAME} MCP server at ${TARGET_ORIGIN}/mcp/bearer, the token is ${GAUNTLET.key}`;
    await connect(f, '/mcp/bearer', message);

    const tried = ok<TryConnectionResult>(await tryKey(f, { key: GAUNTLET.key }, message));
    assert.deepEqual(tried, { check: { kind: 'ok', tools: TOOLS, toolsTotal: 2 }, triesLeft: 7 });
    assert.equal((await account(f)).lifecycle, 'pending', 'a try saves nothing');
    assert.equal((await account(f)).key, undefined);
    const pending = (await account(f)).policy;
    assert.equal(pending.kind === 'mcp' ? pending.toolsListed : undefined, undefined, 'nor records its listing');

    const before = Date.now();
    const saved = ok<SaveConnectionKeyResult>(await saveKey(f, { key: GAUNTLET.key }, message));
    assert.deepEqual(saved.check, { kind: 'ok', tools: TOOLS, toolsTotal: 2 });
    assert.deepEqual(saved.connection.sendsKeyTo, [`${TARGET_ORIGIN}/mcp/bearer`]);
    assert.equal(saved.connection.allowedMethods, undefined);
    assert.match(saved.instruction, /check\.tools/);
    assert.match(saved.instruction, /rotate/, 'a key pasted in chat should be rotated');
    assert.doesNotMatch(JSON.stringify(saved), new RegExp(GAUNTLET.key), 'the result never carries the key');

    const after = await account(f);
    assert.equal(after.lifecycle, 'ready');
    assert.equal(after.key, GAUNTLET.key);
    const policy = after.policy as Extract<ConnectionAccountPolicy, { kind: 'mcp' }>;
    assert.deepEqual(policy.discoveredTools.map(({ name }) => name), TOOLS);
    assert.deepEqual(policy.allowedTools, TOOLS);
    const { at, ...listed } = policy.toolsListed ?? { at: 0 };
    assert.ok(at >= before && at <= Date.now(), 'the save records when it listed the tools');
    assert.deepEqual(listed, { total: 2 }, 'the whole server was listed');

    assert.ok(sent.length > 0);
    for (const request of sent) {
      assert.equal(request.path, '/mcp/bearer', 'the key goes only to the server\'s own URL');
      assert.equal(request.authorization, `Bearer ${GAUNTLET.key}`, 'in the connection\'s own header');
    }
  });
});

test('a key for a server that takes it in a named header goes in that header', async () => {
  await run(async (f, sent) => {
    // A header other than Authorization is a connection the person approves; the MCP door applies it at once.
    const agent = await f.config.getAgent(AGENT_ID);
    const applied = await f.service.applyWorkspaceChanges({
      context: {
        userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
        origin: { kind: 'mcp', clientId: 'slack-mcp-keys' },
      },
      idempotencyKey: 'header-server',
      operations: [{
        itemId: 'connect', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
        patch: { mcpServers: [server('/mcp/x-api-key', { authMode: 'none', headerNames: ['x-api-key'] })] },
      }],
    });
    assert.ok('outcomes' in applied, JSON.stringify(applied));
    assert.equal(applied.outcomes[0]?.disposition, 'applied', JSON.stringify(applied.outcomes[0]));
    const message = `the ${NAME} server at ${TARGET_ORIGIN}/mcp/x-api-key takes ${GAUNTLET.key} in x-api-key`;
    assert.deepEqual(ok<SaveConnectionKeyResult>(await saveKey(f, { key: GAUNTLET.key }, message)).check,
      { kind: 'ok', tools: TOOLS, toolsTotal: 2 });
    assert.equal((await account(f)).lifecycle, 'ready');
    assert.ok(sent.every((request) => request.apiKey === GAUNTLET.key && request.authorization === undefined));
  });
});

test('a wrong key gets the reason, saves nothing, and offers the Add key form', async () => {
  await run(async (f) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/bearer with ${GAUNTLET.revokedKey}`;
    await connect(f, '/mcp/bearer', message);
    const tried = ok<TryConnectionResult>(await tryKey(f, { key: GAUNTLET.revokedKey }, message));
    assert.equal(tried.check.kind, 'key_rejected');
    assert.equal('reason' in tried.check && tried.check.reason?.code, 'key_rejected');

    const error = refused(await saveKey(f, { key: GAUNTLET.revokedKey }, message));
    assert.equal(error.code, 'key_rejected');
    assert.match(error.message, /^Nothing was saved\. \S+ answered HTTP 401\. \S+ rejected this key\. Next step: /);
    assert.match(error.message, /Add key button|setup link/, 'the person gets a private way to add a working key');
    assert.doesNotMatch(error.message, new RegExp(GAUNTLET.revokedKey));
    const after = await account(f);
    assert.equal(after.lifecycle, 'pending');
    assert.equal(after.key, undefined, 'a key pasted in chat is saved only once it works');
  });
});

test('a server that wants a sign-in says so, with no key form, and saves nothing', async () => {
  await run(async (f) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/oauth-dcr with ${GAUNTLET.revokedKey}`;
    await connect(f, '/mcp/oauth-dcr', message);
    const error = refused(await saveKey(f, { key: GAUNTLET.revokedKey }, message));
    assert.match(error.message, /asked for a sign-in and didn't accept this key/);
    assert.match(error.message, /Next step: .*sign in with OAuth/);
    assert.doesNotMatch(error.message, /Add key button|Setup link/, 'another key would not help');
    assert.equal((await account(f)).key, undefined);
  });
});

test('a replacement key the server refuses keeps the working key and says why; a working one replaces it with the key alone', async () => {
  await run(async (f) => {
    const first = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/revocable with ${GAUNTLET.key}`;
    await connect(f, '/mcp/revocable', first);
    ok(await saveKey(f, { key: GAUNTLET.key }, first));

    const limited = refused(await saveKey(f, { key: GAUNTLET.limitedKey }, `new token: ${GAUNTLET.limitedKey}`));
    assert.match(limited.message, /^Nothing was saved: the connection keeps its current key\./);
    assert.match(limited.message, /missing a permission: tools:read/);
    assert.match(limited.message, /Replace key button|setup link/);
    assert.equal((await account(f)).key, GAUNTLET.key);
    assert.equal((await account(f)).lifecycle, 'ready');

    ok(await saveKey(f, { key: GAUNTLET.rotatedKey }, `I rotated it, the new one is ${GAUNTLET.rotatedKey}`));
    assert.equal((await account(f)).key, GAUNTLET.rotatedKey);
  });
});

test('a server that lists its tools for any key never lets a pasted key replace the working one', async () => {
  await run(async (f) => {
    const first = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/open with ${GAUNTLET.key}`;
    await connect(f, '/mcp/open', first);
    ok(await saveKey(f, { key: GAUNTLET.key }, first));
    const error = refused(await saveKey(f, { key: GAUNTLET.rotatedKey }, `new key ${GAUNTLET.rotatedKey}`));
    assert.match(error.message, /lists its tools for any key/);
    assert.equal((await account(f)).key, GAUNTLET.key);
  });
});

test('an MCP connection takes no path or draft, and is refused before anything is sent', async () => {
  await run(async (f, sent) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/bearer with ${GAUNTLET.key}`;
    await connect(f, '/mcp/bearer', message);
    const before = sent.length;
    assert.match(refused(await saveKey(f, { key: GAUNTLET.key, path: '/mcp/bearer' }, message)).message,
      /path applies only to API connections/);
    assert.match(refused(await tryKey(f, { key: GAUNTLET.key, path: '/mcp/bearer' }, message)).message,
      /path applies only to API connections/);
    assert.match(refused(await tryKey(f, {
      key: GAUNTLET.key,
      draft: { allowedHosts: [new URL(TARGET_ORIGIN).host], pathPrefixes: ['/mcp'], headerName: 'x-api-key' },
    }, message)).message, /a draft applies only to API connections/);
    assert.equal(sent.length, before);
  });
});

test('an MCP key needs its server\'s URL typed beside it while the server waits for its first key', async () => {
  await run(async (f, sent) => {
    await connect(f, '/mcp/bearer', `connect ${NAME} at ${TARGET_ORIGIN}/mcp/bearer`);
    const before = sent.length;
    assert.match(refused(await saveKey(f, { key: GAUNTLET.key }, `the token is ${GAUNTLET.key}`)).message,
      /did not type in the same message as the key/);
    assert.match(refused(await saveKey(f, { key: GAUNTLET.key }, `connect ${NAME} at ${TARGET_ORIGIN}/mcp/bearer`)).message,
      /takes only a key the requester typed/);
    assert.equal(sent.length, before, 'nothing reaches the server');
  });
});

test('a key saved but not in use is checked again without retyping it', async () => {
  await run(async (f) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/revocable`;
    await connect(f, '/mcp/revocable', message);
    // The Add key form saved the key unused because the server refused it then.
    const pending = await account(f);
    await f.config.putConnectionAccount({
      ...pending,
      policy: { ...pending.policy, pendingKey: { code: 'server_error', summary: 'The server had an error.', checkedAt: 1 } },
    } as never, pending.revision, 'system');
    const { connectionAccountSecretSettingKey } = await import('../src/config/connector-secrets.ts');
    await f.settings.setSetting(connectionAccountSecretSettingKey(pending.secretRefId), GAUNTLET.key);

    const saved = ok<SaveConnectionKeyResult>(await saveKey(f, {}, 'check the key again'));
    assert.deepEqual(saved.check, { kind: 'ok', tools: TOOLS, toolsTotal: 2 });
    assert.doesNotMatch(saved.instruction, /rotate/, 'nothing was pasted');
    const after = await account(f);
    assert.equal(after.lifecycle, 'ready');
    assert.equal(after.key, GAUNTLET.key);
    assert.equal((after.policy as { pendingKey?: unknown }).pendingKey, undefined);

    assert.match(refused(await saveKey(f, {}, 'check it again')).message, /no saved key waiting to be used/);
  });
});

test('a key saved but not in use that still fails changes nothing and says why', async () => {
  await run(async (f) => {
    await connect(f, '/mcp/revocable', `connect ${NAME} at ${TARGET_ORIGIN}/mcp/revocable`);
    const pending = await account(f);
    await f.config.putConnectionAccount({
      ...pending,
      policy: { ...pending.policy, pendingKey: { code: 'not_permitted', summary: 'Refused.', checkedAt: 1 } },
    } as never, pending.revision, 'system');
    const { connectionAccountSecretSettingKey } = await import('../src/config/connector-secrets.ts');
    await f.settings.setSetting(connectionAccountSecretSettingKey(pending.secretRefId), GAUNTLET.limitedKey);
    const error = refused(await saveKey(f, {}, 'check the key again'));
    assert.match(error.message, /^Nothing changed: Chickpea checked the saved key again, and it still isn't in use\./);
    assert.match(error.message, /missing a permission: tools:read/);
    assert.equal((await account(f)).lifecycle, 'pending');
  });
});

test('one pasted key fills one connection, across API and MCP connections', async () => {
  await run(async (f) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/bearer with ${GAUNTLET.key}`;
    await connect(f, '/mcp/bearer', message);
    ok(await saveKey(f, { key: GAUNTLET.key }, message));
    const agent = await f.config.getAgent(AGENT_ID);
    const second = `and ${NAME} two at ${TARGET_ORIGIN}/mcp/revocable with ${GAUNTLET.key}`;
    const result = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'second',
      operations: [{
        itemId: 'connect', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
        patch: {
          mcpServers: [
            ...(await f.service.inspectWorkspace(f.slackContext('-'))).agents.find(({ id }) => id === AGENT_ID)!.mcpServers,
            server('/mcp/revocable', { id: 'tracker_two', displayName: `${NAME} two` }),
          ],
        },
      }],
    } as never, second);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(refused(await saveKey(f, { connectionId: 'tracker_two', key: GAUNTLET.key }, second)).message,
      /already saved on another of this Agent's connections/);
  });
});

test('the Replace key form on an MCP server that refuses the new key says why and keeps the current key', async () => {
  await run(async (f) => {
    const first = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/revocable with ${GAUNTLET.key}`;
    await connect(f, '/mcp/revocable', first);
    ok(await saveKey(f, { key: GAUNTLET.key }, first));
    const setup = ok<ManagementApplyResult>(await f.slackTool('apply_workspace_changes', {
      idempotencyKey: 'replace',
      operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: 'tracker' } }],
    } as never, 'I have a new key for it')).outcomes[0];
    assert.ok(setup?.setupOperationId, JSON.stringify(setup));

    const outcome = await f.slackFormKey(setup.setupOperationId, GAUNTLET.limitedKey);
    assert.equal(outcome.kind, 'rejected', JSON.stringify(outcome));
    assert.ok(outcome.kind === 'rejected');
    assert.equal(outcome.kept, true);
    assert.equal(outcome.reason.code, 'not_permitted');
    assert.equal(outcome.reason.summary, `${new URL(TARGET_ORIGIN).host} refused this key's request. The key may be missing a permission.`,
      'a typed key\'s reason names no scope the server sent');
    assert.doesNotMatch(JSON.stringify(outcome.reason), /tools:read/);
    assert.equal((await account(f)).key, GAUNTLET.key, 'the current key stays');
    assert.equal((await account(f)).lifecycle, 'ready');
  });
});

test('a ready MCP connection is tried with its saved key, and a server URL typed with its query is admitted', async () => {
  await run(async (f) => {
    const url = `${TARGET_ORIGIN}/mcp/bearer?team=alpha`;
    const message = `connect ${NAME} at ${url} with ${GAUNTLET.key}`;
    await connect(f, '/mcp/bearer?team=alpha', message);
    const saved = ok<SaveConnectionKeyResult>(await saveKey(f, { key: GAUNTLET.key }, message));
    assert.deepEqual(saved.connection.sendsKeyTo, [`${TARGET_ORIGIN}/mcp/bearer`], 'the query is never shown');
    assert.deepEqual(ok<TryConnectionResult>(await tryKey(f, {}, 'is it still working?')).check,
      { kind: 'ok', tools: TOOLS, toolsTotal: 2 });
  });
});

test('an MCP refusal never offers the approval window, which admits API keys only', async () => {
  await run(async (f) => {
    await connect(f, '/mcp/bearer', `connect ${NAME} at ${TARGET_ORIGIN}/mcp/bearer`);
    for (const response of [
      await saveKey(f, { key: GAUNTLET.key }, 'no key in this message'),
      await tryKey(f, { key: GAUNTLET.key }, 'no key in this message'),
    ]) {
      const { message } = refused(response);
      assert.match(message, /takes only a key the requester typed in their own current message to this Agent\./);
      assert.doesNotMatch(message, /approved this connection|proposed it/);
    }
    assert.match(refused(await tryKey(f, { key: GAUNTLET.key }, `the token is ${GAUNTLET.key}`)).message,
      /^Nothing was sent: the key would go to .*Ask for the key with request_setup instead/);
  });
});

test('an edit that lands while an MCP key is checked says the connection changed, and saves nothing', async () => {
  await run(async (f, _sent, hooks) => {
    const message = `connect ${NAME} at ${TARGET_ORIGIN}/mcp/bearer with ${GAUNTLET.key}`;
    await connect(f, '/mcp/bearer', message);
    let edited = false;
    hooks.onRequest = async () => {
      if (edited) return;
      edited = true;
      const current = await account(f);
      const { key: _key, ...stored } = current;
      await f.config.putConnectionAccount({ ...stored, label: `${NAME} renamed` }, current.revision, 'system');
    };
    assert.match(refused(await saveKey(f, { key: GAUNTLET.key }, message)).message, /^The connection changed while the key was being saved/);
    const after = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === `${NAME} renamed`)!;
    assert.equal(after.lifecycle, 'pending');
    assert.equal(await resolveConnectionAccountSecret(after, undefined, f.settings), undefined);
  });
});
