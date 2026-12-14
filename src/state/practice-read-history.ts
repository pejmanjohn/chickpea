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
]));

function hash(...values: unknown[]) {
  return sha256HexNode(canonicalJson(values));
}

export function openingProof(id: string, instructions: string, message: string, contextDigest: string) {
  return JSON.stringify({ kind: 'opening', openedAt: Date.now(), expected: hash(id, instructions, message, contextDigest) });
}

export function requestedRead(id: string, seq: number, reads: number, input: Input, output: unknown[]) {
  const parsed = v.safeParse(v.array(inputItem), output.map((item) =>
    item && typeof item === 'object' && 'type' in item && item.type === 'reasoning' ? { content: null, ...item } : item),
  { abortEarly: true });
  if (!parsed.success) return;
  const items = parsed.output;
  const call = items.at(-1);
  if (call?.type !== 'function_call' || !call.call_id || items.slice(0, -1).some((item) =>
    item.type !== 'reasoning' && !(item.type === 'message' && item.role === 'assistant'))) return;
  const args = v.parse(v.record(v.string(), v.unknown()), JSON.parse(call.arguments));
  return JSON.stringify({
    kind: 'requested', reads, seq, prefix: hash(id, [...input, ...items]),
    call: hash(id, call.call_id, call.name, args),
  });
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
