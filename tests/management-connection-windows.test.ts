import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';

import type { BetterAuthDatabaseBackend } from '../src/auth/better-auth-backend.ts';
import { withBetterAuthBackend } from '../src/auth/better-auth-environment.ts';
import { AuthRateLimiter } from '../src/auth/rate-limit.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import type { ConnectionInspection } from '../src/connections/inspect.ts';
import { createLiveWorkspaceManagementService } from '../src/management/live-service.ts';
import { MEMBER_CONNECTION_TRIES, WORKSPACE_CONNECTION_INSPECTIONS } from '../src/management/service.ts';
import {
  invokeWorkspaceManagementTool,
  type WorkspaceManagementToolResult,
} from '../src/management/tool-adapter.ts';
import type { ManagementActorContext } from '../src/management/types.ts';
import { useDeploymentKeyring } from './helpers/deployment-keyring.ts';
import { withEnv } from './helpers/env.ts';
import {
  createFixtureAgent,
  createManagementAdapterFixture,
  ownerMcpContext,
  ownerSlackDmContext,
  type ManagementAdapterFixture,
} from './helpers/management-adapter-fixture.ts';

/**
 * The live service's connection windows (takeFromWindow) on each kind of
 * installation, with only the network stubbed: inspect_connection's looks per
 * workspace and try_connection's tries per member, kept in the installation's
 * identity store.
 */

const AUTH_SECRET = randomBytes(32).toString('base64url');
const URL_TO_INSPECT = 'https://mcp.windows.example/mcp';
const AGENT_ID = 'agent_windows';
const NOW = Date.UTC(2026, 11, 1, 12, 3);
/** Hosted Chickpea Cloud's Worker: many installations, and the Worker's secret in every isolate's env. */
const HOSTED_WORKER = { CHICKPEA_TENANCY: 'installation', CHICKPEA_AUTH_SECRET: AUTH_SECRET };
/**
 * A Slack turn's tools on hosted run in the installation's state Durable
 * Object (TagStateStore.workspaceManagementInvoke). Its env is scoped to the
 * installation and carries no request's Better Auth database.
 */
const HOSTED_STATE_OBJECT = scopeInstallationEnv(HOSTED_WORKER, { installationId: 'inst_windows' }) as PlatformEnv;
/** A management MCP request on hosted: the host attaches that request's Better Auth database. */
const HOSTED_MCP_REQUEST = withBetterAuthBackend(
  HOSTED_STATE_OBJECT,
  { database: {} } as unknown as BetterAuthDatabaseBackend,
);
/** One installation on its own Worker or Node process. */
const SELF_HOSTED = { CHICKPEA_AUTH_SECRET: AUTH_SECRET } as PlatformEnv;
/** Nothing from the test process's environment stands in for the deployment's. */
const PROCESS_ENV = {
  CHICKPEA_TENANCY: undefined,
  CHICKPEA_AUTH_SECRET: undefined,
  CHICKPEA_AUTH_DB_PATH: ':memory:',
  SLACK_STATE_DB_PATH: ':memory:',
};
const UNAVAILABLE = /Inspecting a connection is unavailable|Trying a connection is unavailable/;

async function harness(t: TestContext, suffix: string) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const inspected: string[] = [];
  const tried: string[] = [];
  const keyring = useDeploymentKeyring(t);
  const f = await createManagementAdapterFixture(suffix);
  t.after(() => f.close());
  // Signed in through Better Auth, as every installation with an Owner is, hosted or not.
  const control = await f.identity.getAuthControl();
  assert.ok(control?.authMode === 'slack_active' && control.betterAuthOrganizationId);
  await f.identity.updateAuthControl({ expectedRevision: control.revision, canonicalAdminOrigin: 'https://chickpea.example.test' });
  await createFixtureAgent(f, AGENT_ID);
  /** The service each door builds (createLiveWorkspaceManagementService), on `env`. */
  const live = (env: PlatformEnv) => createLiveWorkspaceManagementService(env, {
    identity: f.identity,
    settings: f.settings,
    slackCredentials: { state: f.identity, keyring },
    overrides: {
      identity: f.identity,
      config: f.config,
      management: f.management,
      memory: f.memory,
      routines: f.routines,
      setupBaseUrl: 'https://chickpea.example.test',
      inspectConnection: async ({ url }) => {
        inspected.push(url);
        return { url, kind: 'mcp' } as unknown as ConnectionInspection;
      },
      tryConnection: async (input) => {
        tried.push(input.kind ?? 'api');
        return { kind: 'ok', url: 'https://api.windows.example/v1/items', status: 200 };
      },
    },
  });
  const call = (
    env: PlatformEnv,
    context: ManagementActorContext,
    name: 'inspect_connection' | 'try_connection',
    args: Record<string, unknown>,
  ): Promise<WorkspaceManagementToolResult> => invokeWorkspaceManagementTool(
    { service: live(env), resolveContext: async () => context },
    name,
    args as never,
  );
  return {
    f,
    inspected,
    tried,
    look: (env: PlatformEnv, context: ManagementActorContext) =>
      call(env, context, 'inspect_connection', { url: URL_TO_INSPECT }),
    /** A try from a door that takes from the member's window, as MCP did before 5.0. */
    tryKey: (env: PlatformEnv) => call(env, ownerMcpContext(f), 'try_connection', {
      agentId: AGENT_ID,
      draft: { allowedHosts: ['api.windows.example'], pathPrefixes: ['/v1'], headerName: 'X-Api-Key' },
      key: ['wk', 'test', 'synthetic'].join('_'),
      path: '/v1/items',
    }),
  };
}

function ok(result: WorkspaceManagementToolResult): void {
  assert.equal(result.ok, true, JSON.stringify(result));
}

function refusal(result: WorkspaceManagementToolResult): string {
  assert.equal(result.ok, false, JSON.stringify(result));
  return (result as Extract<WorkspaceManagementToolResult, { ok: false }>).error.message;
}

function mcpContext(f: ManagementAdapterFixture): ManagementActorContext {
  return ownerMcpContext(f, 'windows-test');
}

test('hosted: a Slack turn inspects from the state object, which has the secret but no auth database', async (t) => {
  await withEnv(PROCESS_ENV, async () => {
    const h = await harness(t, 'hosted-slack-look');
    // An MCP request carries its request's auth database.
    ok(await h.look(HOSTED_MCP_REQUEST, mcpContext(h.f)));
    // The state object has none, and the same look works there too.
    ok(await h.look(HOSTED_STATE_OBJECT, ownerSlackDmContext(h.f)));
    assert.deepEqual(h.inspected, [URL_TO_INSPECT, URL_TO_INSPECT]);
  });
});

test('hosted: Slack turns and MCP requests take from one workspace window, and a spent one still refuses', async (t) => {
  await withEnv(PROCESS_ENV, async () => {
    const h = await harness(t, 'hosted-shared-window');
    for (let look = 0; look < WORKSPACE_CONNECTION_INSPECTIONS.looks; look += 1) {
      ok(await (look % 2 === 0
        ? h.look(HOSTED_STATE_OBJECT, ownerSlackDmContext(h.f))
        : h.look(HOSTED_MCP_REQUEST, mcpContext(h.f))));
    }
    for (const [env, context] of [
      [HOSTED_STATE_OBJECT, ownerSlackDmContext(h.f)],
      [HOSTED_MCP_REQUEST, mcpContext(h.f)],
    ] as const) {
      assert.match(
        refusal(await h.look(env, context)),
        /^Nothing was sent: this workspace used all 30 inspect_connection looks for the last 10 minutes\./,
      );
    }
    assert.equal(h.inspected.length, WORKSPACE_CONNECTION_INSPECTIONS.looks, 'a refused look sends nothing');
    // The next window opens again.
    t.mock.timers.tick(WORKSPACE_CONNECTION_INSPECTIONS.windowMs);
    ok(await h.look(HOSTED_STATE_OBJECT, ownerSlackDmContext(h.f)));
  });
});

test('hosted: a member\'s try window counts and refuses as it does self-hosted', async (t) => {
  await withEnv(PROCESS_ENV, async () => {
    const h = await harness(t, 'hosted-member-tries');
    for (let attempt = 0; attempt < MEMBER_CONNECTION_TRIES.tries; attempt += 1) {
      ok(await h.tryKey(HOSTED_STATE_OBJECT));
    }
    assert.match(
      refusal(await h.tryKey(HOSTED_STATE_OBJECT)),
      /^Nothing was sent: this person used all 30 try_connection tries for the last 10 minutes\./,
    );
    assert.equal(h.tried.length, MEMBER_CONNECTION_TRIES.tries, 'a refused try sends nothing');
  });
});

test('self-hosted: the windows keep the keys they had, so uses already counted still count', async (t) => {
  await withEnv(PROCESS_ENV, async () => {
    const h = await harness(t, 'self-hosted-continuity');
    // Uses counted before this change: the limiter keyed with the installation's Better Auth secret.
    const before = new AuthRateLimiter(h.f.identity, {
      pepper: AUTH_SECRET,
      perKeyLimit: WORKSPACE_CONNECTION_INSPECTIONS.looks,
      windowMs: WORKSPACE_CONNECTION_INSPECTIONS.windowMs,
      globalLimit: 1_000,
    });
    for (let look = 1; look < WORKSPACE_CONNECTION_INSPECTIONS.looks; look += 1) {
      await before.take('inspect_connection', h.f.owner.membership.organizationId);
    }
    ok(await h.look(SELF_HOSTED, mcpContext(h.f)));
    assert.match(refusal(await h.look(SELF_HOSTED, ownerSlackDmContext(h.f))), /used all 30 inspect_connection looks/);
    assert.deepEqual(h.inspected, [URL_TO_INSPECT]);
  });
});

test('an installation without the auth secret refuses before it counts or sends anything', async (t) => {
  await withEnv(PROCESS_ENV, async () => {
    const h = await harness(t, 'no-secret');
    const { CHICKPEA_AUTH_SECRET: _secret, ...withoutSecret } = HOSTED_WORKER;
    const env = scopeInstallationEnv(withoutSecret, { installationId: 'inst_windows' }) as PlatformEnv;
    assert.match(refusal(await h.look(env, ownerSlackDmContext(h.f))), UNAVAILABLE);
    assert.match(refusal(await h.tryKey(env)), UNAVAILABLE);
    assert.deepEqual([h.inspected, h.tried], [[], []]);
    // Nothing was counted: the secret's return finds the whole window.
    for (let look = 0; look < WORKSPACE_CONNECTION_INSPECTIONS.looks; look += 1) {
      ok(await h.look(HOSTED_STATE_OBJECT, ownerSlackDmContext(h.f)));
    }
  });
});
