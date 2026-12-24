import { z } from 'zod';
import { SANDBOX_PACKAGE_REGISTRY_HOSTS } from '../../config/sandbox-settings.ts';
import { adminOrigin, adminSettingsLinks } from '../admin-links.ts';
import { confirmedInput, confirmAdminEdit } from './admin-settings.ts';
import { fail } from './conventions.ts';
import type { FiveZeroDeps } from './reads.ts';
import { zVersion } from './schemas.ts';

const mode = z.enum(['shared', 'own_app']);
const hosts = z.array(z.enum(SANDBOX_PACKAGE_REGISTRY_HOSTS)).max(SANDBOX_PACKAGE_REGISTRY_HOSTS.length);
const cap = z.number().int().min(0).max(100000);
export const output = z.strictObject({
  hosted: z.boolean(), target: z.enum(['cloudflare', 'node']), slack: z.string(), transport: z.string().optional(),
  github: z.string(), hasRepositoryGrant: z.boolean(), browserConnected: z.boolean().optional(),
  slackApps: z.strictObject({ mode, version: zVersion, canCreateApps: z.boolean(), waitingAgents: z.number() }).optional(),
  sandbox: z.strictObject({
    version: zVersion, installed: z.boolean(), installRequested: z.boolean(), enabled: z.boolean(),
    storedEnabled: z.boolean(), allowedHosts: z.array(z.string()), monthlySessionCap: z.number(),
  }).optional(),
  links: z.strictObject({
    github: z.string().optional(), browser: z.string().optional(), sandbox: z.string().optional(), refreshSlack: z.string().optional(),
  }),
});

export async function getInstallation(deps: FiveZeroDeps): Promise<z.output<typeof output>> {
  const { stores, actor } = await deps.service.settingsReader(await deps.context());
  const { installation } = await import('../installation.ts');
  const status = await installation(stores, actor);
  return {
    ...status,
    links: {
      github: adminSettingsLinks(deps.baseUrl, 'github', stores.env)?.admin,
      browser: adminSettingsLinks(deps.baseUrl, 'browser', stores.env)?.admin,
      sandbox: adminSettingsLinks(deps.baseUrl, 'sandbox', stores.env)?.admin,
      ...(status.transport === 'gateway' && !status.hosted ? { refreshSlack: (adminOrigin(deps.baseUrl) ?? '') + '/admin/slack-gateway/refresh' } : {}),
    },
  };
}

export const modeInput = confirmedInput.extend({ mode });
export const sandboxInput = confirmedInput.extend({
  action: z.enum(['request_install', 'cancel_install', 'enable', 'disable', 'configure']),
  allowedHosts: hosts.optional(), monthlySessionCap: cap.optional(), readinessConfirmed: z.boolean().optional(),
});

export async function changeSandbox(deps: FiveZeroDeps, input: z.output<typeof sandboxInput>) {
  const { action, monthlySessionCap, allowedHosts, readinessConfirmed } = input;
  if (action === 'enable' && !readinessConfirmed) fail('invalid_input', 'Ask the person to confirm the sandbox is ready first.');
  if (action === 'configure') {
    if (!allowedHosts || monthlySessionCap === undefined) fail('invalid_input', 'Choose both the registry list and monthly session cap.');
    return confirmAdminEdit(deps, 'change_sandbox_settings', input, { kind: 'sandbox_limits', monthlySessionCap, allowedHosts });
  }
  if (allowedHosts || monthlySessionCap !== undefined) fail('invalid_input', 'Use configure to change hosts and limits.');
  return confirmAdminEdit(deps, 'change_sandbox_settings', input, { kind: 'sandbox', action });
}
