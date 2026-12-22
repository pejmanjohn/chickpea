import { installationCacheKey } from '../config/installation-scope.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import { SLACK_SETTING_KEYS, slackAuthTest } from './credentials.ts';
import { createGatewayDeploymentClient } from './gateway/runtime.ts';
import { slackInstallationCredentialId } from './hosted-slack-app.ts';
import { resolveSlackInstallationCredentials, type SlackCredentialResolutionDependencies } from './installation-credentials.ts';
import { createGatewaySlackTransport } from './transport/gateway.ts';
import type { SlackTransport } from './transport/types.ts';

interface WorkspaceLookup {
  env: PlatformEnv | undefined;
  settings: SettingsStore;
  config: ConfigStore;
  credentials: () => SlackCredentialResolutionDependencies | undefined;
  transport?: SlackTransport | ((teamId: string) => Promise<SlackTransport>) | undefined;
  timeoutMs?: number | undefined;
}

/** Slack workspaces can be renamed. Cache only the next lookup time here, never a tenant's name. */
export function createWorkspaceNameReader() {
  const nextLookup = new Map<string, number>();
  return async (teamId: string, lookup: WorkspaceLookup): Promise<string | undefined> => {
    const { settings, env } = lookup;
    const stored = (await settings.getSetting(SLACK_SETTING_KEYS.teamName))?.trim() || undefined;
    const key = JSON.stringify([installationCacheKey(env), teamId]);
    const now = Date.now();
    if ((nextLookup.get(key) ?? 0) > now) return stored;
    if (nextLookup.size >= 1_000) nextLookup.delete(nextLookup.keys().next().value!);
    nextLookup.set(key, now + 60_000);
    try {
      const live = await lookupWorkspace(teamId, lookup);
      if (live?.teamId !== teamId || !live.teamName?.trim()) return stored;
      const name = live.teamName.trim().slice(0, 120);
      if (stored !== name) await settings.setSetting(SLACK_SETTING_KEYS.teamName, name);
      nextLookup.set(key, now + 3_600_000);
      return name;
    } catch {
      return stored;
    }
  };
}

async function lookupWorkspace(teamId: string, lookup: WorkspaceLookup) {
  const { env, config, timeoutMs = 3_000 } = lookup;
  const installation = await config.getWorkspaceInstallation(teamId);
  if (installation?.health === 'revoked') return undefined;
  const injected = lookup.transport;
  const transport = typeof injected === 'function' ? await injected(teamId)
    : injected ?? (installation?.transportMode === 'gateway' ? createGatewaySlackTransport(createGatewayDeploymentClient(env)) : undefined);
  if (transport?.getWorkspaceInfo) {
    const bound = AbortSignal.timeout(timeoutMs);
    return Promise.race([
      transport.getWorkspaceInfo(),
      new Promise<undefined>((resolve) => bound.addEventListener('abort', () => resolve(undefined), { once: true })),
    ]);
  }
  const credentials = lookup.credentials();
  if (!credentials) return undefined;
  const resolved = await resolveSlackInstallationCredentials(slackInstallationCredentialId(env), env, credentials);
  if (!resolved.botToken) return undefined;
  const live = await slackAuthTest(resolved.botToken, AbortSignal.timeout(timeoutMs));
  return live.ok ? live : undefined;
}
