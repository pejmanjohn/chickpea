import * as v from 'valibot';

import { linkRequest } from './practice-worker.ts';

export const ENGINE_DAEMON_PORT = 4319;
export const ENGINE_DAEMON_PROTOCOL = 1;
export const ENGINE_KEY_HEADER = 'x-chickpea-engine-key';
export const MAX_HOLD_MS = 10_000;

const version = v.literal(ENGINE_DAEMON_PROTOCOL);
const boot = v.pipe(v.string(), v.nonEmpty());

export const enginePlaceholder = v.pipe(v.string(), v.regex(/^sk-ant-oat01-cpe-[0-9a-f]{32}$/));

const launch = v.strictObject({
  placeholder: enginePlaceholder,
  maxModelRequests: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(64)),
});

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
  v.strictObject({ v: version, boot, ok: v.literal(true), reply: v.unknown() }),
  v.strictObject({ v: version, boot, ok: v.literal(false), error: v.picklist(DAEMON_ERRORS) }),
]);

export const daemonHealth = v.strictObject({ ok: v.literal(true), boot, protocol: version });

export type DaemonRequest = v.InferOutput<typeof daemonRequest>;
export type DaemonReply = v.InferOutput<typeof daemonReply>;
export type DaemonError = (typeof DAEMON_ERRORS)[number];
export type DaemonHealth = v.InferOutput<typeof daemonHealth>;
export type EngineLaunch = v.InferOutput<typeof launch>;
