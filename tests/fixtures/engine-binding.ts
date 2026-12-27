import bundledEngines from '../../catalog/engines.json' with { type: 'json' };
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function fixtureKeyring() {
  const previous = process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH;
  const directory = mkdtempSync(join(tmpdir(), 'offline-model-'));
  const file = join(directory, 'ring.json');
  writeFileSync(file, JSON.stringify({ version: 1, currentKeyId: 'fixture',
    keys: { fixture: workspaceEnv.CHICKPEA_CREDENTIAL_KEY_FIXTURE } }), { mode: 0o600 });
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = file;
  return () => {
    if (previous === undefined) delete process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH;
    else process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  };
}

import type { FrozenModelRoute } from '../../src/config/model-route-record.ts';
import { useOfflineEngineLaneForTests as setEngineLane } from '../../src/agents/engine-route.ts';

import { seedSubscription, workspaceEnv } from './workspace-subscription.ts';
export { workspaceEnv };

export function useOfflineEngineLaneForTests(env: Parameters<typeof setEngineLane>[0]) {
  setEngineLane(env);
}

export const unusedEngineBinding = {
  idFromName() { throw new Error('Unexpected engine lookup.'); },
  get() { throw new Error('Unexpected engine RPC.'); },
};

// Plans built by render-only tests have no live state owner or transport.
export function frozenSubscription(workspaceId: string, harness: 'claude-code' | 'codex'): FrozenModelRoute {
  const provider = harness === 'codex' ? 'openai' : 'anthropic';
  return {
    version: 1, provider, harness, payer: 'workspace-subscription',
    tableRevision: '1/' + provider + '/workspace-subscription/' + harness,
    modelsPolicyId: provider + '.catalog.v1', sendPolicyId: harness + '.v1',
    connection: { installationId: 'deployment', workspaceId, generation: 'fixture',
      selectionRevision: 'selection', ref: 'access', endpointPolicyId: provider + '.subscription.v1' },
  };
}

export function routeForEnrollment(_agentId: string, _ownerMembershipId: string, engine = 'claude-code') {
  const env = { ...workspaceEnv, ENGINE: unusedEngineBinding,
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]) };
  const restore = setEngineLane(env);
  const close = fixtureKeyring();
  return () => { restore(); close(); };
}

export async function workspaceIdentity(config: import('../../src/config/store.ts').ConfigStore, teamId: string) {
  const { db } = config as unknown as import('../../src/config/store.ts').ConfigStoreLogic;
  const { buildTagStateStores, localGatewayAppStores } = await import('../../src/state/tag-state-stores.ts');
  const { createSlackOwner } = await import('../helpers/slack-owner.ts');
  const state = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'fixture' });
  const { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } = await import('../../src/slack/gateway/identity.ts');
  if (!state.settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING)) {
    state.settings.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING,
      JSON.stringify({ version: 1, deploymentId: 'deployment_' + 'x'.repeat(32) }));
  }
  if (!state.identity.getOrganization()) {
    await createSlackOwner(localGatewayAppStores(state).identity, { teamId, userId: 'U_FIXTURE' });
  }
  return state;
}

export async function enroll(config: import('../../src/config/store.ts').ConfigStore, agentId: string,
  modelPin = 'anthropic/claude-sonnet-4-6', engine: 'claude-code' | 'codex' = 'claude-code') {
  const { db } = config as unknown as import('../../src/config/store.ts').ConfigStoreLogic;
  if (db) await seedSubscription(db, engine === 'codex' ? 'openai' : 'anthropic');
  if (arguments.length < 3) return;
  const agent = await config.getAgent(agentId);
  if (agent.kind === 'user' && agent.model !== modelPin) {
    await config.updateAgent(agentId, { model: modelPin }, agent.revision);
  }
}

export const hostedPin = 'anthropic/claude-zeta-9';

export async function installHostedPin(settings: import('../../src/config/settings-store.ts').SettingsStore) {
  const { engineStore } = await import('../../src/model-catalog/store.ts');
  const at = Date.now();
  await engineStore.accept(settings, {
    bytes: new TextEncoder().encode(JSON.stringify({
      schemaVersion: 1, revision: bundledEngines.revision + 1, generatedAt: '2026-11-06T00:00:00Z',
      engines: {
        'claude-code': [{ id: hostedPin.split('/')[1], name: 'Zeta', contextWindow: 200000, maxTokens: 32000, efforts: ['medium'] }],
        codex: [{ id: 'gpt-909', name: 'Test', contextWindow: 200000, maxTokens: 32000, efforts: ['medium'] }],
      },
    })), checkedAt: at, nextRefreshAt: at + 60_000,
  });
}

export function savedSubscription(config: unknown, engine: string = 'claude-code') {
  const vendor = engine === 'codex' ? 'openai' : 'anthropic';
  const { db } = config as import('../../src/config/store.ts').ConfigStoreLogic;
  const value = db.get('SELECT value FROM app_settings WHERE key = ?', 'provider.' + vendor + '.connection')?.value;
  return value && JSON.parse(String(value)).subscription?.generation;
}
