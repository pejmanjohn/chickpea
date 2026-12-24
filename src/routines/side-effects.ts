/**
 * What one run changed outside Chickpea, as the run's own stream shows it.
 * Reads never make an outcome uncertain; the run's Slack write ledgers decide
 * the writes they record; any other tool is a confirmed write once it
 * returned, and an uncertain one when it started without returning or
 * returned an error. A connection request is read from its own input and
 * output: a GET or HEAD read, a refusal that sent nothing wrote nothing, and
 * an HTTP error or a request that did not complete left its write uncertain.
 * The same calls, one by one, are the run's steps (docs/design/run-steps.md).
 * Loaded on first use (routines/execution.ts, slack/run-turn.ts).
 */
import type { ConversationStreamChunk } from '@flue/runtime';

import { practiceName, readService, stepNames, type StepNamePlan } from '../agents/practice-steps.ts';
import { mountedMcpToolPrefix } from '../config/mcp-tool-name.ts';
import { isCutMcpResult } from '../config/mcp-tool-result-bound.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../connections/catalog/index.ts';
import { CONNECTION_REQUEST_TOOL_NAME } from '../connections/request-tool.ts';
import {
  RUN_STEP_READ_MOST,
  RUN_STEP_TOOL_NAME,
  RUN_STEP_UNNAMED_TOOL,
  RUN_STEPS_JSON_BYTES,
  RUN_STEPS_MOST,
  type RunStep,
  type RunStepsSummary,
} from '../usage/types.ts';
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
 * writes, and the ledgered Slack writes are not here. A live turn mounts
 * tools a schedule does not; tests/test-turn-mounts.test.ts holds every
 * mounted tool to this set or to its list of writes.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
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
  'export_workspace_recipe', 'preview_workspace_recipe',
  'browser_open', 'browser_snapshot', 'browser_look', 'browser_screenshot', 'browser_recording',
  'generate_image', 'recover_image', 'post_artifact', 'update_agent_memory',
  // A mid-run reply, the streamed answer and a handoff are the run's own words, which the ask and reply rules show.
  'reply_in_thread', 'stream_answer', 'hand_off_to_agent',
]);

/** A tool's own answer that it proposed the change, or did not make it. */
const NOT_EXECUTED = new Set(['proposal', 'proposed', 'pending_approval', 'declined', 'refused', 'not_executed']);
/** A connection request that only read, as the tool itself holds its method to (connections/request-tool.ts). */
const READ_METHODS = new Set(['GET', 'HEAD']);

type CallState = 'started' | 'returned' | 'errored';
/** What a returned call's output said of its write. */
type Answer = 'executed' | 'not_executed' | 'not_allowed' | 'uncertain';

interface ObservedCall {
  toolName: string;
  state: CallState;
  answer: Answer;
  /** A read: one of Chickpea's own, a marked MCP read, a connector read, or a GET or HEAD request. */
  read: boolean;
  responseCut?: 'saved' | 'partial';
  /** The step's names, resolved from the call's input when it started; the input itself is not kept. */
  service: string | undefined;
  tool: string;
}

interface ToolPlan extends StepNamePlan {
  mcpConnections?: StepNamePlan['mcpConnections'] & Array<{ id?: unknown; readOnlyTools?: unknown; writeTools?: unknown }>;
}

export class RoutineSideEffectTracker {
  readonly #messageIds = new Set<string>();
  readonly #calls = new Map<string, ObservedCall>();
  readonly #readOnly: ReadonlySet<string>;
  /** MCP tools a person marked as writes, or whose server said so: a returned call of any other MCP tool may have written. */
  readonly #markedWrites: ReadonlySet<string>;
  readonly #plan: ToolPlan;
  #observed = false;

  constructor(
    private readonly submissionId: string,
    private readonly runtimePlan: unknown,
  ) {
    this.#plan = (runtimePlan ?? {}) as ToolPlan;
    this.#readOnly = readOnlyToolNames(this.#plan);
    this.#markedWrites = mcpToolNames(this.#plan, 'writeTools');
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
        this.#record(chunk.toolCallId, chunk.toolName, chunk.input, 'started');
        return;
      case 'tool-output': {
        const call = this.#calls.get(chunk.toolCallId);
        if (call) this.#returned(call, chunk.output);
        return;
      }
      case 'tool-output-error': {
        const call = this.#calls.get(chunk.toolCallId);
        if (call) this.#settle(call, 'errored', 'uncertain');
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

  /**
   * The settled history of a run whose stream was never observed, such as a
   * replayed settlement. The history holds the conversation's earlier runs
   * too, so only a message stamped with this run's submission is its own.
   */
  observeHistory(snapshot: { messages: ReadonlyArray<{ submissionId?: string; parts: ReadonlyArray<Record<string, unknown>> }> }): void {
    for (const message of snapshot.messages) if (message.submissionId === this.submissionId) this.#observeMessage(message);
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
      if (call.read || LEDGERED_SLACK_TOOLS.has(call.toolName)) continue;
      count(toolCategory(call.toolName), writeState(call));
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

  /**
   * The run's write steps, in call order, and the services its reads
   * returned from. A step's `wrote` is this tracker's verdict on its call:
   * `yes` and `unknown` are the calls `summarize` counts as confirmed and
   * uncertain writes, `no` the calls it reads as not written. One exception:
   * a ledgered Slack tool is counted from its ledger, and its step keeps the
   * call's own state. An MCP tool nobody marked is counted as a confirmed
   * write, the conservative reading for a schedule, and its step reads
   * `unknown`: no mark says whether the tool writes. A stream never seen,
   * such as a reattached observer's, has no steps to tell: undefined, and
   * the run reads as not kept rather than as one that wrote nothing.
   */
  steps(): RunStepsSummary | undefined {
    if (!this.#observed) return undefined;
    const read = new Set<string>();
    const steps: RunStep[] = [];
    let moreSteps = 0;
    for (const call of this.#calls.values()) {
      if (call.read) {
        if (call.state === 'returned' && call.service) read.add(call.service);
        if (!call.responseCut) continue;
      }
      steps.push(this.#step(call));
      if (steps.length > RUN_STEPS_MOST) {
        dropLastStep(steps);
        moreSteps += 1;
      }
    }
    // Long names list fewer steps: the row stays under its bound, and every step past it is counted.
    while (steps.length > 0 && stepsBytes(steps) > RUN_STEPS_JSON_BYTES) {
      dropLastStep(steps);
      moreSteps += 1;
    }
    return { steps, moreSteps, read: [...read].slice(0, RUN_STEP_READ_MOST) };
  }

  #step(call: ObservedCall): RunStep {
    const named = { kind: 'tool' as const, ...(call.service === undefined ? {} : { service: call.service }), tool: call.tool };
    if (call.read && call.responseCut) {
      const read = { ...named, wrote: 'no' as const, responseCut: call.responseCut };
      return call.answer === 'executed' ? { ...read, outcome: 'ok' } : { ...read, outcome: 'failed', reason: 'failed' };
    }
    if (call.state === 'started') return { ...named, outcome: 'unknown', reason: 'unknown', wrote: 'unknown' };
    if (call.state === 'errored') return { ...named, outcome: 'failed', reason: 'failed', wrote: 'unknown' };
    switch (call.answer) {
      case 'not_allowed': return { ...named, outcome: 'refused', reason: 'not_allowed', wrote: 'no' };
      case 'not_executed': return { ...named, outcome: 'refused', reason: 'not_executed', wrote: 'no' };
      case 'uncertain': return { ...named, outcome: 'failed', reason: 'failed', wrote: 'unknown' };
      case 'executed':
        return { ...named, outcome: 'ok', wrote: call.toolName.startsWith('mcp__') && !this.#markedWrites.has(call.toolName) ? 'unknown' : 'yes' };
    }
  }

  #observeMessage(message: { submissionId?: string; parts: ReadonlyArray<Record<string, unknown>> }): void {
    if (message.submissionId !== undefined && message.submissionId !== this.submissionId) return;
    this.#observed = true;
    for (const part of message.parts) {
      if (part.type !== 'dynamic-tool' || typeof part.toolName !== 'string' || typeof part.toolCallId !== 'string') continue;
      const call = this.#record(part.toolCallId, part.toolName, part.input, 'started');
      if (part.state === 'output-available') this.#returned(call, part.output);
      else if (part.state === 'output-error') this.#settle(call, 'errored', 'uncertain');
    }
  }

  /** A call is recorded once, when it starts; a replayed snapshot never undoes what it returned. */
  #record(toolCallId: string, toolName: string, input: unknown, state: CallState): ObservedCall {
    const previous = this.#calls.get(toolCallId);
    if (previous) return previous;
    const names = stepNames(this.#plan, { toolName, input });
    const call: ObservedCall = {
      toolName,
      state,
      answer: 'executed',
      read: this.#readOnly.has(toolName) || (toolName === CONNECTION_REQUEST_TOOL_NAME && READ_METHODS.has(requestMethod(input))),
      service: names.service === undefined ? undefined : practiceName(names.service),
      tool: RUN_STEP_TOOL_NAME.test(names.tool) ? names.tool : RUN_STEP_UNNAMED_TOOL,
    };
    if (call.read && call.service === undefined) {
      const service = readService(this.#plan, { toolName, input });
      if (service !== undefined) call.service = practiceName(service);
    }
    this.#calls.set(toolCallId, call);
    return call;
  }

  #returned(call: ObservedCall, output: unknown): void {
    if (call.state !== 'started') return;
    if (call.read && call.toolName.startsWith('mcp__') && isCutMcpResult(output)) call.responseCut = 'partial';
    if (call.read && (call.toolName === CONNECTION_REQUEST_TOOL_NAME || MANAGED_CONNECTOR_CATALOG.capabilityForToolName(call.toolName))) {
      const cut = cutResponse(output);
      if (cut) call.responseCut = cut;
    }
    this.#settle(call, 'returned', answered(call.toolName, output));
  }

  /** A call only moves forward: a replayed snapshot never undoes a returned output. */
  #settle(call: ObservedCall, state: Exclude<CallState, 'started'>, answer: Answer): void {
    if (call.state !== 'started') return;
    call.state = state;
    call.answer = answer;
  }
}

const encoder = new TextEncoder();

/** Preserve the order and priority of writes when a run has many cut reads. */
function dropLastStep(steps: RunStep[]) {
  steps.splice(steps.findLastIndex(step => step.responseCut !== undefined), 1);
}

function cutResponse(output: unknown): RunStep['responseCut'] {
  if (typeof output === 'string' && output.includes('"responseTruncated"')) {
    try { output = JSON.parse(output); } catch { return undefined; }
  }
  if (typeof output !== 'object' || !output || !('responseTruncated' in output) || output.responseTruncated !== true) return undefined;
  return 'savedTo' in output && typeof output.savedTo === 'string' ? 'saved' : 'partial';
}

function stepsBytes(steps: readonly RunStep[]): number {
  return encoder.encode(JSON.stringify(steps)).byteLength;
}

/** How `summarize` counts one call that is not a read and not ledgered. */
function writeState(call: ObservedCall): 'confirmed' | 'not_written' | 'uncertain' {
  if (call.state !== 'returned') return 'uncertain';
  switch (call.answer) {
    case 'executed': return 'confirmed';
    case 'uncertain': return 'uncertain';
    default: return 'not_written';
  }
}

/** The plan's read-only tools: Chickpea's own, MCP `readOnlyTools`, and connector reads. */
function readOnlyToolNames(plan: ToolPlan): ReadonlySet<string> {
  const names = new Set([...READ_ONLY_TOOLS, ...mcpToolNames(plan, 'readOnlyTools')]);
  for (const connection of plan.managedConnections ?? []) {
    if (!Array.isArray(connection.allowedCapabilities)) continue;
    for (const id of connection.allowedCapabilities) {
      const capability = typeof id === 'string' ? MANAGED_CONNECTOR_CATALOG.capability(id) : undefined;
      if (capability?.effect === 'read' && capability.toolName) names.add(capability.toolName);
    }
  }
  return names;
}

function mcpToolNames(plan: ToolPlan, list: 'readOnlyTools' | 'writeTools'): ReadonlySet<string> {
  const names = new Set<string>();
  for (const connection of plan.mcpConnections ?? []) {
    const tools: unknown = connection[list];
    if (typeof connection.id !== 'string' || !Array.isArray(tools)) continue;
    for (const tool of tools) {
      if (typeof tool === 'string') names.add(`${mountedMcpToolPrefix(connection.id)}${tool}`);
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

/** The method a request asked for: GET when it named none, as the tool defaults; a `request` the tool knows not is no read. */
function requestMethod(input: unknown): string {
  const method = typeof input === 'object' && input !== null ? (input as { method?: unknown }).method : undefined;
  return method === undefined ? 'GET' : typeof method === 'string' ? method : 'request';
}

/**
 * What a returned call said of its write. A connection request says so
 * itself: `sent: false` left nothing (`failed` excepted, where nothing is
 * known), and an HTTP error status leaves the write uncertain. Any other
 * tool wrote unless its status says it proposed or declined.
 */
function answered(toolName: string, output: unknown): Answer {
  const record = output && typeof output === 'object' && !Array.isArray(output) ? output as Record<string, unknown> : undefined;
  if (toolName === CONNECTION_REQUEST_TOOL_NAME) {
    if (record?.sent === false) return record.reason === 'failed' ? 'uncertain' : 'not_allowed';
    if (record?.ok === false && (typeof record.status === 'number' || record.reason === 'response_too_large')) return 'uncertain';
    return 'executed';
  }
  if (!record) return 'executed';
  return [record.status, record.outcome, record.kind].some((value) => typeof value === 'string' && NOT_EXECUTED.has(value))
    ? 'not_executed'
    : 'executed';
}
