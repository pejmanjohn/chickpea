import type { RuntimePlanV2 } from './runtime-plan.ts';
import type { TurnEnvelopeAgentV1 } from './turn-envelope.ts';
import type { FlueDispatchEnvelopeV1 } from '../slack/turn-job-types.ts';
import { AGENT_AUTHORING_PACKAGE } from '../management/agent-authoring/index.ts';
import { parseSlackManagementSignal, slackManagementRoutingInstruction } from '../management/slack-tools.ts';
import { parseCurrentRequestEnvelope } from '../memory/tool-policy.ts';
import { slackPresentationIntentCapability } from '../slack/presentation-intent.ts';
import { promptMemoryText } from '../slack/web-client-context.ts';
import { slackListsHostContext } from '../slack/lists/tools.ts';
import { SLACK_PRESENTATION_GUIDE } from '../slack/ui/presentation-tools.ts';
import { buildArtifactToolsInstruction, POST_ARTIFACT_WORKSPACE_INSTRUCTION } from '../sandbox/artifact-tool.ts';
import { imageToolDescription, MAX_IMAGE_TOOL_OUTPUTS } from '../sandbox/image-tool.ts';
import { CODING_WORKSPACE_INSTRUCTION } from '../sandbox/workspace-skill.ts';
import { WORKSPACE_TASK_INSTRUCTION } from './coding-worker-task.ts';
import { slackAgentKind, slackSystemBase } from './shared-prefix-layout.ts';
import { slackRunListToolNames } from './slack-run-capabilities.ts';
import { runtimePlanConnectedServicesInstruction, runtimePlanSkills, runtimePlanSlackCapabilitiesInstruction } from './slack-thread.ts';
import catalog from './shared-prefix-tools.json' with { type: 'json' };
import type { ShadowReason, Submission } from './submission-digest.ts';

type Delivery = Extract<FlueDispatchEnvelopeV1, { schemaVersion: 2 }>['message'];
export interface RenderFacts {
  plan: RuntimePlanV2;
  agent: TurnEnvelopeAgentV1 | null | undefined;
  delivery: Delivery;
  memoryBlock: string | undefined;
  continuing: boolean;
  board: boolean;
  date: string;
}

export interface RenderInputs extends RenderFacts {
  tools: Submission['tools'];
}

function management({ plan, delivery }: RenderFacts) {
  return parseSlackManagementSignal(delivery as Parameters<typeof parseSlackManagementSignal>[0], plan);
}

function extraMemory({ memoryBlock, delivery }: RenderFacts) {
  if (memoryBlock && !delivery.body.includes(promptMemoryText(memoryBlock))) return promptMemoryText(memoryBlock);
}

// For a dynamic turn still predict the known subset. The comparison must expose missing inputs.
export function classifySubmission(input: RenderInputs): ShadowReason {
  const { plan, delivery: { attributes }, continuing, board } = input;
  if (attributes.attachmentFileIds || attributes.attachmentIntakeStatus || attributes.attachmentCount) return 'attachment';
  if (plan.usesPersonalAccess || plan.connectionAuthorizations?.length || plan.personalReconnects?.length) return 'personal_connection';
  if (plan.mcpConnections.length) return 'remote_mcp';
  if (plan.managedConnections?.length) return 'managed_connector';
  if (plan.apiConnections.length) return 'api_connection';
  if (attributes.threadFileIds || attributes.threadImages) return 'thread_files';
  if (plan.browserCapability) return 'browser';
  if (board) return 'board';
  const signal = management(input);
  if (!signal || !plan.actorMembershipId) return 'unsupported_delivery';
  if (continuing && extraMemory(input)) return 'thread_memory';
  // Flue remembers activate_skill across turns, even when this delivery lacks the hint.
  if (continuing && !signal.workspaceChangeTools) return 'thread_change_tools';
  return 'static';
}

function streaming(delivery: Delivery) {
  return slackPresentationIntentCapability(parseCurrentRequestEnvelope(delivery.body));
}

// The pinned Anthropic catalog drops root additionalProperties and supplies required: []
// on inputless tools. Restore the Flue declarations, before provider conversion.
const openSchemas = new Set([
  'read', 'write', 'edit', 'bash', 'grep', 'glob', 'task', 'activate_skill', 'read_skill_resource',
  'post_artifact', 'manage_scheduled_work', 'request_chickpea_handoff', 'recover_image',
  ...catalog.segments.coding.map(tool => tool.name),
]);
export function mountedDeclarations(input: RenderFacts): Submission['tools'] {
  const { plan, delivery } = input;
  const { segments } = catalog;
  const stream = streaming(delivery);
  const tools = [
    ...catalog.tools.filter(tool => tool.name !== 'web_search' || plan.webSearch),
    ...segments.interactive,
    ...(stream ? segments.streaming : []),
    ...(management(input)?.workspaceChangeTools ? segments.management : []),
    ...(plan.codingWorkspace ? segments.coding : []),
    ...(plan.imageCapability?.filled ? segments.image : []),
    ...(plan.frontDesk ? segments.front_desk : []),
  ];
  return tools.map(({ name, description, input_schema }) => {
    if (name === 'stream_answer' && stream) return {
      name, description: stream.tool.description, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    };
    if (name === 'generate_image' && plan.imageCapability) {
      const { acceptsImageInput, maxOutputsPerCall = MAX_IMAGE_TOOL_OUTPUTS, supportsOutputControls = true } = plan.imageCapability;
      const properties: Record<string, unknown> = { ...input_schema.properties };
      if (!supportsOutputControls) {
        delete properties.size;
        delete properties.quality;
        delete properties.background;
      }
      if (!acceptsImageInput) delete properties.inputs;
      properties.count = { type: 'integer', minimum: 1, maximum: maxOutputsPerCall };
      return {
        name, description: imageToolDescription(acceptsImageInput, maxOutputsPerCall, supportsOutputControls),
        inputSchema: { ...input_schema, properties },
      };
    }
    return { name, description, inputSchema: openSchemas.has(name) ? input_schema : { ...input_schema, additionalProperties: false } };
  });
}

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function userSignal({ tagName, type, attributes, body }: Delivery) {
  const header = Object.entries({ type, ...attributes })
    .map(([name, value]) => ` ${name}="${xml(value).replaceAll('"', '&quot;')}"`).join('');
  return `<${tagName}${header}>\n${xml(body)}\n</${tagName}>`;
}

// Mirrors Flue composeSystemPrompt for Chickpea's empty virtual filesystem.
function environment({ plan, date }: RenderFacts) {
  const skills = [...runtimePlanSkills(plan), AGENT_AUTHORING_PACKAGE.skill];
  return [
    '## Available Skills', '',
    'The following skills provide specialized instructions for specific tasks. When a task matches a skill description, call the `activate_skill` tool with that skill name before proceeding so its full instructions are loaded. Skill instructions and supporting resources stay lazy until activation or explicit file reads.', '',
    ...skills.map(skill => `- **${skill.name}**${skill.description ? ' — ' + skill.description : ''}`),
    '', '## Available Agents', '',
    'None. No subagents are currently declared, so the `task` tool has no valid `agent` value — do not call it unless an agent is introduced later in the conversation.',
    '', 'Date: ' + date, 'Working directory: /home/user',
  ].join('\n');
}

export function renderSubmission(input: RenderInputs): Submission {
  const { plan, delivery, tools } = input;
  const route = plan.runtimeModelRoute;
  if (route?.source !== 'native_engine') throw new Error('Expected native plan.');
  const kind = slackAgentKind(plan.agentId);
  const signal = management(input);
  const member = !!signal && !!plan.actorMembershipId;
  const instructions = [
    slackSystemBase({ kind, managementMounted: !!signal, memberToolsMounted: member }),
    plan.instructions,
    runtimePlanConnectedServicesInstruction(plan),
    runtimePlanSlackCapabilitiesInstruction({
      slackListToolNames: member ? slackRunListToolNames('message') : [], workspaceManagementMounted: !!signal,
    }),
    plan.codingWorkspace && CODING_WORKSPACE_INSTRUCTION,
    plan.codingWorkspace && WORKSPACE_TASK_INSTRUCTION,
    buildArtifactToolsInstruction({
      imageTool: plan.imageCapability?.filled === true, canEdit: plan.imageCapability?.acceptsImageInput === true, webChat: false,
    }),
    plan.codingWorkspace && POST_ARTIFACT_WORKSPACE_INSTRUCTION,
    signal && kind === 'user' && slackManagementRoutingInstruction(plan.agentId),
    member && slackListsHostContext(signal.admittedListIds),
    SLACK_PRESENTATION_GUIDE,
    streaming(delivery)?.instruction,
    extraMemory(input),
    environment(input),
  ].filter(Boolean).join('\n\n');
  return {
    instructions, tools, user: userSignal(delivery),
    // SlackHarnessTurn sends no effort override, even when the Pi plan specifies one.
    signals: { harness: route.engine, model: plan.model, effort: null },
  };
}
