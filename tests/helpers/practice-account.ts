import assert from 'node:assert/strict';
import { getConfigStore, getSettingsStore } from '../../src/config/state-backend.ts';
import type { ConnectionAccountMcpPolicy } from '../../src/config/types.ts';
import { saveConnectionCredential } from '../../src/management/connection-credential.ts';
import { AGENT, MCP_ACCOUNT, MCP_SECRET_REF, WORKSPACE } from './test-run-lane.ts';

const markers = { first: 'fixture-only-orders-azul-10497', second: 'fixture-only-orders-verde-68913' };

async function ordersAccount() {
  const account = (await getConfigStore().listConnectionAccounts(WORKSPACE)).find(({ id }) => id === MCP_ACCOUNT);
  assert.ok(account?.policy.kind === 'mcp' && account.secretRefId === MCP_SECRET_REF);
  return { ...account, policy: account.policy };
}

export async function changePracticePolicy(change: Partial<ConnectionAccountMcpPolicy>) {
  const account = await ordersAccount();
  await getConfigStore().putConnectionAccount({ ...account, policy: { ...account.policy, ...change } }, account.revision, 'system');
}

export async function disconnectOrders() {
  const account = await ordersAccount();
  await getConfigStore().putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision, 'system');
}

export async function usePracticeKey(generation: keyof typeof markers) {
  if (generation === 'first') await changePracticePolicy({ authMode: 'bearer' });
  const config = getConfigStore();
  const account = await ordersAccount();
  const binding = (await config.listAgentConnectionBindings(AGENT.id)).find((entry) => entry.connectionAccountId === account.id);
  assert.ok(binding);
  const ready = await saveConnectionCredential({ config, settings: getSettingsStore() }, { account, binding },
    markers[generation], { editor: 'system', surface: 'other', retired: async () => false });
  assert.equal(ready.revision, account.revision + 1);
}

export function practiceKeyGeneration(authorization: string | undefined) {
  if (authorization === undefined) return 'absent';
  return Object.entries(markers).find(([, marker]) => authorization === 'Bearer ' + marker)?.[0] ?? 'invalid';
}

export function assertNoPracticeKey(value: unknown) {
  const text = JSON.stringify(value);
  for (const marker of Object.values(markers)) {
    assert.ok(!text.includes(marker) && !text.includes(Buffer.from(marker).toString('base64')), 'Unexpected account key');
  }
}
