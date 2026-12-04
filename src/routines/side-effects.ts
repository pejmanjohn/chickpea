/**
 * What one scheduled run changed outside Chickpea. Reads never make an
 * outcome uncertain; the run's Slack write ledgers decide the writes they
 * record; any other tool is a confirmed write once it returned, and an
 * uncertain one when it started without returning or returned an error.
 * Loaded on first use (routines/execution.ts).
 */
import type { ConversationStreamChunk } from '@flue/runtime';

import type { SettingsStore } from '../config/settings-store.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../connections/catalog/index.ts';
import type { RoutineSideEffectSummary } from './recovery-types.ts';
import {
  LEDGERED_SLACK_TOOLS,
  planWritesOutsideLedgers,
  runLedgerKeys,
  runLedgerWrites,
} from './side-effect-ledgers.ts';

/**
 * Chickpea's own tools that only read, stage what the result posts (the host
 * posts it), or change only Chickpea's own state for this run. Sandbox and
 * workspace commands, browser actions, card updates, connector and MCP
 * writes, and the ledgered Slack writes are not here.
 */
const READ_ONLY_TOOLS = new Set([
  'submit_routine_result',
  'read_slack_thread', 'read_slack_channel', 'read_slack_file', 'read_slack_list', 'read_slack_list_item',
  'read_slack_canvas', 'lookup_slack_user', 'discover_slack_channels',
  'web_search', 'read_web_page',
  'present_cards', 'present_chart', 'present_details', 'present_table',
  'ask_user', 'offer_actions', 'request_form',
  'read_skill_resource', 'activate_skill',
  'read', 'grep', 'glob',
  'workspace', 'workspace_open', 'workspace_list', 'workspace_close', 'workspace_read', 'workspace_list_files',
  'inspect_workspace', 'inspect_memory', 'inspect_routines', 'inspect_connection', 'get_operation',
  'browser_open', 'browser_snapshot', 'browser_look', 'browser_screenshot', 'browser_recording',
  'generate_image', 'recover_image', 'post_artifact', 'update_agent_memory',
]);

/** A tool's own answer that it proposed the change, or did not make it. */
const NOT_EXECUTED = new Set(['proposal', 'proposed', 'pending_approval', 'declined', 'refused', 'not_executed']);

type CallState = 'started' | 'returned' | 'errored';

interface ObservedCall {
  toolName: string;
  state: CallState;
  executed: boolean;
}

interface ToolPlan {
  mcpConnections?: Array<{ id?: unknown; readOnlyTools?: unknown }>;
  managedConnections?: Array<{ allowedCapabilities?: unknown }>;
}

export class RoutineSideEffectTracker {
  readonly #messageIds = new Set<string>();
  readonly #calls = new Map<string, ObservedCall>();
  readonly #readOnly: ReadonlySet<string>;
  #observed = false;

  constructor(
    private readonly submissionId: string,
    private readonly runtimePlan: unknown,
  ) {
    this.#readOnly = readOnlyToolNames(runtimePlan);
  }

  /** Tool calls other than the result tool, as the settlement's `toolCallCount` has always counted them. */
  get toolCallCount(): number {
    let count = 0;
    for (const call of this.#calls.values()) if (call.toolName !== 'submit_routine_result') count += 1;
    return count;
  }

  observe(chunk: ConversationStreamChunk): void {
    switch (chunk.type) {
      case 'message-started':
        if (chunk.submissionId === this.submissionId) {
          this.#observed = true;
          this.#messageIds.add(chunk.messageId);
        }
        return;
      case 'tool-input':
        // A message of another submission is not this run's; one before any start is.
        if (this.#messageIds.size && chunk.messageId && !this.#messageIds.has(chunk.messageId)) return;
        this.#observed = true;
        this.#record(chunk.toolCallId, chunk.toolName, 'started');
        return;
      case 'tool-output': {
        const call = this.#calls.get(chunk.toolCallId);
        if (call) this.#record(chunk.toolCallId, call.toolName, 'returned', executed(chunk.output));
        return;
      }
      case 'tool-output-error': {
        const call = this.#calls.get(chunk.toolCallId);
        if (call) this.#record(chunk.toolCallId, call.toolName, 'errored');
        return;
      }
      case 'conversation-reset':
        for (const message of chunk.snapshot.messages) this.#observeMessage(message);
        return;
      case 'message-appended':
        this.#observeMessage(chunk.message);
        return;
      default:
        return;
    }
  }

  /** Reconcile the observed calls with the run's durable Slack ledgers. */
  async summarize(settings: Pick<SettingsStore, 'getSetting'>, runKey: string): Promise<RoutineSideEffectSummary> {
    const keys = runLedgerKeys(runKey);
    const [list, groupDm, channel] = await Promise.all([
      settings.getSetting(keys.list), settings.getSetting(keys.groupDm), settings.getSetting(keys.channel),
    ]);
    let confirmedWrites = 0;
    let uncertainWrites = 0;
    const categories = new Set<string>();
    const uncertainCategories = new Set<string>();
    const count = (category: string, state: 'confirmed' | 'not_written' | 'uncertain') => {
      if (state === 'not_written') return;
      categories.add(category);
      if (state === 'confirmed') confirmedWrites += 1;
      else {
        uncertainWrites += 1;
        uncertainCategories.add(category);
      }
    };
    for (const write of runLedgerWrites({ list, groupDm, channel })) count(write.category, write.state);
    for (const call of this.#calls.values()) {
      if (this.#readOnly.has(call.toolName) || LEDGERED_SLACK_TOOLS.has(call.toolName)) continue;
      count(toolCategory(call.toolName),
        call.state === 'returned' ? (call.executed ? 'confirmed' : 'not_written') : 'uncertain');
    }
    // A stream never seen may still have written outside the ledgers, if the plan let it.
    if (!this.#observed && planWritesOutsideLedgers(this.runtimePlan, connectorCapabilityWrites)) {
      count('unobserved', 'uncertain');
    }
    return {
      confirmedWrites, uncertainWrites, categories: [...categories].sort(),
      ...(uncertainWrites > 0 ? { uncertainCategories: [...uncertainCategories].sort() } : {}),
    };
  }

  #observeMessage(message: { submissionId?: string; parts: ReadonlyArray<Record<string, unknown>> }): void {
    if (message.submissionId !== undefined && message.submissionId !== this.submissionId) return;
    this.#observed = true;
    for (const part of message.parts) {
      if (part.type !== 'dynamic-tool' || typeof part.toolName !== 'string' || typeof part.toolCallId !== 'string') continue;
      const state: CallState = part.state === 'output-available' ? 'returned'
        : part.state === 'output-error' ? 'errored'
        : 'started';
      this.#record(part.toolCallId, part.toolName, state, state === 'returned' ? executed(part.output) : true);
    }
  }

  /** A call only moves forward: a replayed snapshot never undoes a returned output. */
  #record(toolCallId: string, toolName: string, state: CallState, didExecute = true): void {
    const previous = this.#calls.get(toolCallId);
    if (previous && previous.state !== 'started' && state === 'started') return;
    this.#calls.set(toolCallId, { toolName, state, executed: didExecute });
  }
}

/** The plan's read-only tools: Chickpea's own, MCP `readOnlyTools`, and connector reads. */
function readOnlyToolNames(runtimePlan: unknown): ReadonlySet<string> {
  const plan = (runtimePlan ?? {}) as ToolPlan;
  const names = new Set(READ_ONLY_TOOLS);
  for (const connection of plan.mcpConnections ?? []) {
    if (typeof connection.id !== 'string' || !Array.isArray(connection.readOnlyTools)) continue;
    for (const tool of connection.readOnlyTools) {
      if (typeof tool === 'string') names.add(`mcp__${mcpToolNamePart(connection.id)}__${tool}`);
    }
  }
  for (const connection of plan.managedConnections ?? []) {
    if (!Array.isArray(connection.allowedCapabilities)) continue;
    for (const id of connection.allowedCapabilities) {
      const capability = typeof id === 'string' ? MANAGED_CONNECTOR_CATALOG.capability(id) : undefined;
      if (capability?.effect === 'read' && capability.toolName) names.add(capability.toolName);
    }
  }
  return names;
}

function connectorCapabilityWrites(id: string): boolean {
  return MANAGED_CONNECTOR_CATALOG.capability(id)?.effect !== 'read';
}

function toolCategory(toolName: string): string {
  return toolName.startsWith('mcp__') ? 'mcp'
    : MANAGED_CONNECTOR_CATALOG.capabilityForToolName(toolName) ? 'connector'
    : 'other';
}

/** Flue names MCP tools `mcp__<server>__<tool>` with a sanitized server id (activity/status.ts). */
function mcpToolNamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'unnamed';
}

function executed(output: unknown): boolean {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return true;
  const record = output as Record<string, unknown>;
  return ![record.status, record.outcome, record.kind].some((value) => typeof value === 'string' && NOT_EXECUTED.has(value));
}
