import { toJsonSchema } from '@valibot/to-json-schema';
import type { GenericSchema } from 'valibot';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { createBrowserTools } from '../browser/tools.ts';
import { requireConnectorDetails } from '../connections/catalog/index.ts';
import { createAttachFileToConnectionTool, ATTACH_FILE_TO_CONNECTION_TOOL_NAME } from '../connections/file-upload-tool.ts';
import { createManagedConnectionTools, MANAGED_CONNECTION_RESULT_INSTRUCTION, managedResourceHandleInstruction } from '../connections/managed-tools.ts';
import { connectionChoiceInstructions, personalAuthorizationInstruction, personalAuthorizationTool } from '../connections/slack-authorization.ts';
import { engineSettings } from './engine-settings.ts';
import { specs } from '../sandbox/native/engine-spec.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { messagePrincipal } from '../slack/run-principal.ts';
import { createReadSlackFileTool } from '../slack/slack-file-tool.ts';
import { canViewSlackPictures, fileHandleIds } from '../slack/thread-files.ts';
import { boardTasksMount, boardTools } from './board-tool-mount.ts';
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
import { buildArtifactToolsInstruction, THREAD_IMAGE_LISTING_LOCATION, POST_ARTIFACT_WORKSPACE_INSTRUCTION } from '../sandbox/artifact-tool.ts';
import { imageToolDescription, MAX_IMAGE_TOOL_OUTPUTS } from '../sandbox/image-tool.ts';
import { CODING_WORKSPACE_INSTRUCTION } from '../sandbox/workspace-skill.ts';
import { createWorkspaceTools } from '../sandbox/workspace-tools.ts';
import { runtimePlanCodingTasks, WORKSPACE_TASK_INSTRUCTION } from './coding-worker-task.ts';
import { slackAgentKind, slackSystemBase } from './shared-prefix-layout.ts';
import { slackRunListToolNames } from './slack-run-capabilities.ts';
import {
  apiConnectionInstruction, createRuntimePlanBrowserSession, createRuntimePlanConnectionRequestTool,
  runtimePlanAllowsConnectionFileUpload, runtimePlanAllowsConnectionRequests,
  runtimePlanConnectedServicesInstruction, runtimePlanSkills, runtimePlanSlackCapabilitiesInstruction,
} from './slack-thread.ts';
import catalog from './shared-prefix-tools.json' with { type: 'json' };
import type { ShadowReason, Submission } from './submission-digest.ts';

type Delivery = Extract<FlueDispatchEnvelopeV1, { schemaVersion: 2 }>['message'];
export interface RenderFacts {
  env?: import('../config/state-backend.ts').PlatformEnv | undefined;
  plan: RuntimePlanV2;
  agent: TurnEnvelopeAgentV1 | null | undefined;
  delivery: Delivery;
  memoryBlock: string | undefined;
  continuing: boolean;
  freshInstance?: boolean;
  replay?: boolean;
  fileRepairRequested?: boolean | undefined;
  kept?: boolean | undefined;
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
  const { plan, delivery: { attributes }, continuing, kept } = input;
  if (attributes.attachmentFileIds || attributes.attachmentIntakeStatus || attributes.attachmentCount) return 'attachment';
  if (plan.mcpConnections.length) return 'remote_mcp';
  if (plan.managedConnections?.length && !managedDetails(plan)) return 'managed_connector';
  const signal = management(input);
  // Reattachment reuses an older freeze. It cannot prove current Flue state.
  if (input.replay || !signal || !plan.actorMembershipId || isWebConversationId(plan.conversation.channelId)) return 'unsupported_delivery';
  if (plan.codingWorkspace) return 'unsupported_delivery';
  if (!continuing) {
    if (!input.freshInstance) return 'unbound_instance';
  } else {
    if (extraMemory(input)) return 'thread_memory';
    if (input.fileRepairRequested) return 'file_repair';
    if (kept === undefined && !signal.workspaceChangeTools) return 'thread_change_tools';
    if (input.fileRepairRequested === undefined) return 'file_repair';
  }
  // A remote mount still needs an affirmative version match at stage.
  return isCloudflareTarget() ? 'static_if_same_build' : 'static';
}

function streaming(delivery: Delivery) {
  return slackPresentationIntentCapability(parseCurrentRequestEnvelope(delivery.body));
}

function managedDetails(plan: RuntimePlanV2) {
  const connections = plan.managedConnections;
  if (!connections?.length) return;
  try {
    const details = requireConnectorDetails(connections.map(c => c.toolkit));
    if (connections.every(c => details.has(c.toolkit.trim().toLowerCase()))) return details;
  } catch {
    // The agent may load its own toolkit later. Never fetch it to make a prediction.
  }
}

export function submissionUploadMode() {
  return isCloudflareTarget() ? 'stream' : 'file';
}

function declaration({ name, description, input }: { name: string; description: string; input: GenericSchema | undefined }) {
  if (!input || !description) throw new Error('Incomplete tool declaration');
  const { $schema: _, ...inputSchema } = toJsonSchema(input, { errorMode: 'ignore' });
  return { name, description, inputSchema };
}

// Only project declarations. No authority, Slack client or browser session is opened.
async function unavailable(): Promise<never> { throw new Error('Shadow tools cannot execute'); }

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
  const signal = management(input);
  const prefix = [
    ...catalog.tools.filter(tool => tool.name !== 'web_search' || plan.webSearch),
    ...segments.interactive,
    ...(stream ? segments.streaming : []),
    ...(signal?.workspaceChangeTools || input.kept ? segments.management : []),
  ];
  type Pinned = typeof prefix[number] | typeof segments[keyof typeof segments][number];
  const pinned = ({ name, description, input_schema }: Pinned): Submission['tools'][number] => {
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
  };
  const base = prefix.map(pinned);
  if (signal) {
    const principal = messagePrincipal(signal);
    if (boardTasksMount(plan, principal, input.board)) {
      const anchor = base.findIndex(t => t.name === 'reply_in_thread');
      if (anchor < 0) throw new Error('Missing board insertion point');
      base.splice(anchor, 0, ...boardTools(plan, principal, unavailable).map(declaration));
    }
  }
  const tenant = [];
  const details = managedDetails(plan);
  if (details && plan.actorMembershipId && plan.managedConnections) {
    tenant.push(...createManagedConnectionTools({
      connections: plan.managedConnections, details, workspaceId: plan.conversation.workspaceId,
      agentId: plan.agentId, actorMembershipId: plan.actorMembershipId, resolvePlatformEnv: unavailable,
      reservedToolNames: [...plan.skills.map(s => s.name), AGENT_AUTHORING_PACKAGE.skill.name],
      mode: plan.conversation.surface === 'test' ? 'check' : 'apply',
    }).map(declaration));
  }
  if (runtimePlanAllowsConnectionRequests(plan)) tenant.push(declaration(createRuntimePlanConnectionRequestTool(plan)));
  const suffix = [];
  if (plan.browserCapability) suffix.push(...createBrowserTools({
    session: createRuntimePlanBrowserSession(plan), stageArtifact: unavailable, transportMaxBytes: unavailable,
  }).map(declaration));
  if (runtimePlanAllowsConnectionFileUpload(plan)) suffix.push(declaration(createAttachFileToConnectionTool({
    resolveFetch: unavailable, resolveFile: unavailable, streamMode: submissionUploadMode(),
  })));
  if (signal && plan.actorMembershipId && plan.connectionAuthorizations?.length) suffix.push(declaration(personalAuthorizationTool));
  const savedImages = canViewSlackPictures(plan) && plan.imageCapability?.filled;
  if (signal?.threadFileIds?.length || savedImages) suffix.push(declaration(createReadSlackFileTool({
    pictures: canViewSlackPictures(plan),
    ...(savedImages ? { savedImage: unavailable } : {}),
    instanceId: '', turnKey: signal?.turnJobId ?? '', fileIds: fileHandleIds(signal?.threadFileIds ?? [], []), client: unavailable,
  })));
  return [
    ...base, ...tenant,
    ...(!plan.codingWorkspace ? [] : runtimePlanCodingTasks(plan)
      ? segments.coding.map(pinned)
      : createWorkspaceTools({ resolve: unavailable, directOnly: true }).map(declaration)),
    ...(plan.imageCapability?.filled ? segments.image.map(pinned) : []),
    ...suffix,
    ...(plan.frontDesk ? segments.front_desk.map(pinned) : []),
  ];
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
  const skills = [...runtimePlanSkills(plan, { browser: !!plan.browserCapability }), AGENT_AUTHORING_PACKAGE.skill];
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
  const details = managedDetails(plan);
  const instructions = [
    slackSystemBase({ kind, managementMounted: !!signal, memberToolsMounted: member }),
    plan.instructions,
    runtimePlanConnectedServicesInstruction(plan),
    runtimePlanSlackCapabilitiesInstruction({
      slackListToolNames: member ? slackRunListToolNames('message') : [], workspaceManagementMounted: !!signal,
    }),
    plan.codingWorkspace && CODING_WORKSPACE_INSTRUCTION,
    plan.managedConnections?.length && MANAGED_CONNECTION_RESULT_INSTRUCTION,
    details && plan.managedConnections && managedResourceHandleInstruction(plan.managedConnections, details),
    runtimePlanAllowsConnectionRequests(plan) && apiConnectionInstruction(plan),
    plan.codingWorkspace && runtimePlanCodingTasks(plan) && WORKSPACE_TASK_INSTRUCTION,
    buildArtifactToolsInstruction({
      imageTool: plan.imageCapability?.filled === true, canEdit: plan.imageCapability?.acceptsImageInput === true, webChat: false,
    }),
    !plan.imageCapability?.filled && runtimePlanAllowsConnectionFileUpload(plan) &&
      `To send an image from this conversation to a connection, pass its \`img:N\` handle to \`${ATTACH_FILE_TO_CONNECTION_TOOL_NAME}\`. ${THREAD_IMAGE_LISTING_LOCATION}`,
    plan.codingWorkspace && POST_ARTIFACT_WORKSPACE_INSTRUCTION,
    signal && kind === 'user' && slackManagementRoutingInstruction(plan.agentId),
    member && slackListsHostContext(signal.admittedListIds),
    SLACK_PRESENTATION_GUIDE,
    streaming(delivery)?.instruction,
    member && plan.connectionChoices?.length && connectionChoiceInstructions(plan.connectionChoices, plan.teamReconnects),
    member && plan.connectionAuthorizations?.length && personalAuthorizationInstruction(plan.connectionAuthorizations),
    extraMemory(input),
    environment(input),
  ].filter(Boolean).join('\n\n');
  return {
    instructions, user: userSignal(delivery),
    tools: tools.map((tool, index) => /^[A-Za-z0-9_-]{1,64}$/.test(tool.name) && !specs[route.engine].reserved.test(tool.name)
      ? tool : { ...tool, name: ('cp_' + index + '_' + tool.name.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64) }),
    // Compare the start command. The driver default belongs to the wire test.
    signals: { harness: route.engine, model: plan.model, ...engineSettings(plan, route.engine, input.env) },
  };
}

export interface FirstStartFacts {
  history?: boolean;
  runner: boolean;
  attempt: number;
  person: boolean;
  command: boolean;
  recovery: boolean;
  creator: boolean;
  register?(id: string, cancel: () => Promise<void>): void;
  stopped(): boolean;
}

/** Every exclusion precedes the readiness probe. Only the exact E2 blank can return a hit. */
export async function chooseFirstStart(facts: FirstStartFacts | undefined, plan: RuntimePlanV2,
  reason: ShadowReason, standalone: boolean, fresh: boolean, parked: () => Promise<boolean>,
  runnerBuild: string | undefined, stage: () => Promise<string | void>) {
  if (!facts?.runner || !standalone) return 'deployment';
  if (!fresh || facts.recovery || facts.attempt !== 1) return 'recovery';
  if (!facts.person || facts.command || plan.conversation.surface === 'test') return 'surface';
  if (!facts.creator || !plan.actorMembershipId) return 'owner';
  if (reason !== 'static' && reason !== 'static_if_same_build') return reason;
  // Only the conditional verdict carries the Worker classifier’s freshness checks.
  if (reason === 'static' && isCloudflareTarget()) return 'unverified_version';
  if (facts.stopped()) return 'stopped';
  if (!runnerBuild) return 'missing_build';
  if (!await parked()) return 'miss';
  const proof = await stage();
  return proof === runnerBuild ? 'eligible' : proof ? 'different_build' : 'missing_build';
}
