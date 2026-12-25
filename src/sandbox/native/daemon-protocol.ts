import * as v from 'valibot';

import { engineId, engineIds, validPlaceholder } from './engine-spec.ts';
import { MAX_ENGINE_ANSWER_LENGTH, engineLinkRequest, linkRequest } from './practice-worker.ts';

export const ENGINE_DAEMON_PORT = 4319;
export const ENGINE_DAEMON_PROTOCOL = 6;
export { ENGINE_TURN_MAX_MS } from './engine-clock.ts';
export const MAX_TURN_MODEL_REQUESTS = 65_536;
export const EXIT_TIMING_HEADER = 'x-chickpea-exit-timing';
export const ENGINE_KEY_HEADER = 'x-chickpea-engine-key';
export const ENGINE_IMAGE_BYTES_HEADER = 'x-chickpea-image-bytes';
export const THREAD_HISTORY_HEADER = 'x-chickpea-thread-history';
export const FOLLOW_UP_HEADER = 'x-chickpea-follow-up';
export const CODEX_IMAGE_BYTES_HEADER = 'x-chickpea-codex-image-bytes';
export const REJECTED_TOOL_HEADER = 'x-chickpea-rejected-tool';
export const PDF_PAGE_HEADER = 'x-chickpea-pdf-page';
export const MAX_PAGE_PDF_BYTES = 8 * 1024 * 1024;
export const pageNumber = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(100));

export function pagePdf(bytes: Uint8Array) {
  return bytes.byteLength <= MAX_PAGE_PDF_BYTES && bytes[0] === 37 && bytes[1] === 80 &&
    bytes[2] === 68 && bytes[3] === 70 && bytes[4] === 45;
}

export const MAX_HOLD_MS = 10_000;

const version = v.literal(ENGINE_DAEMON_PROTOCOL);
const text = v.pipe(v.string(), v.nonEmpty());

export const enginePlaceholder = v.pipe(v.string(), v.check(value => engineIds.some(id => validPlaceholder(id, value))));

const restoredCall = v.strictObject({
  name: text, callId: text, args: v.record(v.string(), v.unknown()), output: v.string(), error: v.exactOptional(v.literal(true)),
});
export const MAX_RESTORED_CALLS = 8192;
export const restoredCalls = v.pipe(v.array(restoredCall), v.maxLength(MAX_RESTORED_CALLS));
export type RestoredCall = v.InferOutput<typeof restoredCall>;

export const MAX_PREVIOUS_ANSWER_LENGTH = MAX_ENGINE_ANSWER_LENGTH;
export const restoredFileCheck = v.strictObject({
  previousAnswer: v.pipe(text, v.maxLength(MAX_PREVIOUS_ANSWER_LENGTH)),
  continuation: text,
});
export type RestoredFileCheck = v.InferOutput<typeof restoredFileCheck>;

const launch = v.strictObject({
  placeholder: enginePlaceholder,
  maxModelRequests: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(MAX_TURN_MODEL_REQUESTS)),
});
const restoration = v.strictObject({
  ...launch.entries, restore: v.pipe(restoredCalls, v.minLength(1)),
  fileCheck: v.exactOptional(restoredFileCheck),
});
const engineRequest = v.pipe(linkRequest, v.check(({ job }) => v.is(engineId, job.harness)));
const projection = v.pipe(engineRequest, v.check(({ command }) => command.kind === 'start'));
const nonce = v.pipe(v.string(), v.uuid());
export const verifiedProcess = v.strictObject({ kind: v.literal('verified'), nonce });
export const parkedProof = v.strictObject({
  kind: v.literal('alive'), nonce, ageMs: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});
export const pendingOperation = v.strictObject({ kind: v.literal('pending'), nonce });
export const bootPreparation = v.pipe(v.strictObject({ v: version, kind: v.literal('prepare'), engine: engineId,
  launch: v.strictObject({ ...launch.entries, blank: v.exactOptional(v.literal(true)) }) }),
  v.check(message => validPlaceholder(message.engine, message.launch.placeholder)));
export const daemonRequest = v.variant('kind', [
  v.strictObject({ v: version, kind: v.literal('observe'), nonce }),
  v.strictObject({ v: version, kind: v.literal('probe'), nonce }),
  bootPreparation,
  // Only B1's gated cold restore needs the projection before verification.
  v.pipe(v.strictObject({ v: version, kind: v.literal('restore'), engine: engineId, launch: restoration, request: projection }),
    v.check(message => validPlaceholder(message.engine, message.launch.placeholder))),
  v.strictObject({
    v: version, kind: v.literal('claim'), nonce, firstPermit: v.literal(1),
    // Absent only for a restore whose projection is already held by the daemon.
    request: v.exactOptional(projection),
  }),
  v.strictObject({
    v: version, kind: v.literal('command'),
    holdMs: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(MAX_HOLD_MS)),
    request: v.pipe(engineLinkRequest, v.check(({ job, command }) => v.is(engineId, job.harness) && command.kind !== 'start' &&
      !((command.kind === 'permit' || command.kind === 'result') && command.seq === 1))),
  }),
]);

export const DAEMON_ERRORS = ['gone', 'busy', 'foreign', 'invalid', 'internal'] as const;

const timing = v.exactOptional(v.pipe(v.array(v.number()), v.maxLength(258)));
export const daemonReply = v.variant('ok', [
  v.strictObject({ v: version, boot: text, ok: v.literal(true), reply: v.unknown(), timing }),
  v.strictObject({ v: version, boot: text, ok: v.literal(false), error: v.picklist(DAEMON_ERRORS), timing }),
]);

export const daemonHealth = v.strictObject({ ok: v.literal(true), boot: text, protocol: version });

export type DaemonRequest = v.InferOutput<typeof daemonRequest>;
export type DaemonReply = v.InferOutput<typeof daemonReply>;
export type DaemonError = (typeof DAEMON_ERRORS)[number];
export type DaemonHealth = v.InferOutput<typeof daemonHealth>;
export type EngineLaunch = v.InferOutput<typeof launch> & { blank?: true; restore?: RestoredCall[]; fileCheck?: RestoredFileCheck };
