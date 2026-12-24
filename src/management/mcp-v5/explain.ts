import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import type { z } from 'zod';

import type { RuntimePlanV2 } from '../../agents/runtime-plan.ts';
import { sharedSystemBlock, slackAgentKind, slackTenantInstructions } from '../../agents/shared-prefix-layout.ts';
import rendered from '../../agents/shared-prefix-tools.json' with { type: 'json' };
import { runtimePlanSkills } from '../../agents/slack-thread.ts';
import { BROWSER_TOOL_NAMES } from '../../browser/tools.ts';
import { connectionGuideSkillName } from '../../config/connector-skills.ts';
import { getConnectorPreset } from '../../config/presets.ts';
import type { AgentConnectionBinding, ConnectionAccount, ConnectionAccountPolicy } from '../../config/types.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../../connections/catalog/index.ts';
import { ATTACH_FILE_TO_CONNECTION_TOOL_NAME, planAllowsConnectionFileUpload } from '../../connections/file-upload-tool.ts';
import {
  CONNECTION_REQUEST_TOOL_NAME,
  createConnectionRequestTool,
  planAllowsConnectionRequests,
} from '../../connections/request-tool.ts';
import { managedCapabilityChoicesOf } from '../../connections/store.ts';
import type { EffectiveConnectionAccount } from '../../connections/types.ts';
import { agentMemoryPromptBlock } from '../../memory/runtime.ts';
import { ADVISORY_MEMORY_FINAL_CHECK } from '../../slack/web-client-context.ts';
import { AGENT_AUTHORING_PACKAGE } from '../agent-authoring/index.ts';
import { readAgentRun, readingView, resolveAgentRun, seesChannel, type AgentRunReading } from './agent-run.ts';
import { fail } from './conventions.ts';
import type { FiveZeroDeps } from './reads.ts';
import type * as schemas from './schemas.ts';

type Output = z.infer<typeof schemas.explainAgentOutput>;
type PromptPart = Output['prompt'][number];
type ToolGroup = Output['tools'][number];
type Missing = ToolGroup['missing'][number];

/** The estimate Flue's compaction uses (pi-ai, about 3.5 characters a token); src has none of its own. */
const TOKEN_ESTIMATE = 'Estimated the way Flue\'s compaction counts (pi-ai: characters ÷ 3.5). ' +
  'Chickpea\'s and catalog services\' tools are counted from their full definitions; MCP and API connection ' +
  'tools from their names and descriptions only; browser tools are not counted, nor are each message\'s own ' +
  'Slack context and the activity and reply tools Chickpea adds for that message.';

const tokens = estimateTextTokens;
const toolTokens = (tool: unknown) => tokens(JSON.stringify(tool));

/** At most this many tools are listed as missing from one group. */
const MISSING_LIMIT = 30;

export async function explainAgent(
  deps: FiveZeroDeps,
  input: z.infer<typeof schemas.explainAgentInput>,
): Promise<Output> {
  const reading = await readAgentRun(deps, input);
  const { place } = reading;
  if (place.kind === 'channel' && !(seesChannel(reading, place.channelId) && reading.grants.some(({ channelId, agentId }) =>
    channelId === place.channelId && agentId === reading.agent.id))) {
    fail('invalid_input', `${reading.agent.name} is not added to that Channel.`, {
      nextStep: 'Use a channelId from get_agent\'s channels, or place "dm".',
    });
  }
  const run = await resolveAgentRun(reading);
  const kind = slackAgentKind(reading.agent.id);
  const prompt: PromptPart[] = [{
    part: 'chickpea',
    title: kind === 'system' ? 'Chickpea\'s base prompt for its own Agent' : 'Chickpea\'s base prompt, the same for every Agent',
    tokens: tokens(sharedSystemBlock(kind)),
  }];
  if (run.assignment) {
    prompt.push({
      part: 'instructions',
      title: 'Its instructions, with its name and place, then again inside the rule that only the person asking authorizes actions',
      tokens: tokens(slackTenantInstructions(run.assignment)),
      text: reading.agent.instructions,
    });
  }
  const memory = await memoryPart(reading);
  if (memory) prompt.push(memory);
  const tools: ToolGroup[] = [];
  let functionCount = 0;
  if (run.plan) {
    prompt.push(...skillParts(run.plan, hiddenGuides(run.parts?.connections ?? [], reading)));
    const own = chickpeaTools(run.plan, Boolean(run.parts?.sandboxUnavailableFallback), reading);
    const connected = await connectionTools(run.plan, run.parts?.connections ?? [], reading);
    tools.push(...own, ...connected.groups);
    functionCount = own.reduce((sum, group) => sum + group.tools.length, 0) + connected.functions;
  }
  const contributors = [
    ...prompt.map(({ title, tokens: count }) => ({ what: title, tokens: count })),
    ...tools.map(({ group, tokens: count }) => ({ what: `${group} tools`, tokens: count })),
  ];
  return {
    ...readingView(reading),
    prompt,
    tools,
    model: {
      model: run.model.model,
      source: run.model.source,
      effort: run.model.effort,
      canRun: run.model.canRun,
      ...(run.model.why ? { why: run.model.why } : {}),
    },
    contextBudget: {
      tokens: contributors.reduce((sum, { tokens: count }) => sum + count, 0),
      top: contributors.filter(({ tokens: count }) => count > 0)
        .sort((left, right) => right.tokens - left.tokens).slice(0, 3),
      estimate: TOKEN_ESTIMATE,
    },
    functionCount,
  };
}

async function memoryPart(reading: AgentRunReading): Promise<PromptPart | undefined> {
  const memory = reading.stores.memory ? await reading.stores.memory.getAgentMemory(reading.agent.id) : undefined;
  const block = memory ? agentMemoryPromptBlock(memory.body) : undefined;
  if (!memory || !block) return undefined;
  return {
    part: 'memory',
    title: 'Its memory',
    tokens: tokens(`${block}\n\n${ADVISORY_MEMORY_FINAL_CHECK}`),
    text: memory.body.trim(),
  };
}

/**
 * Flue lists each skill by name and description; its text loads only when
 * the Agent uses it. Chickpea adds built-in skills, and each connection guide
 * is a skill.
 */
function skillParts(plan: RuntimePlanV2, hidden: ReadonlyMap<string, string>): PromptPart[] {
  const own = new Set(plan.skills.map(({ name }) => name));
  const guides = new Map([...plan.apiConnections, ...plan.mcpConnections].flatMap(({ id, displayName, guide }) =>
    guide ? [[connectionGuideSkillName(id), displayName ?? id] as const] : []));
  const skills = [
    ...runtimePlanSkills(plan, { browser: plan.browserCapability !== undefined }),
    AGENT_AUTHORING_PACKAGE.skill,
  ] as ReadonlyArray<{ name: string; description?: string; instructions?: string }>;
  return skills.map((skill) => {
    const line = `- **${skill.name}**${skill.description ? ` — ${skill.description}` : ''}`;
    const unnamed = own.has(skill.name) ? undefined : hidden.get(skill.name);
    if (unnamed) {
      return {
        part: 'connection_guide',
        title: `${unnamed}'s guide`,
        tokens: tokens(line),
        whenUsed: { tokens: tokens(skill.instructions ?? '') },
      } satisfies PromptPart;
    }
    const guide = own.has(skill.name) ? undefined : guides.get(skill.name);
    return {
      part: guide ? 'connection_guide' : 'skill',
      title: guide ? `${guide}'s guide` : own.has(skill.name) ? `Skill: ${skill.name}` : `Chickpea's ${skill.name} skill`,
      tokens: tokens(line),
      text: line,
      whenUsed: { tokens: tokens(skill.instructions ?? '') },
    } satisfies PromptPart;
  });
}

/**
 * Guides of another person's own accounts, by skill name, to the service name
 * they appear under: their label and connection ID stay with their owner.
 */
function hiddenGuides(effective: readonly EffectiveConnectionAccount[], reading: AgentRunReading): Map<string, string> {
  if (reading.person.you) return new Map();
  return new Map(effective.flatMap(({ account }) => account.ownerKind === 'member'
    ? [[connectionGuideSkillName(account.id), `Their own ${serviceName(account.providerId, account.policy)}`] as const]
    : []));
}

/** Chickpea's own tools, by family, as the rendered definitions every Slack turn sends. */
const FAMILIES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['Files and shell', ['read', 'write', 'edit', 'bash', 'grep', 'glob']],
  ['Web', ['read_web_page', 'web_search']],
  ['Slack', [
    'read_slack_list', 'read_slack_list_item', 'create_slack_list_item', 'update_slack_list_item',
    'create_slack_task_list', 'share_slack_list', 'read_slack_thread', 'read_slack_channel', 'lookup_slack_user',
    'start_slack_group_dm', 'read_slack_canvas', 'create_slack_canvas', 'update_slack_canvas', 'create_slack_channel',
    'reply_in_thread',
  ]],
  ['Managing Chickpea', [
    'prepare_connector_setup', 'inspect_workspace', 'discover_slack_channels', 'test_connection', 'save_connection_key',
    'try_connection', 'inspect_memory', 'update_agent_memory', 'inspect_routines', 'request_chickpea_handoff',
    'export_workspace_recipe', 'preview_workspace_recipe', 'revoke_setup_link', 'import_skill', 'manage_agent_skill',
    'propose_skill_import',
  ]],
  ['Replies and cards', [
    'present_table', 'present_cards', 'present_chart', 'present_details', 'ask_user', 'offer_actions',
    'request_form', 'update_card', 'post_artifact', 'complete_file_delivery',
  ]],
  ['Images', ['generate_image', 'recover_image']],
];
const FAMILY_OF = new Map(FAMILIES.flatMap(([family, names]) => names.map((name) => [name, family] as const)));

/** A tool definition as a request carries it; its size is what it costs. */
type RenderedTool = { name: string } & Record<string, unknown>;

function chickpeaTools(plan: RuntimePlanV2, sandboxFallback: boolean, reading: AgentRunReading): ToolGroup[] {
  const groups = new Map<string, ToolGroup>();
  const group = (name: string) => {
    let found = groups.get(name);
    if (!found) groups.set(name, found = { group: name, tools: [], tokens: 0, missing: [] });
    return found;
  };
  const mount = (family: string, tool: RenderedTool) => {
    const into = group(family);
    into.tools.push(tool.name);
    into.tokens += toolTokens(tool);
  };
  const segments = rendered.segments as Record<string, RenderedTool[]>;
  // Every Channel and DM message turn mounts the universal and interactive tools.
  for (const tool of [...rendered.tools, ...segments.interactive ?? []] as RenderedTool[]) {
    if (tool.name === 'web_search' && !plan.webSearch) {
      group('Web').missing.push({ tool: tool.name, why: 'not_set_up', detail: 'This deployment has no web search key.' });
      continue;
    }
    mount(FAMILY_OF.get(tool.name) ?? 'Chickpea', tool);
  }
  if (plan.imageCapability?.filled) {
    for (const tool of segments.image ?? []) mount('Images', tool);
  } else {
    group('Images').missing.push(...allMissing([], { why: 'not_set_up', detail: 'No image model is set for the workspace or this Agent.' }));
  }
  if (plan.codingWorkspace) {
    for (const tool of segments.coding ?? []) mount('Coding workspace', tool);
  } else if (sandboxFallback) {
    group('Coding workspace').missing.push(...allMissing([], { why: 'not_set_up', detail: 'This deployment has no coding sandbox.' }));
  }
  if (planAllowsConnectionRequests(plan)) {
    const request = createConnectionRequestTool({ agentId: plan.agentId, resolveAccess: async () => [] as never });
    mount('Chickpea', { name: request.name, description: request.description });
    if (planAllowsConnectionFileUpload(plan)) mount('Chickpea', { name: ATTACH_FILE_TO_CONNECTION_TOOL_NAME });
  }
  if (plan.browserCapability) {
    group('Browser').tools.push(...BROWSER_TOOL_NAMES);
  } else if ((reading.snapshotAgent.websiteLogins ?? []).some(({ enabled }) => enabled)) {
    group('Browser').missing.push(...allMissing([], {
      why: 'not_set_up',
      detail: 'No hosted browser is connected, so its website logins cannot be used.',
    }));
  }
  return [...groups.values()];
}

/**
 * One group per connection the person's run could use: what mounts from it,
 * and why anything expected does not. A personal account is shown only to
 * its owner, as in Admin: looking as another person, theirs appears by
 * service name and connected or not, with no label, connectionId or tools.
 * Another member's own accounts never mount for this person and are not listed.
 * `functions` counts the tools they mount; API connections share
 * connection_request, which the Chickpea group counts.
 */
async function connectionTools(
  plan: RuntimePlanV2,
  effective: readonly EffectiveConnectionAccount[],
  reading: AgentRunReading,
): Promise<{ groups: ToolGroup[]; functions: number }> {
  const { stores, workspaceId, agent, person } = reading;
  const [accounts, bindings] = await Promise.all([
    stores.config.listConnectionAccounts(workspaceId),
    stores.config.listAgentConnectionBindings(agent.id),
  ]);
  const mounted = new Map(effective.map((connection) => [connection.account.id, connection]));
  const offered = managedCapabilityChoicesOf(accounts, MANAGED_CONNECTOR_CATALOG);
  const handle = connectionHandles(reading);
  const own = (providerId: string, policy?: ConnectionAccountPolicy) =>
    `${person.you ? 'Your' : 'Their'} own ${serviceName(providerId, policy)}`;
  const groups: ToolGroup[] = [];
  let functions = 0;
  for (const binding of bindings) {
    const account = accounts.find(({ id, providerId }) => id === binding.connectionAccountId && providerId === binding.providerId);
    if (!account || account.lifecycle === 'revoked') continue;
    if (account.ownerKind === 'member' && account.ownerMembershipId !== person.membershipId) continue;
    const connection = mounted.get(account.id);
    if (account.ownerKind === 'member' && !person.you) {
      // Connected: its tools mount, unnamed (`*`), and the budget and the count take them in.
      const mounted = connection ? await mountedGroup(plan, connection, account.id, offered.get(account.id)) : undefined;
      if (connection && mounted) functions += mountedFunctions(connection, mounted);
      groups.push({
        group: own(account.providerId, account.policy),
        tools: connection ? ['*'] : [],
        tokens: mounted?.tokens ?? 0,
        missing: connection ? [] : allMissing([], {
          why: 'not_connected',
          detail: `${person.name ? `${person.name}'s` : 'Their'} own account is not connected.`,
        }),
      });
      continue;
    }
    const group = connection
      ? await mountedGroup(plan, connection, handle(account), offered.get(account.id))
      : unmountedGroup(account, binding, handle(account));
    if (connection) functions += mountedFunctions(connection, group);
    groups.push(group);
  }
  // A service each member connects for themselves, which this person has not;
  // one they have is listed above. Its template is someone else's account.
  for (const authorization of plan.connectionAuthorizations ?? []) {
    if (authorization.accounts.length > 0) continue;
    const template = accounts.find(({ id }) => id === authorization.templateAccountId);
    const binding = bindings.find(({ connectionAccountId }) => connectionAccountId === authorization.templateAccountId);
    groups.push({
      group: own(authorization.providerId, template?.policy),
      tools: [],
      tokens: 0,
      missing: allMissing(template && binding ? expectedTools(template, binding) : [], {
        why: 'not_connected',
        detail: person.you
          ? 'You have not connected your own account yet.'
          : `${person.name ?? 'This person'} has not connected their own account yet.`,
      }),
    });
  }
  return { groups, functions };
}

/** The tools a mounted connection's group adds to each request: none for an API, whose connection_request is Chickpea's. */
function mountedFunctions(connection: EffectiveConnectionAccount, group: ToolGroup): number {
  return connection.policy.kind === 'api' ? 0 : group.tools.length;
}

/** A service by its catalog or preset name, else its provider ID; never an account's own label. */
function serviceName(providerId: string, policy?: ConnectionAccountPolicy): string {
  return (policy?.kind === 'managed' ? MANAGED_CONNECTOR_CATALOG.connector(policy.toolkit)?.label : undefined) ??
    getConnectorPreset(providerId)?.name ?? providerId;
}

/** The connectionId get_agent and check_agent show for an account: its lane's, else its own. */
function connectionHandles(reading: AgentRunReading): (account: ConnectionAccount) => string {
  const lanes = [...reading.snapshotAgent.apiConnections, ...reading.snapshotAgent.mcpServers].map(({ id }) => id);
  return (account) => lanes.find((id) => id === account.id) ?? lanes.find((id) => id === account.providerId) ?? account.id;
}

/**
 * `offered`: a managed account's capabilities its sign-in covers
 * (managedCapabilityChoicesOf), which update_connection addTools adds;
 * undefined when the catalog can't say, for an account its connector doesn't match.
 */
async function mountedGroup(
  plan: RuntimePlanV2,
  connection: EffectiveConnectionAccount,
  connectionId: string,
  offered?: readonly string[],
): Promise<ToolGroup> {
  const { account, policy } = connection;
  const base = { group: account.label, connectionId };
  if (policy.kind === 'api') {
    return { ...base, tools: [CONNECTION_REQUEST_TOOL_NAME], tokens: 0, missing: [] };
  }
  if (policy.kind === 'mcp') {
    const discovered = new Map(policy.discoveredTools.map((tool) => [tool.name, tool]));
    const allowed = new Set(policy.allowedTools);
    const listed = account.policy.kind === 'mcp' ? account.policy.toolsListed : undefined;
    // A listing that stopped early, or kept fewer tools than it counted, may not name a granted tool the server lists
    // (tool-states.ts listingComplete). Such a server's removed tool reads as loaded until a listing reads it whole.
    const complete = !(listed && (listed.more || listed.total > discovered.size));
    const tools = policy.allowedTools.filter((name) => discovered.size === 0 || discovered.has(name) || !complete);
    return {
      ...base,
      tools,
      tokens: tools.reduce((sum, name) => {
        const tool = discovered.get(name);
        return sum + toolTokens({ name, ...(tool?.description ? { description: tool.description } : {}) });
      }, 0),
      missing: [
        ...missingTools(discovered.size === 0 || !complete ? [] : policy.allowedTools.filter((name) => !discovered.has(name)), {
          why: 'not_discovered',
          detail: 'Chosen, but the server did not list it the last time Chickpea checked.',
        }),
        ...missingTools([...discovered.keys()].filter((name) => !allowed.has(name)), {
          why: 'not_chosen',
          detail: 'The server offers it, but it is not chosen for this Agent.',
        }),
      ].slice(0, MISSING_LIMIT),
      ...(listed ? { toolsOnServer: { total: listed.total, ...(listed.more ? { more: true as const } : {}) } } : {}),
    };
  }
  const declaration = plan.managedConnections?.find(({ id }) => id === account.id);
  const chosen = new Set(declaration?.allowedCapabilities ?? []);
  const detail = await MANAGED_CONNECTOR_CATALOG.detail(policy.toolkit)?.load().catch(() => undefined);
  const capabilities = detail?.connector.capabilities ?? [];
  const mountedCapabilities = capabilities.filter(({ id }) => chosen.has(id));
  const unchosen = MANAGED_CONNECTOR_CATALOG.capabilities(policy.toolkit, 'write').filter(({ id }) => !chosen.has(id));
  // The ones addTools adds come first, as get_agent's availableTools lists them.
  const ranked = [...unchosen.filter(({ id }) => offered?.includes(id)), ...unchosen.filter(({ id }) => !offered?.includes(id))];
  const reason = ({ id, accessLane }: (typeof unchosen)[number]): Reason => offered?.includes(id) ? ADDABLE
    : offered && accessLane === 'write' ? NEEDS_WRITE_SIGN_IN : NOT_INCLUDED;
  return {
    ...base,
    tools: [...chosen].map((id) => MANAGED_CONNECTOR_CATALOG.capability(id)?.toolName ?? id),
    tokens: mountedCapabilities.reduce((sum, capability) => sum + toolTokens({
      name: capability.toolName,
      description: capability.description,
      input_schema: capability.input,
    }), 0),
    missing: ranked.slice(0, MISSING_LIMIT).map((capability) => ({ tool: capability.toolName, ...reason(capability) })),
  };
}

const NOT_INCLUDED: Reason = { why: 'not_chosen', detail: 'The service offers it, but this Agent\'s connection does not include it.' };
const ADDABLE: Reason = { why: 'not_chosen', detail: `${NOT_INCLUDED.detail} update_connection addTools adds it.` };
const NEEDS_WRITE_SIGN_IN: Reason = {
  why: 'not_chosen',
  detail: 'It changes things, and this connection was signed in to read only, so update_connection can\'t add it. ' +
    'Ask before calling reconnect_service. Team accounts require an Owner or Admin. Select Allow write access if offered, then use update_connection addTools after signing in.',
};

function unmountedGroup(account: ConnectionAccount, binding: AgentConnectionBinding, connectionId: string): ToolGroup {
  const why: Reason = !binding.enabled
    ? { why: 'not_chosen', detail: 'This connection is turned off for this Agent.' }
    : account.lifecycle === 'pending'
      ? { why: 'needs_attention', detail: 'Its setup has not finished.' }
      : { why: 'needs_attention', detail: 'It needs to be reconnected.' };
  return {
    group: account.label,
    connectionId,
    tools: [],
    tokens: 0,
    missing: allMissing(expectedTools(account, binding), why),
  };
}

/** The tools a connection would mount if it were ready and on. */
function expectedTools(account: ConnectionAccount, binding: AgentConnectionBinding): string[] {
  const { policy } = account;
  if (policy.kind === 'api') return [CONNECTION_REQUEST_TOOL_NAME];
  if (policy.kind === 'mcp') return [...policy.allowedTools];
  const chosen = binding.allowedCapabilities.length > 0
    ? binding.allowedCapabilities
    : MANAGED_CONNECTOR_CATALOG.capabilities(policy.toolkit, 'write').map(({ id }) => id);
  return chosen.map((id) => MANAGED_CONNECTOR_CATALOG.capability(id)?.toolName ?? id);
}

type Reason = Omit<Missing, 'tool'>;

function missingTools(names: readonly string[], reason: Reason): Missing[] {
  return names.slice(0, MISSING_LIMIT).map((tool) => ({ ...reason, tool }));
}

/** Every tool of a group that mounts none; `*` stands for all of them when they are not named. */
function allMissing(names: readonly string[], reason: Reason): Missing[] {
  return missingTools(names.length > 0 ? names : ['*'], reason);
}
