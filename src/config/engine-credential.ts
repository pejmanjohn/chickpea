import type { IdentityStoreLogic } from '../identity/store.ts';
import { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } from '../slack/gateway/identity.ts';
import { requireInstallationScope } from './installation-scope.ts';
import type { SettingsStoreLogic } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';

type Stores = { identity: IdentityStoreLogic; settings: SettingsStoreLogic };

// Load on demand. Supply the standalone installation's own store and the
// deploymentId from slack.gateway.deploymentIdentity.v1 (gateway/identity.ts).
// Never substitute a shared object name such as "singleton".
export function engineInstallation(stores: Stores, env: PlatformEnv | undefined): string | undefined {
  const scope = requireInstallationScope(env);
  if (scope) return scope.installationId;
  const gateway = stores.settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING);
  if (gateway === undefined) return stores.identity.getSlackCredentialControl()?.deploymentId;
  try {
    const value = JSON.parse(gateway);
    return value?.version === 1 && typeof value.deploymentId === 'string' &&
      /^deployment_[A-Za-z0-9_-]{32}$/.test(value.deploymentId) ? value.deploymentId : undefined;
  } catch {
    return undefined;
  }
}

export function validClaudeToken(token: unknown): token is string {
  // Claude OAuth only. Reserve the daemon's entire synthetic bearer prefix
  // (daemon-protocol.ts enginePlaceholder) and the old fixed placeholder.
  if (typeof token !== 'string' || token.length > 4096 ||
      !/^sk-ant-oat01-(?!cpe-|placeholder)[A-Za-z0-9_-]{32,}$/.test(token)) {
    return false;
  }
  return true;
}
