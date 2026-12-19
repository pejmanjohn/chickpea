import { z } from 'zod';

import { canChangeAgentUnplacedDmAccess, canEditAgent, canManageWebsiteLogin } from '../../auth/permissions.ts';
import { listWebsiteLogins } from '../../browser/logins.ts';
import { AgentRevisionConflictError } from '../../config/errors.ts';
import { deploymentServesManyInstallations } from '../../config/installation-scope.ts';
import { providerPreferences } from '../../config/provider-preferences.ts';
import { agentSlackHandle } from '../../slack/agent-asks.ts';
import { adminSettingsLinks } from '../admin-links.ts';
import { managementActorPrincipal } from '../service.ts';
import { callOperationId, requireVersion } from './changes.ts';
import { fail, versionToken } from './conventions.ts';
import { forManagedAgent, type FiveZeroDeps } from './reads.ts';
import { zAgentId, zIdempotencyKey, zVersion } from './schemas.ts';

const editAgent = z.strictObject({
  agentId: zAgentId, version: zVersion.describe('From get_agent.'), idempotencyKey: zIdempotencyKey,
});
export const dmInput = editAgent.extend({ dmAccess: z.enum(['creator_only', 'creator_and_admins']) });
export const websiteInput = editAgent.extend({
  loginId: z.string().min(1).max(128), level: z.enum(['check', 'act']),
});
export const retryInput = editAgent;
export const savedOutput = z.strictObject({ summary: z.string() });
export const retryOutput = savedOutput.extend({ ready: z.boolean() });

type AgentEdit = z.output<typeof dmInput> | z.output<typeof websiteInput> | z.output<typeof retryInput>;

export async function editAgentSettings(deps: FiveZeroDeps, input: AgentEdit) {
  const context = await deps.context();
  const { actor, agent, stores } = await forManagedAgent(deps.service.agentReader(context, input.agentId));
  const tool = 'dmAccess' in input ? 'set_agent_dm_access' : 'loginId' in input ? 'set_website_login_access' : 'retry_agent_slack';
  const operationId = callOperationId(context, tool, input);
  const principal = managementActorPrincipal(actor);
  let failed = false;
  try {
    const result = await deps.service.recordDirectEdit({ actor, agent, operationId, itemId: tool, idempotencyKey: input.idempotencyKey }, async () => {
      requireVersion(versionToken('agent', agent.id, agent.revision, actor.organizationId), input.version, agent.name, 'get_agent');
      if (agent.lifecycle === 'archived') fail('not_allowed', 'Restore this Agent before editing it.');
      if ('dmAccess' in input) {
        if (!canChangeAgentUnplacedDmAccess(principal, agent)) fail('not_allowed', 'Only the creator can change DM access.');
        const grants = await stores.config.listAgentChannelGrants();
        if (grants.some((grant) => grant.agentId === agent.id && grant.status === 'active')) {
          fail('not_allowed', 'This setting applies only to Agents without a Channel.');
        }
        const updated = await stores.config.updateAgent(agent.id, { unplacedDmAccess: input.dmAccess }, agent.revision);
        return { kind: 'agent', id: agent.id, revision: updated.revision };
      }
      if ('loginId' in input) {
        const grants = agent.websiteLogins ?? [];
        const current = grants.find(({ loginId }) => loginId === input.loginId);
        if (!current || !stores.websiteLogins ||
            !(await listWebsiteLogins(stores.websiteLogins.store)).some(({ id }) => id === input.loginId)) {
          fail('not_found', 'This Agent has no such website login.');
        }
        if (input.level === 'act' && current.level !== 'act' && !canManageWebsiteLogin(principal)) {
          fail('not_allowed', 'Only Owners and Admins can grant permission to act on a website.');
        }
        const websiteLogins = grants.map((grant) => grant === current ? { ...grant, level: input.level } : grant);
        const updated = await stores.config.updateAgent(agent.id, { websiteLogins }, agent.revision);
        return { kind: 'agent', id: agent.id, revision: updated.revision };
      }
      const workspaceId = (await stores.identity.getOrganization())?.slackTeamId;
      if (!workspaceId || !stores.publishAgentPresence || agent.slackPresence?.desiredState === 'disabled') {
        fail('slack_unavailable', 'Check the Agent and the Slack connection in Admin before retrying.');
      }
      await deps.service.publishGeneratedAvatar(workspaceId, agent, true);
      const published = await stores.publishAgentPresence({ actor, agentId: agent.id });
      return { kind: 'agent', id: agent.id, revision: published.agent.revision, slackRetryFailed: Boolean(published.warning) };
    });
    failed = result.receiptMetadata?.slackRetryFailed === true;
  } catch (error) {
    if (error instanceof AgentRevisionConflictError) fail('changed_since_read', 'Read the Agent again before saving.');
    throw error;
  }
  if ('dmAccess' in input) return { summary: 'Saved DM access for this Agent.' };
  if ('loginId' in input) return { summary: 'Saved website access for this Agent.' };
  const saved = await stores.config.getAgent(agent.id);
  const ready = !failed && Boolean(agentSlackHandle(saved)) && saved.slackPresence?.health === 'healthy' && saved.slackPresence.desiredState === 'active';
  return {
    ready,
    summary: ready ? 'The Slack handle is ready. Check Channel access separately with check_agent.'
      : 'Slack setup still needs attention. Call check_agent for details.',
  };
}

export async function retrySlack(deps: FiveZeroDeps, input: z.output<typeof retryInput>) {
  const result = await editAgentSettings(deps, input);
  return { summary: result.summary, ready: result.ready === true };
}

export const accountsInput = z.strictObject({ cursor: z.string().min(1).max(191).optional() });
export const accountsOutput = z.strictObject({
  connections: z.array(z.strictObject({
    connectionId: z.string(), name: z.string(), scope: z.enum(['team', 'personal']), status: z.string(),
    agentId: z.string().optional(), agentName: z.string().optional(), canReconnect: z.boolean(),
  })),
  nextCursor: z.string().optional(), adminUrl: z.string().optional(),
});

export async function listWorkspaceConnections(deps: FiveZeroDeps, input: z.output<typeof accountsInput>) {
  const { actor, stores } = await deps.service.settingsReader(await deps.context());
  const workspaceId = (await stores.identity.getOrganization())?.slackTeamId;
  if (!workspaceId) fail('slack_unavailable', 'Connect this workspace to Slack first.');
  const accounts = (await stores.config.listConnectionAccounts(workspaceId))
    .filter((row) => row.lifecycle !== 'revoked' && (row.ownerKind === 'team' || row.ownerMembershipId === actor.membershipId))
    .sort((a, b) => a.id.localeCompare(b.id));
  const start = input.cursor ? accounts.findIndex(({ id }) => id === input.cursor) + 1 : 0;
  if (input.cursor && !start) fail('invalid_input', 'List workspace connections again without a cursor.');
  const page = accounts.slice(start, start + 20);
  const principal = managementActorPrincipal(actor);
  const agents = new Map((await stores.config.listUserAgents()).filter((agent) => canEditAgent(principal, agent))
    .map((agent) => [agent.id, agent.name]));
  const connections = await Promise.all(page.map(async (account) => {
    const binding = await stores.config.getAgentConnectionBindingForAccount(account.id);
    const agentName = binding && agents.get(binding.agentId);
    return {
      connectionId: account.id, name: account.label.slice(0, 160), status: account.lifecycle,
      scope: account.ownerKind === 'team' ? 'team' as const : 'personal' as const,
      ...(binding && agentName ? { agentId: binding.agentId, agentName } : {}),
      canReconnect: Boolean(binding?.enabled && agentName),
    };
  }));
  return {
    connections, ...(start + page.length < accounts.length ? { nextCursor: page.at(-1)!.id } : {}),
    adminUrl: adminSettingsLinks(deps.baseUrl, 'connectors', deps.env)?.admin,
  };
}

export const providerInput = z.strictObject({ provider: z.enum(['openrouter', 'workers-ai']) });
export const preferencesOutput = providerInput.extend({
  version: zVersion, favorites: z.array(z.string()), enabled: z.boolean().optional(),
});
export const preferencesInput = providerInput.extend({
  version: zVersion.describe('From get_model_preferences.'),
  favorites: z.array(z.string().trim().min(1).max(256)).max(100).optional().describe('The complete favorite model list.'),
  enabled: z.boolean().optional().describe('Workers AI only.'),
  idempotencyKey: zIdempotencyKey,
});

async function preferences(deps: FiveZeroDeps, input: z.output<typeof providerInput>) {
  const context = await deps.context();
  const { actor, stores } = await deps.service.settingsReader(context);
  if (input.provider === 'workers-ai' &&
      (deploymentServesManyInstallations(stores.env) || deploymentServesManyInstallations(deps.env))) {
    fail('not_allowed', 'This installation does not manage Workers AI.');
  }
  if (!stores.settings) fail('not_allowed', 'Provider settings are unavailable here.');
  const current = await providerPreferences(input.provider, stores.settings);
  const version = versionToken('preferences', input.provider, 0, JSON.stringify([actor.organizationId, current.expected]));
  return { context, actor, current, version };
}

export async function getModelPreferences(deps: FiveZeroDeps, input: z.output<typeof providerInput>) {
  const { current, version } = await preferences(deps, input);
  return { provider: input.provider, version, favorites: current.favorites, enabled: current.enabled };
}

export async function setModelPreferences(deps: FiveZeroDeps, input: z.output<typeof preferencesInput>) {
  const { actor, context, current, version } = await preferences(deps, input);
  if ((!input.favorites && input.enabled === undefined) || (input.provider !== 'workers-ai' && input.enabled !== undefined)) {
    fail('invalid_input', 'Send favorites or, for Workers AI, enabled.');
  }
  const itemId = 'set_model_preferences';
  const operationId = callOperationId(context, itemId, input);
  await deps.service.recordDirectEdit({ actor, itemId, operationId, idempotencyKey: input.idempotencyKey }, async () => {
    requireVersion(version, input.version, 'Provider settings', 'get_model_preferences');
    if (!await current.save(input)) fail('changed_since_read', 'Read provider preferences again before saving.');
    return { kind: 'provider', id: input.provider };
  });
  return { summary: 'Saved model preferences.' };
}
