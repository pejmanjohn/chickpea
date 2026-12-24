import type { AgentReply, ConversationStreamChunk } from '@flue/runtime';
import { REJECTED_TOOL } from '../agents/rejected-tool.ts';
import type { TurnWork } from '../observability/runtime-latency.ts';
import { SLACK_STREAM_ANSWER_TOOL_NAME } from './presentation-intent.ts';

// Only completed replies can attest to the next render's persisted tool state.
export function settledToolState(metadata: AgentReply['metadata']) {
  return {
    ...(typeof metadata?.fileRepairRequested === 'boolean' ? { fileRepairRequested: metadata.fileRepairRequested } : {}),
    ...(typeof metadata?.workspaceChangeToolsKept === 'boolean'
      ? { workspaceChangeToolsKept: metadata.workspaceChangeToolsKept } : {}),
  };
}

type ConversationMessage = Extract<ConversationStreamChunk, { type: 'message-appended' }>['message'];

/**
 * The distinct tools one submission called, its answer declaration aside. A
 * re-attached read replays the whole conversation, so only this submission's
 * messages count.
 */
export class SubmissionToolCalls {
  readonly #ids = new Set<string>();
  readonly #messageIds = new Set<string>();
  /** Model steps: each step's turn id; Flue folds every step into one message id. */
  readonly #steps = new Set<string>();
  /** Each tool call's own reported duration. */
  readonly #toolMs = new Map<string, number>();
  constructor(private readonly submissionId: string) {}

  get count(): number {
    return this.#ids.size;
  }

  /** The count a failed settlement records, so a replay decides with it; omitted when no tool ran. */
  settled(): { toolCallCount?: number } {
    return this.count > 0 ? { toolCallCount: this.count } : {};
  }

  /** Steps this observation saw start, tool calls, and the tools' summed durations. */
  work(): TurnWork {
    let toolMs = 0;
    for (const ms of this.#toolMs.values()) toolMs += ms;
    return { modelSteps: this.#steps.size, toolCalls: this.count, toolMs };
  }

  /** Whether the chunk changed the submission's work. */
  onEvent(chunk: ConversationStreamChunk): boolean {
    const before = this.#steps.size + this.#ids.size + this.#toolMs.size;
    if (chunk.type === 'message-started') {
      if (chunk.submissionId === this.submissionId) {
        this.#messageIds.add(chunk.messageId);
        this.#steps.add(chunk.turnId ?? chunk.messageId);
      }
    } else if (chunk.type === 'tool-input') {
      if (this.#messageIds.has(chunk.messageId)) this.#add(chunk.toolName, chunk.toolCallId);
    } else if (chunk.type === 'tool-output' || chunk.type === 'tool-output-error') {
      this.#timed(chunk.toolCallId, chunk.durationMs);
    } else if (chunk.type === 'conversation-reset') {
      for (const message of chunk.snapshot.messages) this.#observe(message);
    } else if (chunk.type === 'message-appended') {
      this.#observe(chunk.message);
    }
    return this.#steps.size + this.#ids.size + this.#toolMs.size !== before;
  }

  #observe(message: ConversationMessage): void {
    if (message.submissionId !== this.submissionId) return;
    for (const part of message.parts) {
      if (part.type !== 'dynamic-tool') continue;
      this.#add(part.toolName, part.toolCallId);
      if (part.state !== 'input-available') this.#timed(part.toolCallId, part.durationMs);
    }
  }

  #add(toolName: string, toolCallId: string): void {
    if (toolName !== SLACK_STREAM_ANSWER_TOOL_NAME && toolName !== REJECTED_TOOL) this.#ids.add(toolCallId);
  }

  #timed(toolCallId: string, durationMs: number | undefined): void {
    if (durationMs !== undefined && this.#ids.has(toolCallId)) this.#toolMs.set(toolCallId, durationMs);
  }
}
