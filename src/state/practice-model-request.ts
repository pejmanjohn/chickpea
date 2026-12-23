import * as v from 'valibot';

import { readBoundedText } from '../http/bounded-body.ts';
import { sha256HexNode } from '../security/digest.ts';
import { practiceToolsDigest } from './linked-practice-driver.ts';

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_OUTPUT_TOKENS = 4096;

const text = v.string();
const status = v.exactOptional(v.literal('completed'));
export const inputItem = v.union([
  v.strictObject({
    type: v.literal('message'), id: text, role: v.picklist(['developer', 'user']),
    content: v.array(v.strictObject({ type: v.literal('input_text'), text })),
  }),
  v.strictObject({
    type: v.literal('message'), id: text, role: v.literal('assistant'), phase: v.literal('commentary'), status,
    content: v.array(v.strictObject({ type: v.literal('output_text'), text, annotations: v.exactOptional(v.strictTuple([])) })),
  }),
  v.strictObject({
    type: v.literal('reasoning'), id: text, encrypted_content: text, content: v.exactOptional(v.null()),
    summary: v.array(v.strictObject({ type: v.literal('summary_text'), text })),
  }),
  v.strictObject({ type: v.literal('function_call'), id: text, name: text, arguments: text, call_id: text, status }),
  v.strictObject({ type: v.literal('function_call_output'), id: text, call_id: text, output: text }),
]);
const tool = v.variant('type', [
  v.object({ type: v.literal('namespace'), name: v.literal('message_user') }),
  v.strictObject({
    type: v.literal('function'), name: text, description: text, strict: v.literal(false),
    parameters: v.record(text, v.unknown()),
  }),
]);
const requestBody = v.strictObject({
  model: text, stream: v.literal(true), store: v.literal(false),
  input: v.pipe(v.array(inputItem), v.nonEmpty()),
  reasoning: v.strictObject({ effort: text, summary: v.literal('auto') }),
  max_output_tokens: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(MAX_OUTPUT_TOKENS))),
  tools: v.optional(v.array(tool), []), tool_choice: v.optional(v.literal('auto')),
  parallel_tool_calls: v.optional(v.boolean()),
  include: v.optional(v.strictTuple([v.literal('reasoning.encrypted_content')])),
  prompt_cache_key: v.optional(text), client_metadata: v.optional(v.record(text, text)),
});

export type PracticeModelRequest = {
  wire: string; digest: string; requestBytes: number; outputLimit: number;
  model: string; effort: string; toolsDigest: string;
  input: v.InferOutput<typeof requestBody>['input'];
};

export type RequestRejection = 'bytes' | 'body' | 'settings' | 'authority' | 'step' | 'opening' | 'history'
  | 'outcome' | 'retry_limit' | 'changed_retry';

export async function practiceModelRequest(request: Request, options?: {
  slackTools: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[];
}): Promise<PracticeModelRequest | RequestRejection> {
  const oversized = new Error('Practice request too large.');
  let input: unknown;
  try {
    const raw = await readBoundedText(new Response(request.body, { headers: request.headers }), {
      maxBytes: MAX_REQUEST_BYTES, onOversize: () => oversized, fatalDecoder: true, signal: AbortSignal.timeout(5000),
    });
    input = JSON.parse(raw);
  } catch (error) {
    return error === oversized ? 'bytes' : 'body';
  }
  try {
    const body = v.parse(requestBody, input, { abortEarly: true });
    const tools = body.tools.filter((entry) => entry.type === 'function');
    const names = new Set(tools.map((entry) => entry.name));
    if (options) {
      // Codex omits schema constraints such as pattern and minLength. Flue owns the Slack definitions.
      if (tools.length !== options.slackTools.length || names.size !== tools.length) return 'settings';
      for (const [index, entry] of tools.entries()) {
        const expected = options.slackTools[index]!;
        if (entry.name !== expected.name || entry.description !== expected.description) return 'settings';
        entry.parameters = expected.inputSchema;
      }
    }
    if (body.input.some((item) => item.type === 'function_call' && !names.has(item.name))) {
      return 'settings';
    }
    const toolsDigest = practiceToolsDigest(tools.map(({ name, description, parameters }) =>
      ({ name, description, inputSchema: parameters })));
    const outputLimit = body.max_output_tokens ?? MAX_OUTPUT_TOKENS;
    const wire = JSON.stringify({
      model: body.model, input: body.input, stream: true, store: false, reasoning: body.reasoning,
      max_output_tokens: outputLimit, tools, tool_choice: 'auto', parallel_tool_calls: false, include: body.include,
    });
    const requestBytes = new TextEncoder().encode(wire).byteLength;
    if (requestBytes > MAX_REQUEST_BYTES) return 'bytes';
    return { wire, digest: sha256HexNode(wire), requestBytes, outputLimit, input: body.input,
      model: body.model, effort: body.reasoning.effort, toolsDigest };
  } catch {
    return 'settings';
  }
}
