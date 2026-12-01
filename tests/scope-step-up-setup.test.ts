import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT_ID, TARGET_ORIGIN, createDoorFixture, withTargetNetwork, type DoorFixture } from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import type { ManagementApplyResult } from '../src/management/types.ts';

/** A Slack turn's request_setup for one MCP connection, as the Agent sends it after a refusal. */
async function requestSetup(f: DoorFixture, target: Record<string, unknown>) {
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `step-up-${crypto.randomUUID()}`,
    operations: [{ itemId: 'setup', kind: 'request_setup', target }],
  } as never, 'sign in again');
  if (!result.ok) return { error: (result as { error: { code: string; message: string } }).error };
  const outcome = (result as { result: ManagementApplyResult }).result.outcomes[0]!;
  const setup = outcome.setupOperationId ? await f.management.getSetup(outcome.setupOperationId) : undefined;
  return { outcome, setup };
}

async function withConnection(
  server: Record<string, unknown>,
  run: (f: DoorFixture, connectionId: string) => Promise<void>,
): Promise<void> {
  const target = createGauntletTarget();
  const f = await createDoorFixture(`step-up-${crypto.randomUUID()}`);
  try {
    await withTargetNetwork(target, async () => {
      const agent = await f.config.getAgent(AGENT_ID);
      const added = await f.slackTool('apply_workspace_changes', {
        idempotencyKey: 'step-up-add',
        operations: [{
          itemId: 'add', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
          patch: { mcpServers: [{ id: 'trackly', displayName: 'Trackly', transport: 'streamable-http', headerNames: [], enabled: true, allowedTools: [], ...server }] },
        }],
      } as never, `connect Trackly at ${String(server.url)}`);
      assert.ok(added.ok, JSON.stringify(added));
      const held = (added as { result: ManagementApplyResult }).result.outcomes
        .find((outcome) => outcome.disposition === 'confirmation_required');
      if (held?.proposalId) await f.slackApprove(held.proposalId);
      const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === 'Trackly');
      assert.ok(account);
      await run(f, account.id);
    });
  } finally {
    target.closeStreams();
    f.close();
  }
}

test('a step-up link asks for the connection\'s scope plus the ones added, and leaves the policy as it was', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    const { outcome, setup } = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal(outcome?.disposition, 'setup_required', JSON.stringify(outcome));
    assert.equal(setup?.action, 'mcp_oauth');
    assert.deepEqual(setup?.scopes, ['notes:read', 'notes:write']);
    const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId);
    assert.equal(account?.policy.kind === 'mcp' ? account.policy.oauthScope : undefined, 'notes:read');

    // Without addScopes the link asks for the connection's own scope, as before.
    const plain = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId });
    assert.deepEqual(plain.setup?.scopes, ['notes:read']);
  });
});

test('a step-up is refused for a key and for scope names a server could not have sent', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    for (const addScopes of [['notes write'], ['say "hi"'], ['a', 'b', 'c', 'd', 'e', 'f']]) {
      const refused = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes });
      const failed = refused.outcome ?? refused.error;
      assert.ok(refused.error || refused.outcome?.disposition === 'failed', JSON.stringify(refused));
      assert.match(JSON.stringify(failed), /scope|invalid/i);
      assert.equal(refused.setup, undefined);
    }
  });
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/bearer`, authMode: 'bearer' }, async (f, connectionId) => {
    const refused = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal(refused.setup, undefined);
    assert.match(JSON.stringify(refused.outcome ?? refused.error), /takes a key, and only a sign-in can add permissions/);
  });
});
