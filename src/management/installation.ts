import { resolveBrowserSettings } from '../browser/settings.ts';
import { getGithubConnection } from '../config/github-app.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { parseSandboxAllowedHosts, SANDBOX_SETTING_KEYS as keys } from '../config/sandbox-settings.ts';
import { isCloudflareTarget } from '../config/state-backend.ts';
import { validEnabledRepositoryGrants } from '../sandbox/egress-handler.ts';
import { probeSandboxContainer, sandboxBindingInstalled } from '../sandbox/select.ts';
import { parseMonthlySessionCap } from '../sandbox/session-cap.ts';
import { agentSlackAppsHost, agentSlackAppsMayCreate } from '../slack/agent-apps/host.ts';
import { waitsForOwnApp } from '../slack/agent-apps/lifecycle.ts';
import { stateStoreKnowsMode } from '../slack/agent-apps/mode-support.ts';
import { AGENT_SLACK_APPS_SETTING_KEY, parseAgentSlackAppsSetting } from '../slack/agent-apps/setting.ts';
import { adminVersion, type Prepared } from './administration.ts';
import type { WorkspaceManagementServiceInput as Stores } from './service.ts';
import { ManagementError, type AdministrationChange, type LiveManagementActor } from './types.ts';

type InstallationChange = Extract<AdministrationChange, { kind: 'sandbox' | 'sandbox_limits' | 'slack_mode' }>;

function changed(): never {
  throw new ManagementError('revision_conflict', 'Read get_installation again before changing these settings.');
}

async function sandbox(stores: Stores, actor: LiveManagementActor) {
  const { settings, env } = stores;
  if (!settings || deploymentServesManyInstallations(env)) return undefined;
  const names = Object.values(keys);
  const raw = await settings.getSettings(names);
  const expectedAll = names.map((key, index) => ({ key, value: raw[index] ?? null }));
  const [request, enabled, hosts, cap] = raw;
  const installed = isCloudflareTarget() && sandboxBindingInstalled(env) && await probeSandboxContainer(env) !== 'missing';
  return {
    expectedAll,
    view: {
      version: adminVersion(actor, JSON.stringify(['sandbox', expectedAll, installed]), 0),
      installed, installRequested: request === 'true', enabled: installed && enabled === 'true',
      storedEnabled: enabled === 'true', allowedHosts: parseSandboxAllowedHosts(hosts), monthlySessionCap: parseMonthlySessionCap(cap),
    },
  };
}

async function slackMode(stores: Stores, actor: LiveManagementActor) {
  const host = agentSlackAppsHost();
  if (!host || actor.role !== 'owner' || !stores.settings) return undefined;
  const raw = await stores.settings.getSetting(AGENT_SLACK_APPS_SETTING_KEY);
  const { mode } = parseAgentSlackAppsSetting(raw);
  const waiting = (await stores.config.listUserAgents()).filter(waitsForOwnApp).map(agent => agent.id).sort();
  const canCreateApps = agentSlackAppsMayCreate(host);
  return {
    raw, waiting,
    view: {
      version: adminVersion(actor, JSON.stringify(['slack_mode', raw, canCreateApps, waiting]), 0),
      mode, canCreateApps, waitingAgents: waiting.length,
    },
  };
}

export async function installation(stores: Stores, actor: LiveManagementActor) {
  const { settings, env } = stores;
  if (!settings) throw new ManagementError('invalid_request', 'Installation settings are unavailable.');
  const team = (await stores.identity.getOrganization())?.slackTeamId;
  const installed = team ? await stores.config.getWorkspaceInstallation(team) : undefined;
  const hosted = deploymentServesManyInstallations(env);
  const github = await getGithubConnection(settings, env).catch(() => undefined);
  const agents = await stores.config.listUserAgents();
  return {
    hosted, target: isCloudflareTarget() ? 'cloudflare' as const : 'node' as const,
    slack: installed?.health ?? 'not_installed', transport: installed?.transportMode,
    github: github?.mode ?? 'unavailable', hasRepositoryGrant: validEnabledRepositoryGrants(agents.flatMap(a => a.repositories)).length > 0,
    slackApps: (await slackMode(stores, actor))?.view,
    ...(!hosted ? {
      browserConnected: (await resolveBrowserSettings(settings, env)).connected,
      sandbox: (await sandbox(stores, actor))?.view,
    } : {}),
  };
}

export async function prepareInstallation(
  stores: Stores, actor: LiveManagementActor, change: InstallationChange, version: string,
): Promise<Prepared> {
  const { settings } = stores;
  if (!settings) throw new ManagementError('invalid_request', 'Installation settings are unavailable.');
  if (change.kind === 'slack_mode') {
    const state = await slackMode(stores, actor);
    const user = await stores.identity.getUser(actor.userId);
    const team = (await stores.identity.getOrganization())?.slackTeamId;
    if (!state || !team || !user?.slackUserId || user.slackTeamId !== team) {
      throw new ManagementError('forbidden', 'Only a linked Slack Owner can change the app mode where available.');
    }
    const own = change.mode === 'own_app';
    const retry = state.view.mode === change.mode;
    if (state.view.version !== version || (retry && (own || !state.waiting.length))) changed();
    if (own && (!state.view.canCreateApps || !await stateStoreKnowsMode(stores.env))) {
      throw new ManagementError('invalid_request', 'This installation cannot create Slack apps right now.');
    }
    if (!own && state.waiting.length && !stores.placeWaitingAgents) changed();
    const changedBy = user.slackUserId;
    return {
      statement: {
        kind: 'admin_change', question: retry ? 'Retry placing waiting Agents in the shared Slack app?' : own ? 'Give each new Agent its own Slack app?' : 'Use the shared Slack app for new Agents?',
        consequence: own ? 'New Agents will need Slack app setup. Existing Slack apps stay connected.' :
          `Chickpea will also try to place ${state.waiting.length} waiting Agents in Slack. This may send welcomes. Existing apps stay connected.`,
        confirm: retry ? 'Retry placement' : 'Change mode',
      },
      async apply() {
        const saved = await settings.applySettingsPatch({
          expected: { key: AGENT_SLACK_APPS_SETTING_KEY, value: state.raw ?? null },
          set: [{ key: AGENT_SLACK_APPS_SETTING_KEY, value: JSON.stringify({ mode: change.mode, changedBy, changedAt: Date.now() }) }],
        });
        if (!saved) changed();
        let summary = own ? 'New Agents will use their own Slack apps.' : 'New Agents will use the shared Slack app.';
        if (!own && state.waiting.length) {
          try {
            await stores.placeWaitingAgents!(team, state.waiting);
            const remaining = (await stores.config.listUserAgents()).filter(waitsForOwnApp).length;
            summary += ` Agents still waiting: ${remaining}.` + (remaining ? ' Retry shared mode to place them.' : '');
          } catch {
            summary += ' Placement could not be confirmed. Check get_installation and retry shared mode for waiting Agents.';
          }
        }
        return { changed: [{ kind: 'settings', id: 'slack_mode' }], summary };
      },
    };
  }
  const current = await sandbox(stores, actor);
  if (!current) throw new ManagementError('forbidden', 'The host manages this installation’s sandbox.');
  if (current.view.version !== version) changed();
  const set: Array<{ key: string; value: string }> = [];
  const remove: string[] = [];
  let question: string;
  let consequence: string;
  if (change.kind === 'sandbox_limits') {
    const allowed = [...new Set(change.allowedHosts)];
    question = 'Change sandbox limits for every Agent?';
    consequence = `Package registries: ${allowed.join(', ') || 'none'}. Monthly sessions: ${change.monthlySessionCap || 'unlimited'}. More sessions can increase costs.`;
    set.push({ key: keys.allowedHosts, value: JSON.stringify(allowed) }, { key: keys.monthlySessionCap, value: String(change.monthlySessionCap) });
  } else if (change.action === 'request_install') {
    if (!isCloudflareTarget()) throw new ManagementError('invalid_request', 'The coding sandbox requires Cloudflare.');
    question = 'Request the coding sandbox?';
    consequence = 'This records the request. An operator must deploy it separately. Cloudflare charges may apply.';
    set.push({ key: keys.installRequested, value: 'true' });
  } else if (change.action === 'cancel_install') {
    question = 'Cancel the sandbox request and turn off the sandbox?';
    consequence = 'Agents lose sandbox access. Deployed infrastructure stays in place.';
    remove.push(keys.installRequested, keys.enabled);
  } else {
    const enable = change.action === 'enable';
    if (enable && !current.view.installed) throw new ManagementError('invalid_request', 'Install the sandbox on Cloudflare first.');
    question = enable ? 'Confirm the sandbox is ready and turn it on?' : 'Turn off the coding sandbox?';
    consequence = enable ? 'Agents with repository access can run code in paid Cloudflare containers.' : 'Agents lose workspace sandbox access.';
    set.push({ key: keys.enabled, value: String(enable) });
  }
  return {
    statement: { kind: 'admin_change', question, consequence, confirm: 'Apply settings' },
    async apply() {
      if (!await settings.applySettingsPatch({ expectedAll: current.expectedAll, set, delete: remove })) changed();
      return { changed: [{ kind: 'settings', id: 'sandbox' }], summary: 'Saved sandbox settings. Check readiness with get_installation.' };
    },
  };
}
