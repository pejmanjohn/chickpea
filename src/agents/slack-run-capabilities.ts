import { useInstruction, useTool } from '@flue/runtime';

import type { ActivityToolDescriptor } from '../activity/status.ts';
import { semanticDescriptorForCoreTool } from '../activity/semantic.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import {
  createDiscoverSlackChannelsTool,
  SCHEDULED_MANAGEMENT_TOOL_NAMES,
  type DeferredSlackManagementTools,
} from '../management/slack-tools.ts';
import { workspaceManagementSemanticDescriptor } from '../management/tool-adapter.ts';
import { SLACK_CANVAS_TOOL_NAMES, SLACK_CANVASES_INSTRUCTION, useSlackCanvasTools } from '../slack/canvases/tools.ts';
import { SLACK_CREATE_CHANNEL_INSTRUCTION, useSlackCreateChannelTool } from '../slack/channel-creation/tools.ts';
import { SLACK_GROUP_DM_INSTRUCTION, useSlackGroupDmTool } from '../slack/group-dm/tools.ts';
import { SLACK_LIST_TOOL_NAMES, SLACK_LISTS_INSTRUCTION, useSlackListsTools } from '../slack/lists/tools.ts';
import { SLACK_READ_TOOL_NAMES, SLACK_READING_INSTRUCTION, useSlackReadingTools } from '../slack/reading/tools.ts';
import { principalManagementSignal, type SlackRunOrigin, type SlackRunPrincipal } from '../slack/run-principal.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';

export interface SlackRunFamily {
  readonly tools: readonly string[];
  readonly origins: readonly SlackRunOrigin[];
  /** Why a scheduled run does not mount the family: a later change, or never. */
  readonly notScheduled?: string;
  /** The family's tool guidance, for a run whose system base does not carry it. */
  readonly guidance?: readonly string[];
}

const EVERY_ORIGIN = ['message', 'schedule'] as const satisfies readonly SlackRunOrigin[];
const MESSAGE_ONLY = ['message'] as const satisfies readonly SlackRunOrigin[];
type ListToolName = (typeof SLACK_LIST_TOOL_NAMES)[number];
type CanvasToolName = (typeof SLACK_CANVAS_TOOL_NAMES)[number];

/** Who "the requester" and "the people they @-mentioned" are when no one asked just now. */
export const SCHEDULED_NAMED_PEOPLE_INSTRUCTION =
  'In a scheduled run, the requester is the member it runs as, and the people they @-mentioned are the people they named when they set up the schedule. Anyone else is refused; report that in your result and do not message them another way.';

/**
 * Every capability family a live Slack turn mounts beyond what any run plan
 * gets, and the run origins that mount it. A scheduled run acts as its
 * runs-as member, so it gets what a live turn gets unless its row says why
 * not. A tool a live turn mounts that no row names fails the parity test.
 */
export const SLACK_RUN_FAMILIES = {
  listReads: {
    tools: ['read_slack_list', 'read_slack_list_item'] satisfies ListToolName[],
    origins: EVERY_ORIGIN,
    guidance: [SLACK_LISTS_INSTRUCTION],
  },
  // Write ledgers are keyed on the run: a scheduled run's on its occurrence.
  listWrites: {
    tools: ['create_slack_list_item', 'update_slack_list_item', 'create_slack_task_list', 'share_slack_list'] satisfies ListToolName[],
    origins: EVERY_ORIGIN,
    guidance: [SLACK_LISTS_INSTRUCTION],
  },
  reading: { tools: SLACK_READ_TOOL_NAMES, origins: EVERY_ORIGIN, guidance: [SLACK_READING_INSTRUCTION] },
  canvasRead: { tools: ['read_slack_canvas'] satisfies CanvasToolName[], origins: EVERY_ORIGIN, guidance: [SLACK_CANVASES_INSTRUCTION] },
  canvasWrites: {
    tools: ['create_slack_canvas', 'update_slack_canvas'] satisfies CanvasToolName[],
    origins: EVERY_ORIGIN,
    guidance: [SLACK_CANVASES_INSTRUCTION],
  },
  // Mounted on its own for a schedule: the rest of the management tools stay live-only.
  channelDiscovery: { tools: SCHEDULED_MANAGEMENT_TOOL_NAMES, origins: EVERY_ORIGIN },
  // A scheduled run's people are the ones its host found the runs-as member named.
  groupDm: {
    tools: ['start_slack_group_dm'],
    origins: EVERY_ORIGIN,
    guidance: [SLACK_GROUP_DM_INSTRUCTION, SCHEDULED_NAMED_PEOPLE_INSTRUCTION],
  },
  channelCreation: {
    tools: ['create_slack_channel'],
    origins: EVERY_ORIGIN,
    guidance: [SLACK_CREATE_CHANNEL_INSTRUCTION, SCHEDULED_NAMED_PEOPLE_INSTRUCTION],
  },
  display: {
    tools: ['present_table', 'present_cards', 'present_chart', 'present_details'],
    origins: MESSAGE_ONLY,
    notScheduled: 'PR 2: rendered with the scheduled post',
  },
  interactive: {
    tools: ['ask_user', 'offer_actions', 'request_form', 'update_card'],
    origins: MESSAGE_ONLY,
    notScheduled: 'PR 2: surfaces bound once the post has a message',
  },
  memoryWrites: { tools: ['update_agent_memory'], origins: MESSAGE_ONLY, notScheduled: 'PR 3: unattended memory saves' },
  managementReads: {
    tools: ['inspect_workspace', 'inspect_connection', 'inspect_memory', 'inspect_routines', 'export_workspace_recipe', 'preview_workspace_recipe', 'get_operation'],
    origins: MESSAGE_ONLY,
    notScheduled: 'PR 3: management reads',
  },
  managementChanges: {
    tools: [
      'manage_scheduled_work', 'prepare_connector_setup', 'test_connection', 'save_connection_key', 'try_connection',
      'revoke_setup_link', 'import_skill', 'upload_skills', 'manage_agent_skill', 'propose_skill_import',
      'propose_workspace_changes', 'apply_workspace_changes', 'undo_workspace_change', 'request_chickpea_handoff',
      'authorize_personal_connection',
    ],
    origins: MESSAGE_ONLY,
    notScheduled: 'never: a scheduled run must not rewrite its own authority or start setup flows',
  },
  agentAuthoring: {
    tools: ['read_skill_resource'],
    origins: MESSAGE_ONLY,
    notScheduled: 'never: it reads the Agent authoring skill, which sets up Agents with a person',
  },
  liveTurn: {
    tools: ['reply_in_thread', 'stream_answer', 'read_slack_file', 'hand_off_to_agent'],
    origins: MESSAGE_ONLY,
    notScheduled: 'not applicable: a mid-run reply, a streamed answer, the current upload and the front desk need a live message',
  },
} as const satisfies Record<string, SlackRunFamily>;

export type SlackRunFamilyName = keyof typeof SLACK_RUN_FAMILIES;

export function slackRunAdmits(family: SlackRunFamilyName, origin: SlackRunOrigin): boolean {
  return (SLACK_RUN_FAMILIES[family].origins as readonly SlackRunOrigin[]).includes(origin);
}

/** The native Lists tools a run of `origin` mounts, for its capability declaration. */
export function slackRunListToolNames(origin: SlackRunOrigin): ListToolName[] {
  return admittedTools(origin, ['listReads', 'listWrites'], SLACK_LIST_TOOL_NAMES);
}

function admittedTools<T extends string>(origin: SlackRunOrigin, families: readonly SlackRunFamilyName[], all: readonly T[]): T[] {
  return all.filter((name) => families.some((family) =>
    slackRunAdmits(family, origin) && (SLACK_RUN_FAMILIES[family].tools as readonly string[]).includes(name)));
}

/** A scheduled run's Slack activity descriptors; a live turn's come from its own list. */
export function scheduledSlackActivityDescriptors(): ActivityToolDescriptor[] {
  return (Object.keys(SLACK_RUN_FAMILIES) as SlackRunFamilyName[])
    .filter((family) => slackRunAdmits(family, 'schedule'))
    .flatMap((family) => SLACK_RUN_FAMILIES[family].tools.map((toolName) => ({
      toolName,
      descriptor: family === 'channelDiscovery'
        ? workspaceManagementSemanticDescriptor('discover_slack_channels')
        : semanticDescriptorForCoreTool(toolName),
    })));
}

/**
 * Mount the Slack families the table admits for this run's principal, in the
 * live turn's order. A live message mounts the management tools through
 * `mountManagement`, which includes channel discovery; any other origin
 * mounts channel discovery on its own. With `familyGuidance`, a run whose
 * system base lacks the Slack tool guidance gets each mounted family's.
 */
export function useSlackRunCapabilities(
  plan: RuntimePlanV2,
  principal: SlackRunPrincipal | undefined,
  options: {
    resolveEnv: () => Promise<PlatformEnv | undefined>;
    pageRead: () => boolean;
    mountManagement?: () => DeferredSlackManagementTools | undefined;
    familyGuidance?: boolean;
  },
): DeferredSlackManagementTools | undefined {
  if (!principal) return undefined;
  const { origin } = principal;
  const admits = (family: SlackRunFamilyName) => slackRunAdmits(family, origin);
  let management: DeferredSlackManagementTools | undefined;
  if (admits('managementChanges')) management = options.mountManagement?.();
  else if (admits('channelDiscovery')) {
    useTool(createDiscoverSlackChannelsTool(principalManagementSignal(principal), options.resolveEnv));
  }
  const listTools = slackRunListToolNames(origin);
  if (listTools.length) useSlackListsTools(plan, principal, options.resolveEnv, listTools);
  if (admits('reading')) useSlackReadingTools(plan, principal, options.resolveEnv);
  if (admits('groupDm')) useSlackGroupDmTool(plan, principal, options.resolveEnv);
  const canvasTools = admittedTools(origin, ['canvasRead', 'canvasWrites'], SLACK_CANVAS_TOOL_NAMES);
  if (canvasTools.length) useSlackCanvasTools(plan, principal, options.resolveEnv, canvasTools);
  if (admits('channelCreation')) useSlackCreateChannelTool(plan, principal, options.resolveEnv, options.pageRead);
  if (options.familyGuidance && plan.actorMembershipId) {
    const guidance = new Set((Object.keys(SLACK_RUN_FAMILIES) as SlackRunFamilyName[])
      .filter(admits)
      .flatMap((family) => (SLACK_RUN_FAMILIES[family] as SlackRunFamily).guidance ?? []));
    for (const text of guidance) useInstruction(text);
  }
  return management;
}
