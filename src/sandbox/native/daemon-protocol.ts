import * as v from 'valibot';

import { linkRequest } from './practice-worker.ts';

export const ENGINE_DAEMON_PORT = 4319;
export const ENGINE_DAEMON_PROTOCOL = 3;
export const ENGINE_TURN_MAX_MS = 600_000;
export const ENGINE_KEY_HEADER = 'x-chickpea-engine-key';
export const MAX_HOLD_MS = 10_000;

const version = v.literal(ENGINE_DAEMON_PROTOCOL);
const text = v.pipe(v.string(), v.nonEmpty());

export const enginePlaceholder = v.pipe(v.string(), v.regex(/^sk-ant-oat01-cpe-[0-9a-f]{32}$/));

const restoredCall = v.strictObject({
  name: text, callId: text, args: v.record(v.string(), v.unknown()), output: v.string(), error: v.exactOptional(v.literal(true)),
});
export const MAX_RESTORED_CALLS = 64;
export const restoredCalls = v.pipe(v.array(restoredCall), v.maxLength(MAX_RESTORED_CALLS));
export type RestoredCall = v.InferOutput<typeof restoredCall>;

export const MAX_PREVIOUS_ANSWER_LENGTH = 128_000;
export const restoredFileCheck = v.strictObject({
  previousAnswer: v.pipe(text, v.maxLength(MAX_PREVIOUS_ANSWER_LENGTH)),
  continuation: text,
});
export type RestoredFileCheck = v.InferOutput<typeof restoredFileCheck>;

const launch = v.pipe(v.strictObject({
  placeholder: enginePlaceholder,
  /** Present on a replacement, including an empty list when there is no history to resume. */
  restore: v.exactOptional(restoredCalls),
  fileCheck: v.exactOptional(restoredFileCheck),
  maxModelRequests: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(64)),
}), v.check(({ fileCheck, restore }) => !fileCheck || !!restore?.length));

export const daemonRequest = v.variant('kind', [
  v.strictObject({
    v: version, kind: v.literal('start'), launch,
    request: v.pipe(linkRequest, v.check(({ command }) => command.kind === 'start')),
  }),
  v.strictObject({
    v: version, kind: v.literal('command'),
    holdMs: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(MAX_HOLD_MS)),
    request: v.pipe(linkRequest, v.check(({ command }) => command.kind !== 'start')),
  }),
]);

export const DAEMON_ERRORS = ['busy', 'foreign', 'invalid', 'internal'] as const;

export const daemonReply = v.variant('ok', [
  v.strictObject({ v: version, boot: text, ok: v.literal(true), reply: v.unknown(),
    timing: v.exactOptional(v.pipe(v.array(v.number()), v.maxLength(258))),
  }),
  v.strictObject({ v: version, boot: text, ok: v.literal(false), error: v.picklist(DAEMON_ERRORS) }),
]);

export const daemonHealth = v.strictObject({ ok: v.literal(true), boot: text, protocol: version });

export type DaemonRequest = v.InferOutput<typeof daemonRequest>;
export type DaemonReply = v.InferOutput<typeof daemonReply>;
export type DaemonError = (typeof DAEMON_ERRORS)[number];
export type DaemonHealth = v.InferOutput<typeof daemonHealth>;
export type EngineLaunch = v.InferOutput<typeof launch>;
