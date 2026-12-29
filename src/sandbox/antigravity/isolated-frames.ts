import * as v from 'valibot';
import { bridgeRequestLimit, MAX_READS } from './read-catalog.ts';

// The transport must stop reading at these limits, before allocating an
// entire body. Only the dispatch carries a prompt and tool declarations.
export const MAX_DISPATCH_BYTES = 1_048_576;
export const MAX_CALLBACK_BYTES = 163_840;
// One check per MCP request, plus permission, execution and result
// checks per read. Leave room for setup, review and the terminal report.
export const MAX_TURN_FRAMES = bridgeRequestLimit(MAX_READS) + 3 * MAX_READS + 16;

const id = v.pipe(v.string(), v.uuid());
const header = {
  version: v.literal(1), id,
  sequence: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(MAX_TURN_FRAMES - 1)),
};
// Leave nested objects intact. The receiver validates their own schemas,
// and the launch check needs the original descriptor's JSON property order.
const data = v.custom<Record<string, unknown>>(value =>
  value !== null && typeof value === 'object' && !Array.isArray(value));
const dispatch = v.strictObject({
  ...header, kind: v.literal('execute'),
  request: v.strictObject({ message: v.string(), descriptor: data }),
});
const response = v.strictObject({
  ...header, kind: v.literal('respond'), value: v.union([v.boolean(), data]),
});
const guest = v.variant('kind', [
  v.strictObject({ ...header, kind: v.literal('authorize') }),
  v.strictObject({ ...header, kind: v.literal('exchange'), message: data }),
  v.strictObject({ ...header, kind: v.literal('complete'), answer: data }),
  v.strictObject({ ...header, kind: v.literal('failed') }),
  v.strictObject({ ...header, kind: v.literal('cleanup_failed') }),
]);

function invalid(): never {
  throw new Error('Invalid Antigravity frame.');
}

function decode<S extends v.GenericSchema>(frame: Uint8Array, limit: number, schema: S): v.InferOutput<S> {
  if (!(frame instanceof Uint8Array) || frame.byteLength > limit) return invalid();
  try {
    const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(frame);
    const parsed = v.safeParse(schema, JSON.parse(json));
    if (parsed.success) return parsed.output;
  } catch { /* Do not include frame contents in errors. */ }
  return invalid();
}

function encode(value: unknown, limit: number, schema: v.GenericSchema) {
  try {
    if (!v.is(schema, value)) return invalid();
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    if (bytes.byteLength <= limit) return bytes;
  } catch { /* Do not include serialization details in errors. */ }
  return invalid();
}

type HostBody = { kind: 'execute'; request: unknown } | { kind: 'respond'; value: unknown };
type GuestBody = { kind: 'authorize' | 'failed' | 'cleanup_failed' } |
  { kind: 'exchange'; message: unknown } | { kind: 'complete'; answer: unknown };

export function writeHostFrame(id: string, sequence: number, body: HostBody) {
  return encode({ version: 1, id, sequence, ...body }, sequence === 0 ? MAX_DISPATCH_BYTES : MAX_CALLBACK_BYTES,
    sequence === 0 ? dispatch : response);
}

export function readHostFrame(bytes: Uint8Array, sequence: number) {
  if (sequence === 0) {
    const frame = decode(bytes, MAX_DISPATCH_BYTES, dispatch);
    if (frame.sequence !== 0 || frame.request.descriptor.id !== frame.id) return invalid();
    return frame;
  }
  const frame = decode(bytes, MAX_CALLBACK_BYTES, response);
  if (frame.sequence !== sequence) return invalid();
  return frame;
}

export function writeGuestFrame(id: string, sequence: number, body: GuestBody) {
  return encode({ version: 1, id, sequence, ...body }, MAX_CALLBACK_BYTES, guest);
}

export function readGuestFrame(bytes: Uint8Array, id: string, sequence: number) {
  const frame = decode(bytes, MAX_CALLBACK_BYTES, guest);
  if (frame.id !== id || frame.sequence !== sequence) return invalid();
  return frame;
}
