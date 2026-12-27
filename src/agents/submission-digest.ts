import { submissionFields } from '../observability/engine-log.ts';
import * as v from 'valibot';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { LinkRequest } from '../sandbox/native/practice-worker.ts';

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function userSignal({ tagName, type, attributes, body }: {
  tagName: string; type: string; attributes: Record<string, string>; body: string;
}) {
  const header = Object.entries({ type, ...attributes })
    .map(([name, value]) => ` ${name}="${xml(value).replaceAll('"', '&quot;')}"`).join('');
  return `<${tagName}${header}>\n${xml(body)}\n</${tagName}>`;
}

export interface Submission {
  instructions: string;
  tools: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[];
  user: string;
  history?: import('../sandbox/native/thread-history.ts').ThreadHistory;
  signals: {
    harness: string; model: string; effort: import('../config/model-effort.ts').ModelEffort | null;
    maxOutputTokens?: number; maxThinkingTokens?: number; clientWindow?: number; streamAnswer?: true;
  };
}

// JSON object key order is immaterial. Array order (including tool order) is part of the contract.
export function canonicalSubmissionPart(value: unknown): string {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);
}

export function submissionDigests({ instructions, tools, user, history, signals }: Submission) {
  const hash = (part: unknown) => sha256HexNode(canonicalSubmissionPart(part));
  return {
    instructions: hash(instructions), tools: hash(tools), user: hash(history ? { user, history } : user), signals: hash(signals),
    roster: hash(tools.map(tool => tool.name).sort()),
    order: hash(tools.map(tool => tool.name)), schemas: hash(tools.map(tool => tool.inputSchema)),
  };
}

export type Digests = ReturnType<typeof submissionDigests>;

export function compareSubmission(early: Digests, actual: Digests) {
  const match = {
    instructions: early.instructions === actual.instructions, tools: early.tools === actual.tools,
    user: early.user === actual.user, signals: early.signals === actual.signals,
  };
  const mismatch = !match.instructions ? 'instructions'
    : early.roster !== actual.roster ? 'tool_roster'
    : early.order !== actual.order ? 'tool_order'
    : early.schemas !== actual.schemas ? 'tool_schema'
    : !match.tools ? 'tool_description'
    : !match.user ? 'user' : !match.signals ? 'signals' : 'none';
  return { match, mismatch };
}

// Personal connection, thread files, board, browser and API connection
// remain readable from older staged shadows.
const reason = v.picklist([
  'thread_history', 'static_if_same_build', 'unbound_instance', 'file_repair', 'unverified_version',
  'static', 'remote_mcp', 'managed_connector', 'personal_connection', 'attachment', 'thread_files',
  'thread_memory', 'thread_change_tools', 'board', 'browser', 'api_connection', 'unsupported_delivery',
  'render_failed', 'load_failed',
]);
export type ShadowReason = v.InferOutput<typeof reason>;
const hex = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const duration = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const shadow = v.object({
  reason, lastInputAt: duration, renderMs: duration,
  digests: v.optional(v.object({ instructions: hex, tools: hex, user: hex, signals: hex, roster: hex, order: hex, schemas: hex })),
});
export type SubmissionShadow = v.InferOutput<typeof shadow>;

export function parseSubmissionShadow(value: unknown): SubmissionShadow {
  return v.parse(shadow, value);
}

export function commandDigests(job: LinkRequest['job'], command: Extract<LinkRequest['command'], { kind: 'start' }>) {
  const { instructions, message, history, reads, effort, maxOutputTokens, maxThinkingTokens, clientWindow } = command.turn;
  return submissionDigests({
    instructions, tools: reads, user: message, ...(history ? { history } : {}),
    signals: { harness: job.harness, model: job.model, effort: effort ?? null, ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(clientWindow ? { clientWindow } : {}),
      ...(maxThinkingTokens ? { maxThinkingTokens } : {}), ...(command.streamAnswer ? { streamAnswer: true } : {}) },
  });
}

// Treat the staged extension as untrusted. Never echo an unvalidated value, including errors.
export function recordSubmission(turnJobId: string, staged: unknown, job: LinkRequest['job'],
  command: Extract<LinkRequest['command'], { kind: 'start' }>, submissionId?: string) {
  const base = { ...submissionFields(submissionId), event: 'chickpea.native_engine.submission_shadow', turnRef: opaqueTurnRef(turnJobId) };
  if (staged === null) return console.info({ ...base, mismatch: 'missing_shadow' });
  let record;
  try {
    const { lastInputAt, renderMs, reason, digests } = parseSubmissionShadow(staged);
    const actual = commandDigests(job, command);
    record = {
      ...base, lastInputAt, renderMs, reason, static: reason === 'static',
      ...(digests ? compareSubmission(digests, actual) : { mismatch: 'unavailable' }),
    };
  } catch {
    record = { ...base, mismatch: 'capture_failed' };
  }
  console.info(record);
}
