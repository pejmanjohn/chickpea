import { beforeEach, type TestContext } from 'node:test';
import { ConfigStoreLogic } from '../../src/config/store.ts';
import { installationScopeOf } from '../../src/config/installation-scope.ts';
import type { PlatformEnv } from '../../src/config/state-backend.ts';
import type { SettingsStore } from '../../src/config/settings-store.ts';
import { environmentCredentialRefId, storedCredentialMetadata } from '../../src/config/model-credential-refs.ts';
import type { ModelConnection, Vendor } from '../../src/config/model-routing.ts';

/** State-owner projection for transport tests with independently injected credential stores. */
export function keyConnection(t: TestContext, settingsFor?: (env: PlatformEnv | undefined) => SettingsStore | undefined,
  workspace?: () => string | undefined) {
  t.mock.method(ConfigStoreLogic.prototype, 'getModelConnection', async (vendor: Vendor, env?: PlatformEnv): Promise<ModelConnection> => {
    const installationId = installationScopeOf(env)?.installationId ?? 'installation_oss';
    const scope = { installationId, workspaceId: workspace?.() ?? 'T1', vendor, revision: null, accessRevision: null };
    const environment = !installationScopeOf(env) && process.env[vendor.toUpperCase() + '_API_KEY'];
    const store = settingsFor?.(env);
    const stored = store && await storedCredentialMetadata(vendor, store);
    if (!environment && !stored?.active && settingsFor) return { ...scope, method: null, state: 'disconnected',
      usable: false, ref: null, generation: null, endpointPolicyId: null };
    return { ...scope, method: 'api_key', usable: true, state: 'active', source: environment ? 'env' : 'stored',
      ref: environment ? environmentCredentialRefId(vendor) : stored?.credentialRefId ?? 'cred_' + vendor,
      generation: String(stored?.version ?? 1), endpointPolicyId: 'fixture' };
  });
}

export function useKeyConnection(workspace?: () => string | undefined) {
  beforeEach(t => {
    if ('mock' in t) keyConnection(t, undefined, workspace);
  });
}
