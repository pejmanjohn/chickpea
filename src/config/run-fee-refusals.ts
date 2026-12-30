import type { SLACK_CANVAS_TOOL_NAMES } from '../slack/canvases/tools.ts';
import { SLACK_CREATE_CHANNEL_TOOL_NAME } from '../slack/channel-creation/tools.ts';
import { SLACK_GROUP_DM_TOOL_NAME } from '../slack/group-dm/tools.ts';
import type { SLACK_LIST_TOOL_NAMES } from '../slack/lists/tools.ts';
import { WEB_TOOL_NAMES } from '../web/names.ts';

type Refusal = (output: { status?: unknown; outcome?: unknown }) => boolean;

const notRead: Refusal = (output) => output.status === 'not_read';
const notWritten: Refusal = (output) => output.status === 'not_written';
const refused: Refusal = (output) => output.status === 'refused';

const SLACK_CANVAS_REFUSALS: Record<(typeof SLACK_CANVAS_TOOL_NAMES)[number], Refusal> = {
  read_slack_canvas: notRead,
  create_slack_canvas: notWritten,
  update_slack_canvas: notWritten,
};

const SLACK_LIST_REFUSALS: Record<(typeof SLACK_LIST_TOOL_NAMES)[number], Refusal> = {
  read_slack_list: notWritten,
  read_slack_list_item: notWritten,
  create_slack_list_item: notWritten,
  update_slack_list_item: notWritten,
  create_slack_task_list: notWritten,
  share_slack_list: notWritten,
};

const REFUSALS_BEFORE_WORK = new Map<string, Refusal>([
  ['read_slack_channel', notRead],
  [SLACK_GROUP_DM_TOOL_NAME, refused],
  [SLACK_CREATE_CHANNEL_TOOL_NAME, refused],
  ...Object.entries(SLACK_CANVAS_REFUSALS),
  ...Object.entries(SLACK_LIST_REFUSALS),
  ...WEB_TOOL_NAMES.map((name) => [name, (output: { outcome?: unknown }) => output.outcome === 'refused'] as const),
]);

export function hasPreWorkRefusal(toolName: string): boolean {
  return REFUSALS_BEFORE_WORK.has(toolName);
}

/** Check the tool's raw output. Any other shape charges, and the check never throws, which would lose the tool's result. */
export function refusedBeforeWork(toolName: string, output: unknown): boolean {
  const refusal = REFUSALS_BEFORE_WORK.get(toolName);
  if (!refusal) return false;
  if (typeof output !== 'string') return false;
  try {
    const parsed = JSON.parse(output) as unknown;
    return typeof parsed === 'object' && parsed !== null && refusal(parsed);
  } catch {
    return false;
  }
}
