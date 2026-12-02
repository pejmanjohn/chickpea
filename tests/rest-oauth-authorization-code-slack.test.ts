import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AGENT_ID, TARGET_HOST, TARGET_ORIGIN, createDoorFixture, signInWithOAuthApp, useSetupLink, withTargetNetwork, type DoorFixture,
} from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';
import type { ManagementApplyResult } from '../src/management/types.ts';

/**
 * U8-3 from Slack: the Agent adds a custom API a person signs in to, its link
 * takes the app, and the person signs in. Re-signing a working connection
 * starts a new sign-in that replaces the working one outright, so Slack holds
 * it for review, as it does Google's and an MCP server's; a client-credentials
 * secret is checked before it replaces anything, so its link goes out at once.
 */

async function slackApply(f: DoorFixture, operation: Record<string, unknown>, message: string): Promise<ManagementApplyResult> {
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `u83-${crypto.randomUUID()}`,
    operations: [{ itemId: 'one', ...operation }],
  } as never, message);
  assert.ok(result.ok, JSON.stringify(result));
  return (result as { result: ManagementApplyResult }).result;
}

async function addApi(f: DoorFixture, id: string, sign: Record<string, unknown>): Promise<string> {
  const agent = await f.config.getAgent(AGENT_ID);
  const added = await slackApply(f, {
    kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
    patch: {
      apiConnections: [{
        id: id.toLowerCase(), displayName: id, allowedHosts: [TARGET_HOST], pathPrefixes: ['/rest/authcode/v1', '/rest/client-credentials/v1'],
        headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], enabled: true,
        authMode: 'oauth', oauthProvider: 'custom', oauthScopes: [], ...sign,
      }],
    },
  }, `connect the ${id} API at ${TARGET_ORIGIN}`);
  const held = added.outcomes.find((outcome) => outcome.disposition === 'confirmation_required');
  if (held?.proposalId) await f.slackApprove(held.proposalId);
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === id);
  assert.ok(account, `the ${id} connection was added: ${JSON.stringify(added.outcomes)}`);
  return account.id;
}

async function requestSetup(f: DoorFixture, connectionId: string) {
  const applied = await slackApply(f, {
    kind: 'request_setup', target: { kind: 'api_connection', agentId: AGENT_ID, connectionId, path: '/rest/authcode/v1/me' },
  }, 'set it up');
  return applied.outcomes[0]!;
}

test('Slack adds a person\'s sign-in, its link signs in to ready, and a reconnect of the working sign-in is held for review', async () => {
  const target = createGauntletTarget();
  const f = await createDoorFixture(`u83-slack-${crypto.randomUUID()}`);
  try {
    await withTargetNetwork(target, async () => {
      const connectionId = await addApi(f, 'Ledger', {
        oauthGrant: 'authorization_code',
        oauthServer: { authorizationEndpoint: `${TARGET_ORIGIN}/rest/authcode/oauth/authorize`, tokenEndpoint: `${TARGET_ORIGIN}/rest/authcode/oauth/token` },
      });
      const first = await requestSetup(f, connectionId);
      assert.equal(first.disposition, 'setup_required', JSON.stringify(first));
      const signedIn = await signInWithOAuthApp(f, first.setupUrl!, { clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret });
      assert.equal(signedIn.kind, 'connected', signedIn.sentence);
      assert.equal((await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId)?.lifecycle, 'ready');

      const again = await requestSetup(f, connectionId);
      assert.equal(again.setupUrl, undefined, 'no link goes out before the review');
      assert.equal(again.code, 'credential_replacement', JSON.stringify(again));
    });
  } finally {
    target.closeStreams();
    f.close();
  }
});

test('a client-credentials connection\'s link to replace its secret goes out at once: its page checks the new secret first', async () => {
  const target = createGauntletTarget();
  const f = await createDoorFixture(`u83-slack-cc-${crypto.randomUUID()}`);
  try {
    await withTargetNetwork(target, async () => {
      const tokenEndpoint = `${TARGET_ORIGIN}/rest/client-credentials/oauth/token`;
      const connectionId = await addApi(f, 'Machine', { oauthGrant: 'client_credentials', oauthServer: { tokenEndpoint } });
      const first = await requestSetup(f, connectionId);
      const saved = await useSetupLink(f, first.setupUrl!, { clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, tokenEndpoint });
      assert.equal(saved.kind, 'saved', saved.sentence);
      const again = await requestSetup(f, connectionId);
      assert.equal(again.disposition, 'setup_required', JSON.stringify(again));
    });
  } finally {
    target.closeStreams();
    f.close();
  }
});
