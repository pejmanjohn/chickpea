import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installationOwnershipOf, installationObjectName } from '../src/config/installation-scope.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import { resolveRuntimePlanMcpConnections } from '../src/config/profile-mcp.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { hostedInstallation, type HostedInstallation } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { AGENT, MCP_ACCOUNT, MCP_TOOLS, MCP_URL, SLACK_USER, WORKSPACE } from './helpers/test-run-lane.ts';

type Scope = { env: PlatformEnv; installation: NonNullable<ReturnType<typeof installationOwnershipOf>> };

function pair() {
  const names = new Map<string, HostedInstallation>();
  const platform = {
    CHICKPEA_TENANCY: 'installation',
    TAG_STATE: {
      getByName(name: string) {
        const { identity, config } = names.get(name)!.stores;
        return {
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

async function seed(installation: HostedInstallation) {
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
      kind: 'mcp', url: MCP_URL, transport: 'streamable-http', authMode: 'none', headerNames: [],
      discoveredTools: [{ name: MCP_TOOLS.read }], allowedTools: [MCP_TOOLS.read],
      toolPolicies: { [MCP_TOOLS.read]: { effect: 'read' } },
    },
  }, 0);
  config.putAgentConnectionBinding({
    agentId: AGENT.id, connectionAccountId: MCP_ACCOUNT, providerId: 'orders-mcp', enabled: true, allowedCapabilities: [],
  });
  return { actorMembershipId, workspaceId: WORKSPACE };
}

// Exercise the shared definition outside any Flue request. Only the final
// transport is synthetic. The actual policy and installation RPCs run.
function orders(actor: Awaited<ReturnType<typeof seed>>, scope: Scope, sent: string[], authorize = async () => {}) {
  const [definition] = resolveRuntimePlanMcpConnections(AGENT.id, [{
    id: MCP_ACCOUNT, url: MCP_URL, transport: 'streamable-http', authMode: 'none', headerNames: [],
    readOnlyTools: [MCP_TOOLS.read], allowedTools: [MCP_TOOLS.read], optional: false,
  }], undefined, actor, {
    readsOnly: true, privateRead: { hosted: scope, authorize, async screen() { assert.fail('unexpected key'); } },
    createGuardedFetch: options => createMcpGuardedFetch({
      ...options,
      fetch: async input => {
        const request = new Request(input);
        assert.equal(request.url, MCP_URL);
        assert.equal(request.headers.has('authorization'), false);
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
    const account = a.stores.config.listConnectionAccounts(WORKSPACE).find(x => x.id === MCP_ACCOUNT)!;
    a.stores.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision);
    Object.assign(first, second);
    await assert.rejects(read());
    assert.equal(await otherRead(), 'Tuesday');
    assert.deepEqual(sent, [MCP_TOOLS.read, MCP_TOOLS.read, MCP_TOOLS.read]);
    await assert.rejects(otherRead(MCP_TOOLS.write));
    await assert.rejects(orders({ ...other, actorMembershipId: 'unknown' }, second, sent)());
    await assert.rejects(orders(other, second, sent, async () => { throw new Error('owner revoked'); })());
    assert.equal(sent.length, 3);
  });
});

test('a private hosted read cannot use missing, unscoped, mismatched, malformed or Node bindings', async t => {
  const { a, b, platform } = pair();
  t.after(() => { a.storage.database.close(); b.storage.database.close(); });
  const actor = { workspaceId: WORKSPACE, actorMembershipId: 'actor' };
  const installation = installationOwnershipOf(a.env)!;
  assert.throws(() => orders(actor, { env: a.env, installation }, []), /Hosted read unavailable/);
  await withCloudflareUserAgent(async () => {
    for (const scope of [
      undefined, {}, { env: {} }, { env: {}, installation }, { env: platform, installation },
      { env: b.env, installation }, { env: a.env, installation: { ...installation, version: 2 } },
    ]) assert.throws(() => orders(actor, scope as Scope, []));
  });
});
