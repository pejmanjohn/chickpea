import * as v from 'valibot';

import { canonicalJson } from '../management/contracts.ts';
import { sha256HexNode } from '../security/digest.ts';
import { inputItem, type PracticeModelRequest } from './practice-model-request.ts';

type Input = PracticeModelRequest['input'];
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const digest = v.pipe(v.string(), v.hexadecimal(), v.length(64));
const proof = v.variant('kind', [
  v.strictObject({ kind: v.literal('requested'), reads: count, seq: count, prefix: digest, call: digest }),
  v.strictObject({ kind: v.literal('returned'), reads: count, expected: digest }),
]);

function hash(...values: unknown[]) {
  return sha256HexNode(canonicalJson(values));
}

export function requestedRead(id: string, seq: number, reads: number, input: Input, output: unknown[]) {
  if (!Array.isArray(input)) return;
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
  const saved = v.parse(proof, JSON.parse(stored));
  if (saved.kind !== 'requested' || saved.reads !== reads || seq <= saved.seq ||
      saved.call !== hash(id, callId, name, args)) throw new Error('Unexpected practice read.');
  return (output: string) => JSON.stringify({
    kind: 'returned', reads: reads + 1, expected: hash(saved.prefix, callId, output),
  });
}

export function matchesHistory(id: string, stored: unknown, reads: number, input: Input) {
  if (stored === null && reads === 0) {
    return typeof input === 'string' || input.every((item) => item.type === 'message' && item.role !== 'assistant');
  }
  if (typeof stored !== 'string' || !Array.isArray(input)) return false;
  const saved = v.parse(proof, JSON.parse(stored));
  const result = input.at(-1);
  if (saved.kind !== 'returned' || saved.reads !== reads || result?.type !== 'function_call_output') return false;
  return saved.expected === hash(hash(id, input.slice(0, -1)), result.call_id, result.output);
}
