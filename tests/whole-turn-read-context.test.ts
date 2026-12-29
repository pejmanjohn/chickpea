import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveConnectionAccountSecret } from '../src/config/connector-secrets.ts';
import {
  configureInstallationAdmission, INSTALLATION_ADMISSION_TTL_MS, InstallationNotAdmittedError,
  resetInstallationAdmissionForTests,
} from '../src/config/installation-admission.ts';
import { InstallationContextError, installationOwnershipOf, installationObjectName } from '../src/config/installation-scope.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import { resolveRuntimePlanMcpConnections } from '../src/config/profile-mcp.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { localGatewayAppStores, localSettingsPort } from '../src/state/tag-state-stores.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { hostedInstallation, type HostedInstallation } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { AGENT, MCP_ACCOUNT, MCP_TOOLS, MCP_URL, SLACK_USER, WORKSPACE } from './helpers/test-run-lane.ts';

type Scope = { env: PlatformEnv; installation: NonNullable<ReturnType<typeof installationOwnershipOf>> };

function pair() {
  const names = new Map<string, HostedInstallation>();
  const ring = generateCredentialKeyring('fixture');
  const platform = {
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId,
    CHICKPEA_CREDENTIAL_KEY_FIXTURE: ring.keys.fixture,
    CHICKPEA_TENANCY: 'installation',
    TAG_STATE: {
      getByName(name: string) {
        const { identity, config, settings } = names.get(name)!.stores;
        return {
          settingGet: async (key: string) => ({ ok: true, value: settings.getSetting(key) ?? null }),
          encryptedCredentialGet: async (key: string) =>
            ({ ok: true, value: settings.getEncryptedCredentialRevision(key) ?? null }),
          identityExecute: async (request: Parameters<typeof identity.execute>[0]) =>
            ({ ok: true, value: identity.execute(request) }),
          configListConnectionAccounts: async (id: string) => ({ ok: true, value: config.listConnectionAccounts(id) }),
          configListAgentConnectionBindings: async (id: string) => ({ ok: true, value: config.listAgentConnectionBindings(id) }),
        };
      },
    },
  };
  function make(id: string) {
    const instance = hostedInstallation(id, platform);
    names.set(installationObjectName(instance.env, 'singleton'), instance);
    return instance;
  }
  return { a: make('installation_a'), b: make('installation_b'), platform };
}

async function seed(installation: HostedInstallation, key?: string) {
  const { stores, organizationId } = installation;
  const owner = await createSlackOwner(localGatewayAppStores(stores).identity, {
    teamId: WORKSPACE, userId: SLACK_USER, organizationId,
  });
  const actorMembershipId = owner.membership.id;
  const { config } = stores;
  config.createAgent(AGENT);
  config.putConnectionAccount({
    id: MCP_ACCOUNT, providerId: 'orders-mcp', label: 'Orders', workspaceId: WORKSPACE,
    createdByMembershipId: actorMembershipId, ownerKind: 'team', lifecycle: 'ready', secretRefId: 'fixture_orders',
    policy: {
      kind: 'mcp', url: MCP_URL, transport: 'streamable-http', authMode: key ? 'bearer' : 'none', headerNames: [],
      discoveredTools: [{ name: MCP_TOOLS.read }], allowedTools: [MCP_TOOLS.read],
      toolPolicies: { [MCP_TOOLS.read]: { effect: 'read' } },
    },
  }, 0);
  config.putAgentConnectionBinding({
    agentId: AGENT.id, connectionAccountId: MCP_ACCOUNT, providerId: 'orders-mcp', enabled: true, allowedCapabilities: [],
  });
  if (key) await saveConnectionAccountSecret('fixture_orders', key, installation.env, localSettingsPort(stores));
  return { actorMembershipId, workspaceId: WORKSPACE };
}

// Use real policy and credential custody with simulated Worker RPC and an intercepted transport.
function orders(actor: Awaited<ReturnType<typeof seed>>, scope: Scope, sent: string[], authorize = async () => {},
  expectedKey?: () => string) {
  let screened = false;
  const [definition] = resolveRuntimePlanMcpConnections(AGENT.id, [{
    id: MCP_ACCOUNT, url: MCP_URL, transport: 'streamable-http', authMode: expectedKey ? 'bearer' : 'none', headerNames: [],
    readOnlyTools: [MCP_TOOLS.read], allowedTools: [MCP_TOOLS.read], optional: false,
  }], undefined, actor, {
    readsOnly: true,
    privateRead: {
      context: scope, authorize,
      async screen({ headers }) {
        assert(expectedKey);
        assert.deepEqual(headers, { Authorization: 'Bearer ' + expectedKey() });
        screened = true;
      },
    },
    createGuardedFetch: options => createMcpGuardedFetch({
      ...options,
      fetch: async input => {
        const request = new Request(input);
        assert.equal(request.url, MCP_URL);
        assert.equal(screened, !!expectedKey);
        screened = false;
        assert.equal(request.headers.get('authorization'), expectedKey ? 'Bearer ' + expectedKey() : null);
        const rpc = await request.json() as { params: { name: string } };
        sent.push(rpc.params.name);
        return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Tuesday' }] } });
      },
    }),
  });
  assert(definition?.fetch && !definition.auth);
  return async (name: string = MCP_TOOLS.read) => {
    const response = await definition.fetch!(MCP_URL, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer untrusted' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { order: '43' } } }),
    });
    return JSON.parse(await response.text()).result.content[0].text;
  };
}

test('the private read uses only the admitted installation and its current account without a Flue request', async t => {
  const { a, b } = pair();
  t.after(() => { a.storage.database.close(); b.storage.database.close(); });
  configureInstallationAdmission(async () => 'admitted');
  t.after(() => configureInstallationAdmission(undefined));
  const sent: string[] = [];
  await withCloudflareUserAgent(async () => {
    const actor = await seed(a);
    const other = await seed(b);
    const first = { env: a.env, installation: installationOwnershipOf(a.env)! };
    const second = { env: b.env, installation: installationOwnershipOf(b.env)! };
    const read = orders(actor, first, sent);
    const otherRead = orders(other, second, sent);
    assert.equal(await read(), 'Tuesday');
    assert.equal(await otherRead(), 'Tuesday');
    assert.deepEqual(sent, [MCP_TOOLS.read, MCP_TOOLS.read]);
    Object.assign(first, second);
    assert.equal(await read(), 'Tuesday');
    const account = a.stores.config.listConnectionAccounts(WORKSPACE).find(x => x.id === MCP_ACCOUNT)!;
    a.stores.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision);
    await assert.rejects(read());
    assert.equal(await otherRead(), 'Tuesday');
    assert.deepEqual(sent, Array(4).fill(MCP_TOOLS.read));
    await assert.rejects(otherRead(MCP_TOOLS.write));
    await assert.rejects(orders({ ...other, actorMembershipId: 'unknown' }, second, sent)());
    await assert.rejects(orders(other, second, sent, async () => { throw new Error('owner revoked'); })());
    assert.equal(sent.length, 4);
  });
});

test('a hosted read screens and sends only its installation’s current bearer and stops on suspension', async t => {
  const { a, b } = pair();
  t.after(() => { a.storage.database.close(); b.storage.database.close(); });
  let now = Date.now();
  let suspended = false;
  resetInstallationAdmissionForTests({ now: () => now });
  t.after(() => resetInstallationAdmissionForTests());
  configureInstallationAdmission(async id => suspended && id === a.installationId ? 'refused' : 'admitted');
  const sent: string[] = [];
  const outside = await withCloudflareUserAgent(async () => {
    let key = 'fixture-only-orders-first';
    const otherKey = 'fixture-only-orders-second';
    const read = orders(await seed(a, key), { env: a.env, installation: installationOwnershipOf(a.env)! },
      sent, undefined, () => key);
    const otherRead = orders(await seed(b, otherKey), { env: b.env, installation: installationOwnershipOf(b.env)! },
      sent, undefined, () => otherKey);
    assert.equal(await read(), 'Tuesday');
    assert.equal(await otherRead(), 'Tuesday');
    key = 'fixture-only-orders-rotated';
    await saveConnectionAccountSecret('fixture_orders', key, a.env, localSettingsPort(a.stores));
    assert.equal(await read(), 'Tuesday');
    suspended = true;
    now += INSTALLATION_ADMISSION_TTL_MS;
    // A refused lookup must stop before even screening the saved bearer.
    key = 'never-screen-this-credential';
    await assert.rejects(read(), InstallationNotAdmittedError);
    assert.equal(await otherRead(), 'Tuesday');
    configureInstallationAdmission(undefined);
    await assert.rejects(read(), InstallationNotAdmittedError);
    assert.equal(sent.length, 4);
    return otherRead;
  });
  await assert.rejects(outside(), InstallationContextError);
});

test('a private hosted read cannot use missing, unscoped, mismatched, malformed or Node bindings', async t => {
  const { a, b, platform } = pair();
  t.after(() => { a.storage.database.close(); b.storage.database.close(); });
  const actor = { workspaceId: WORKSPACE, actorMembershipId: 'actor' };
  const installation = installationOwnershipOf(a.env)!;
  const refuses = (scope: unknown, code: InstallationContextError['code']) =>
    assert.throws(() => orders(actor, scope as Scope, []),
      error => error instanceof InstallationContextError && error.code === code);
  refuses({ env: a.env, installation }, 'installation_context_missing');
  await withCloudflareUserAgent(async () => {
    refuses(undefined, 'installation_context_missing');
    refuses({}, 'installation_context_missing');
    refuses({ env: {} }, 'installation_context_invalid');
    refuses({ env: {}, installation }, 'installation_context_mismatch');
    refuses({ env: platform, installation }, 'installation_context_missing');
    refuses({ env: b.env, installation }, 'installation_context_mismatch');
    refuses({ env: a.env, installation: { ...installation, version: 2 } }, 'installation_context_invalid');
  });
});
