/**
 * A scheduled run's durable Slack write ledgers, judged without their
 * content: which writes Slack confirmed, which it refused, and which may
 * have happened. Shared by the run's side-effect tracker and the store's
 * maintenance backstop, which reads the same settings rows.
 */
import { RUN_RECEIPT_KEY_PREFIXES } from '../slack/run-receipt-keys.ts';

export type LedgerWriteState = 'confirmed' | 'not_written' | 'uncertain';

export interface RunLedgerWrite {
  category: 'slack_list' | 'slack_group_dm' | 'slack_channel';
  state: LedgerWriteState;
  /** The tool call a List or canvas write belongs to. */
  toolCallId?: string;
}

const [LIST_PREFIX, GROUP_DM_PREFIX, CHANNEL_PREFIX] = RUN_RECEIPT_KEY_PREFIXES;

/** The settings keys a run's ledgers live under. */
export function runLedgerKeys(runKey: string): { list: string; groupDm: string; channel: string } {
  return { list: `${LIST_PREFIX}${runKey}`, groupDm: `${GROUP_DM_PREFIX}${runKey}`, channel: `${CHANNEL_PREFIX}${runKey}` };
}

/** Each write the ledgers hold. A malformed row is uncertain: it may name a write. */
export function runLedgerWrites(rows: { list?: string | undefined; groupDm?: string | undefined; channel?: string | undefined }): RunLedgerWrite[] {
  const writes: RunLedgerWrite[] = [];
  if (rows.list !== undefined) {
    const entries = parsed(rows.list)?.entries;
    if (!Array.isArray(entries)) writes.push({ category: 'slack_list', state: 'uncertain' });
    else for (const entry of entries as Array<Record<string, unknown>>) {
      const status = entry?.status;
      writes.push({
        category: 'slack_list',
        state: status === 'confirmed' ? 'confirmed' : status === 'failed' ? 'not_written' : 'uncertain',
        ...(typeof entry?.toolCallId === 'string' ? { toolCallId: entry.toolCallId } : {}),
      });
    }
  }
  for (const [category, raw, done, refused] of [
    ['slack_group_dm', rows.groupDm, 'posted', 'not_posted'],
    ['slack_channel', rows.channel, 'created', 'not_created'],
  ] as const) {
    if (raw === undefined) continue;
    const status = parsed(raw)?.status;
    writes.push({ category, state: status === done ? 'confirmed' : status === refused ? 'not_written' : 'uncertain' });
  }
  return writes;
}

/** Tools whose writes the ledgers record: a call they hold no write for sent none. */
export const LEDGERED_SLACK_TOOLS: ReadonlyMap<string, RunLedgerWrite['category']> = new Map([
  ['create_slack_list_item', 'slack_list'],
  ['update_slack_list_item', 'slack_list'],
  ['create_slack_task_list', 'slack_list'],
  ['share_slack_list', 'slack_list'],
  ['create_slack_canvas', 'slack_list'],
  ['update_slack_canvas', 'slack_list'],
  ['start_slack_group_dm', 'slack_group_dm'],
  ['create_slack_channel', 'slack_channel'],
]);

/**
 * Whether a frozen runtime plan mounts a write outside the Slack ledgers: an
 * MCP write tool, or a connector capability `writes` says is one. A run whose
 * stream was never observed can only have made those uncertain.
 */
export function planWritesOutsideLedgers(
  runtimePlan: unknown,
  writes: (capabilityId: string) => boolean,
): boolean {
  const plan = (runtimePlan ?? {}) as {
    mcpConnections?: Array<{ allowedTools?: unknown; readOnlyTools?: unknown }>;
    managedConnections?: Array<{ allowedCapabilities?: unknown }>;
  };
  const mcp = (plan.mcpConnections ?? []).some(({ allowedTools, readOnlyTools }) => Array.isArray(allowedTools) &&
    allowedTools.some((tool) => !(Array.isArray(readOnlyTools) && readOnlyTools.includes(tool))));
  const managed = (plan.managedConnections ?? []).some(({ allowedCapabilities }) => Array.isArray(allowedCapabilities) &&
    allowedCapabilities.some((id) => typeof id !== 'string' || writes(id)));
  return mcp || managed;
}

function parsed(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
