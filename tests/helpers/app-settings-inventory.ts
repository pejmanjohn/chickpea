import { readdirSync, readFileSync } from 'node:fs';
import { sep } from 'node:path';

import { STATE_STORE_CONVERSATION_PURGES } from '../../src/state/conversation-purge.ts';
import { settingKeyWrites, type SettingKeyWrites } from './setting-key-families.ts';

/**
 * Every file under src/ that writes `app_settings`, itself or through a
 * helper that writes the key it is given, with the key families, by prefix,
 * of the keys it gives. A store, proxy or helper that writes only keys its
 * caller gives lists none. Each key a file gives belongs to the longest
 * family listed for it that the key starts with, as traced from the source
 * by tests/helpers/setting-key-families.ts.
 */
export const SETTINGS_WRITERS: Readonly<Record<string, readonly string[]>> = {
  'src/admin/environment-onboarding.ts': ['onboarding.journey.v2'],
  'src/admin/routes.ts': [
    'environment-seed.connection.', 'github.', 'model.catalog.', 'sandbox.allowedHosts', 'sandbox.enabled',
    'sandbox.installRequested', 'sandbox.monthlySessionCap', 'slack.publicUrl', 'slack.teamName',
  ],
  'src/agents/turn-envelope.ts': [],
  'src/auth/deployment-recovery.ts': ['deployment.recovery.v1'],
  'src/browser/actions.ts': ['browseraction_', 'browseraction_index', 'browseraction_thread_'],
  'src/browser/agent-website-logins.ts': ['website-login-cleanup.'],
  'src/browser/context-deletions.ts': ['browser.pendingContextDeletions'],
  'src/browser/hosted-provider.ts': [],
  'src/browser/logins.ts': ['browser.logins.v1', 'browser.pendingContextDeletions', 'website_login_state.'],
  'src/browser/session-lease.ts': ['browser.monthlyBrowserSeconds.', 'browser.sessionLeases'],
  'src/browser/settings.ts': ['browser.browserbase.', 'browser.monthlyUsage.'],
  'src/chatgpt-plan/connection.ts': ['chatgpt-plan.', 'provider.'],
  'src/cloudflare.ts': ['slack.gateway.'],
  'src/config/api-oauth-custom.ts': ['connector.'],
  'src/config/api-oauth.ts': ['connector.'],
  'src/config/cf-state-proxies.ts': [],
  'src/config/codex-connection.ts': ['engine_subscription_state.codex.'],
  'src/config/composio-settings.ts': ['managed.composio.'],
  'src/config/connection-key-move.ts': ['connection-account.'],
  'src/config/connection-secret-store.ts': [],
  'src/config/connector-secrets.ts': ['connection-account.', 'connector.', 'connector-secret-cleanup.'],
  'src/config/github-app.ts': ['github.'],
  'src/config/mcp-oauth-clients.ts': ['mcp.'],
  'src/config/mcp-oauth.ts': ['mcp.'],
  'src/config/mcp-secrets.ts': ['mcp.', 'mcp-secret-cleanup.'],
  'src/config/model-credential-refs.ts': ['provider.'],
  'src/config/monthly-counter.ts': [],
  'src/config/oauth-shared.ts': [],
  'src/config/onboarding-setup.ts': ['onboarding.setup.v1'],
  'src/config/onboarding-state.ts': ['onboarding.journey.v2'],
  'src/config/openai-auth.ts': ['provider.'],
  'src/config/provider-models.ts': ['provider.'],
  'src/config/setting-string-set.ts': [],
  'src/config/settings-store.ts': ['provider.'],
  'src/config/store.ts': ['slack.gateway.'],
  'src/config/workspace-connection-record.ts': ['provider.'],
  'src/connections/composio-setup.ts': ['managed.composio.'],
  'src/connections/file-handles.ts': ['browser_recordings:v1:index'],
  'src/connections/managed-authorization.ts': ['connections.managed.authorization.'],
  'src/connections/oauth-continuation.ts': [
    'connection-oauth-continuation.', 'connection-oauth-provider-state.', 'connection-oauth-resume-pending',
  ],
  'src/connections/scope-step-up.ts': ['mcp.'],
  'src/images/output-store.ts': ['generated_images:v1:'],
  'src/management/setup-routes.ts': ['connection-account.', 'github.', 'management.'],
  'src/model-catalog/store.ts': ['model.catalog.'],
  'src/openai-subscription/credentials.ts': ['openai.subscription.', 'provider.'],
  'src/openai-subscription/device-auth.ts': ['openai.subscription.'],
  'src/review/capture.ts': ['review.pseudonym.v1'],
  'src/routines/execution.ts': ['slack_run_speaker.v1:'],
  'src/sandbox/container-lease.ts': ['sandbox.containerLeases', 'sandbox.monthlyContainerSeconds.'],
  'src/sandbox/github-write-rate.ts': ['sandbox.githubWrites'],
  'src/sandbox/session-cap.ts': ['sandbox.monthlySessions.'],
  'src/slack/agent-apps/setting.ts': ['slack.agent_apps.v1'],
  'src/slack/agent-presence/avatar-assets.ts': ['agent.avatar.'],
  'src/slack/behavior-settings.ts': ['slack.behavior.'],
  'src/slack/channel-creation/runtime.ts': ['slack_channel_create.v1:'],
  'src/slack/channel-creation/service.ts': [],
  'src/slack/credentials.ts': ['slack.publicUrl'],
  'src/slack/gateway/client.ts': ['slack.gateway.', 'slack.publicUrl'],
  'src/slack/gateway/identity.ts': ['slack.gateway.'],
  'src/slack/group-dm/receipts.ts': ['slack_group_dm.v1:'],
  'src/slack/installation-handshake.ts': ['slack.pendingEnvelope'],
  'src/slack/lists/writes.ts': ['slack_lists.writes.v1:'],
  'src/slack/requested-conversations/receipts.ts': [],
  'src/slack/thread-runner.ts': [],
  'src/slack/user-group-authority.ts': ['slack_user_group_token_dead_revisions'],
  'src/state/conversation-purge.ts': ['browseraction_index', 'connection-oauth-resume-pending'],
  'src/state/tag-state-stores.ts': ['onboarding.journey.v2'],
  'src/telemetry/adoption.ts': ['telemetry.active_day.v1'],
  'src/telemetry/identity.ts': ['telemetry.identity.v1'],
};

/**
 * Every `app_settings` key family a conversation purge leaves, with a reason
 * true of each family it names. A family belongs here only when it keeps no
 * copy of a conversation's text, or keeps it as it would for a Slack DM.
 */
const SETTINGS_EXEMPT: ReadonlyArray<{ reason: string; families: readonly string[] }> = [
  {
    reason: 'Member sign-in timing and revision data belong to the membership and contain no conversation key or text.',
    families: ['engine_subscription_state.codex.'],
  },
  {
    reason: 'Images and screenshots a run made, under a one-way hash of the workspace, Agent, channel and file ' +
      'thread, and a purge is given only the workspace and channel. Kept until the 24-hour sweep, as for a DM.',
    families: ['generated_images:v1:'],
  },
  {
    reason: "Handles naming a browser recording at its provider: a session id, a file name made from the time and a " +
      'size, under the same hash, and no text. Each expires after 24 hours, as for a DM.',
    families: ['browser_recordings:v1:index'],
  },
  {
    reason: "A month's count of sandbox sessions. Its last 1,000 reservation ids are turn ids, a channel id and a " +
      'timestamp with no text, kept as for a DM.',
    families: ['sandbox.monthlySessions.'],
  },
  {
    reason: "A scheduled run's speaker, keyed by its run, never by a conversation; routine retention deletes it.",
    families: ['slack_run_speaker.v1:'],
  },
  {
    reason: 'Installation, Slack app, deployment, onboarding and Agent appearance settings, keyed by installation ' +
      'or Agent, not by a conversation; no conversation text.',
    families: [
      'agent.avatar.', 'deployment.recovery.v1', 'environment-seed.connection.', 'model.catalog.',
      'onboarding.journey.v2', 'onboarding.setup.v1', 'review.pseudonym.v1', 'sandbox.allowedHosts', 'sandbox.enabled',
      'sandbox.installRequested', 'sandbox.monthlySessionCap', 'slack.agent_apps.v1', 'slack.behavior.',
      'slack.gateway.', 'slack.pendingEnvelope', 'slack.publicUrl', 'slack.teamName', 'telemetry.active_day.v1',
      'telemetry.identity.v1',
    ],
  },
  {
    reason: 'Credentials, sign-in state, leases and cleanup markers of model providers, connections, GitHub, ' +
      'Composio and website logins, keyed by provider, Agent, connection, account, login or setup; no conversation ' +
      'key or text.',
    families: [
      'browser.browserbase.', 'browser.logins.v1', 'chatgpt-plan.', 'connection-account.',
      'connections.managed.authorization.', 'connector.', 'connector-secret-cleanup.', 'github.', 'managed.composio.',
      'management.', 'mcp.', 'mcp-secret-cleanup.', 'openai.subscription.', 'provider.',
      'slack_user_group_token_dead_revisions', 'website-login-cleanup.', 'website_login_state.',
    ],
  },
  {
    reason: 'Metering and leases of sandboxes and the browser: counts, times and opaque ids, no text.',
    families: [
      'browser.monthlyBrowserSeconds.', 'browser.monthlyUsage.', 'browser.pendingContextDeletions',
      'browser.sessionLeases', 'sandbox.containerLeases', 'sandbox.githubWrites', 'sandbox.monthlyContainerSeconds.',
    ],
  },
];
export const EXEMPT_FAMILIES = SETTINGS_EXEMPT.flatMap(({ families }) => families);
export const PURGED_FAMILIES = STATE_STORE_CONVERSATION_PURGES.flatMap((store) => store.settingFamilies ?? []);

/** Writes whose key cannot be traced from the source, by file and site (the enclosing function and the key's expression). */
export const UNTRACED_SETTING_KEYS: ReadonlyArray<{ reason: string; file: string; sites: readonly string[] }> = [
  {
    reason: "The state Durable Object's RPC methods behind the settings proxy, called only through its stub by the " +
      "proxy's setSetting, mergeSettingStringSet, applySettingsPatch and applyCredentialSettingsPatch with their " +
      'own key or patch. Each key is traced where those are called.',
    file: 'src/cloudflare.ts',
    sites: ['settingSet: key', 'settingMergeStringSet: key', 'settingApplyPatch: patch', 'encryptedCredentialPatch: patch'],
  },
];

/** A write to `app_settings`: a store method, a helper that writes the key it is given, or SQL. */
const SETTINGS_WRITE = new RegExp(
  '\\b(?:setSetting|applySettingsPatch|mergeSettingStringSet|applyCredentialSettingsPatch|addSettingStringSetValues|' +
    'removeSettingStringSetValues|updateJsonSetting|updateMonthlyCounter|publishFencedOAuthState|RequestReceipt)\\b|' +
    '\\b(?:INTO|UPDATE)\\s+app_settings\\b',
);

let sourceFiles: ReadonlyMap<string, string> | undefined;

/** Every source file under src/, by its path from the repository root. */
export function sources(): ReadonlyMap<string, string> {
  if (sourceFiles) return sourceFiles;
  const root = new URL('../../src/', import.meta.url);
  const files = new Map<string, string>();
  for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (/\.(?:ts|mts|mjs)$/.test(path)) files.set(`src/${path.split(sep).join('/')}`, readFileSync(new URL(path, root), 'utf8'));
  }
  return sourceFiles = files;
}

export function settingsWriters(files: ReadonlyMap<string, string>): string[] {
  return [...files].filter(([, text]) => SETTINGS_WRITE.test(text)).map(([path]) => path).sort();
}

export function unclassifiedFamilies(writers: Readonly<Record<string, readonly string[]>>): string[] {
  const classified = new Set([...PURGED_FAMILIES, ...EXEMPT_FAMILIES]);
  return [...new Set(Object.values(writers).flat())].filter((family) => !classified.has(family)).sort();
}

let tracedKeys: SettingKeyWrites | undefined;

export function traced(): SettingKeyWrites {
  return tracedKeys ??= settingKeyWrites(sources());
}

/** Each key a file gives that no family listed for it covers, and each listed family that none of its keys falls in. */
export function familyDrift(
  { given }: SettingKeyWrites,
  writers: Readonly<Record<string, readonly string[]>> = SETTINGS_WRITERS,
): { unlisted: string[]; unwritten: string[] } {
  const unlisted: string[] = [];
  const unwritten: string[] = [];
  for (const file of new Set([...Object.keys(writers), ...given.keys()])) {
    const listed = writers[file] ?? [];
    const written = new Set<string>();
    for (const key of given.get(file) ?? []) {
      const family = listed.filter((prefix) => key.startsWith(prefix)).sort((a, b) => b.length - a.length)[0];
      if (family === undefined) unlisted.push(`${file} ${key}`);
      else written.add(family);
    }
    unwritten.push(...listed.filter((family) => !written.has(family)).map((family) => `${file} ${family}`));
  }
  return { unlisted: unlisted.sort(), unwritten: unwritten.sort() };
}

export function untracedSites({ untraced }: SettingKeyWrites): string[] {
  return untraced.map(({ file, site }) => `${file} ${site}`).sort();
}
