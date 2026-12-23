import * as v from 'valibot';

import { canonicalJson } from '../management/contracts.ts';
import { sha256HexNode } from '../security/digest.ts';
import { codexOpening } from './practice-codex-opening.ts';
import { inputItem, type PracticeModelRequest } from './practice-model-request.ts';

type Input = PracticeModelRequest['input'];
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const digest = v.pipe(v.string(), v.hexadecimal(), v.length(64));
const proof = v.pipe(v.string(), v.parseJson(), v.variant('kind', [
  v.strictObject({ kind: v.literal('opening'), openedAt: count, expected: digest }),
  v.strictObject({ kind: v.literal('requested'), reads: count, seq: count, prefix: digest, call: digest }),
  v.strictObject({ kind: v.literal('returned'), reads: count, expected: digest }),
  v.strictObject({ kind: v.literal('answer'), expected: digest }),
]));

function hash(...values: unknown[]) {
  return sha256HexNode(canonicalJson(values));
}

export function openingProof(id: string, instructions: string, message: string, contextDigest: string) {
  return JSON.stringify({ kind: 'opening', openedAt: Date.now(), expected: hash(id, instructions, message, contextDigest) });
}

const finalMessage = v.strictObject({
  type: v.literal('message'), id: v.string(), role: v.literal('assistant'), phase: v.literal('final_answer'),
  status: v.exactOptional(v.literal('completed')),
  content: v.array(v.strictObject({
    type: v.literal('output_text'), text: v.string(), annotations: v.exactOptional(v.strictTuple([])),
    logprobs: v.exactOptional(v.strictTuple([])),
  })),
});

// Codex 0.177.1 omits empty reasoning content on replay and sends null for an absent field.
function codexReplay(item: unknown) {
  if (!item || typeof item !== 'object' || !('type' in item) || item.type !== 'reasoning') return item;
  if (!('content' in item)) return { ...item, content: null };
  const { content, ...rest } = item;
  return Array.isArray(content) && content.length === 0 ? rest : item;
}

export function completionProof(id: string, requestId: string, seq: number, reads: number, input: Input, output: unknown[]) {
  const parsed = v.safeParse(v.array(v.union([inputItem, finalMessage])), output.map(codexReplay), { abortEarly: true });
  if (!parsed.success) return;
  const items = parsed.output;
  if (items.slice(0, -1).some((item) => item.type !== 'reasoning' &&
      !(item.type === 'message' && item.role === 'assistant' && item.phase === 'commentary'))) return;
  const last = items.at(-1);
  if (last?.type === 'message' && last.role === 'assistant' && last.phase === 'final_answer') {
    const text = last.content.map((part) => part.text).join('');
    if (!text.trim()) return;
    return { kind: 'answer' as const, expected: hash(id, requestId, text) };
  }
  if (last?.type !== 'function_call' || !last.call_id) return;
  const args = v.parse(v.record(v.string(), v.unknown()), JSON.parse(last.arguments));
  return {
    kind: 'requested', reads, seq, prefix: hash(id, [...input, ...items]),
    call: hash(id, last.call_id, last.name, args),
  } as const;
}

export function matchesAnswer(id: string, requestId: string, stored: unknown, text: string) {
  const parsed = v.safeParse(proof, stored);
  return parsed.success && parsed.output.kind === 'answer' && parsed.output.expected === hash(id, requestId, text);
}

export function readyProof(id: string, requests: string, answer: string) {
  return JSON.stringify({ kind: 'ready', expected: hash('ready', id, requests, answer) });
}

export function bindResult(id: string, stored: string, reads: number, seq: number,
  callId: string, name: string, args: Record<string, unknown>) {
  const saved = v.parse(proof, stored);
  if (saved.kind === 'opening') throw new Error('Missing practice call.');
  if (saved.kind !== 'requested' || saved.reads !== reads || seq <= saved.seq ||
      saved.call !== hash(id, callId, name, args)) throw new Error('Unexpected practice read.');
  return (output: string) => JSON.stringify({
    kind: 'returned', reads: reads + 1, expected: hash(saved.prefix, callId, output),
  });
}

export function matchesHistory(id: string, stored: unknown, reads: number, input: Input, contextDigest: string) {
  const parsed = v.safeParse(proof, stored);
  if (!parsed.success) return false;
  const saved = parsed.output;
  if (reads === 0) {
    if (saved.kind !== 'opening') return false;
    const opening = codexOpening(input, contextDigest, saved.openedAt);
    return !!opening && saved.expected === hash(id, opening.instructions, opening.message, contextDigest);
  }
  const result = input.at(-1);
  if (saved.kind !== 'returned' || saved.reads !== reads || result?.type !== 'function_call_output') return false;
  return saved.expected === hash(hash(id, input.slice(0, -1)), result.call_id, result.output);
}
