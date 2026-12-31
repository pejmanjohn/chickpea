import { installationRefusesWork } from './installation-admission.ts';
import { requireInstallationScope } from './installation-scope.ts';
import { subscriptionFunding } from './platform-funding.ts';
import { getConfigStore, type PlatformEnv } from './state-backend.ts';
import { antigravityModel, workspaceChoice, type WorkspaceTurnReader } from './whole-turn-selection.ts';

/** Resolve the one workspace from installation state, never a picker field.
 * An explicit ordinary choice keeps Google's API models. An unanswered
 * lookup cannot advertise a saved key in place of a subscription. */
export async function googleChatModels(env: PlatformEnv | undefined, read: WorkspaceTurnReader, current: () => boolean) {
  const unavailable = { source: 'unavailable', configured: false, suggestions: [] as string[] };
  try {
    if (!env || !requireInstallationScope(env) || !current()) return unavailable;
    const [installation, extra] = await getConfigStore(env).listWorkspaceInstallations();
    if (!installation || extra || !current()) return unavailable;
    const choice = await workspaceChoice(env, read, installation.workspaceId);
    if (!choice || !current()) return unavailable;
    if (choice.kind === 'ordinary') return;
    // Choosing a model requires a fresh decision. Only execution can use
    // the short-lived run funding cache.
    if (await subscriptionFunding(env) !== 'customer' || await installationRefusesWork(env) || !current()) return unavailable;
    return { source: 'workspace_subscription', configured: true, suggestions: [antigravityModel] };
  } catch {
    return unavailable;
  }
}
